// REM Finance credit packs bought by card, in euros, with Stripe Checkout (mode "payment").
//
// The order is written before the customer reaches Stripe. Credits are granted only by the
// signed webhook, once Stripe says "paid" and the payment matches the order. Nothing here
// reads or writes a subscription.

import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { stripe } from '../config/stripe';
import {
  FINANCE_CREDIT_PACKS,
  Queryable,
  creditPurchase,
  inTransaction,
  reversePurchase,
  restorePurchase,
} from './financeCredits.service';
import {
  CustomerRow,
  Sale,
  amountsFor,
  buildSale,
  issueCreditInvoice,
  issueRefundNote,
  missingCustomerFields,
  ruleFor,
  sellerConfig,
} from './financeInvoices.service';

const logger = createLogger();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Marks our payments: the Stripe account also sells other products.
export const CREDIT_ORDER_KIND = 'rem_finance_credits';

export type CreditOrderOutcome = 'ignored' | 'unchanged' | 'credited' | 'reversed' | 'restored' | 'review';

// ---------------------------------------------------------------------------
// Prices

const PRICES_VARIABLE = 'FINANCE_PACK_PRICES_EUR_TTC';
const MIN_EUR = 0.5; // Stripe's minimum charge
const MAX_EUR = 10_000;

// Price in cents of each pack, from a JSON object of euro amounts, VAT included
// (pack id → amount, for instance {"<pack>": 12.5}). A pack left out is
// not sold. Any mistake closes card purchases: a wrong price is worse than no price.
export function euroPackPrices(raw = process.env[PRICES_VARIABLE]): Map<string, number> {
  const prices = new Map<string, number>();
  if (!raw?.trim()) return prices;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('objet JSON attendu');
    for (const [id, euros] of Object.entries(parsed)) {
      if (!FINANCE_CREDIT_PACKS.some((p) => p.id === id)) throw new Error(`pack inconnu : ${id}`);
      if (typeof euros !== 'number' || !(euros >= MIN_EUR && euros <= MAX_EUR)) throw new Error(`prix invalide pour ${id}`);
      const cents = Math.round(euros * 100);
      if (Math.abs(euros * 100 - cents) > 1e-6) throw new Error(`plus de deux décimales pour ${id}`);
      prices.set(id, cents);
    }
    return prices;
  } catch (error: any) {
    logger.error(`[JETONS CARTE] ${PRICES_VARIABLE} invalide, achat par carte fermé : ${error.message}`);
    return new Map();
  }
}

export interface EuroPack {
  id: string;
  credits: number;
  eur: number;
  bonusPercent: number;
}

export interface EuroOffer {
  /** Empty: card purchases are closed (or the price is not known yet, see missing). */
  packs: EuroPack[];
  /** Legal identity fields the customer has to fill in before it can buy. */
  missing: string[];
  open: boolean;
  /** Null until the customer is known well enough. */
  tax: { regime: string; rate: string | null; mention: string } | null;
  sale: ((pack: EuroPack) => Sale) | null;
}

// What this customer can buy, at the price it pays. Closed while the prices, the seller's
// identity, a tax rule for this customer or the Stripe keys are missing. The bonus is
// computed on the price list, against the smallest pack on sale.
export function euroOffer(customer: CustomerRow): EuroOffer {
  const closed: EuroOffer = { packs: [], missing: [], open: false, tax: null, sale: null };
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_WEBHOOK_SECRET) return closed;
  const prices = euroPackPrices();
  const config = sellerConfig();
  const listed = FINANCE_CREDIT_PACKS.filter((p) => prices.has(p.id));
  if (!listed.length || !config) return closed;

  const missing = missingCustomerFields(customer);
  // An incomplete identity can still change the rule: a price is only shown if no rule changes it.
  const rule = missing.length ? config.rules.every((r) => !r.removeRate) && config.rules[0] : ruleFor(config.rules, customer);
  if (!rule) return missing.length ? { ...closed, missing, open: true } : closed;

  const base = listed[0].credits / prices.get(listed[0].id)!;
  const packs = listed
    .map((p) => ({
      id: p.id,
      credits: p.credits,
      eur: amountsFor(rule, prices.get(p.id)!).gross / 100,
      bonusPercent: Math.max(0, Math.floor((p.credits / prices.get(p.id)! / base - 1) * 100 + 1e-6)),
    }))
    .filter((p) => p.eur >= MIN_EUR);
  if (missing.length) return { packs, missing, open: true, tax: null, sale: null };
  return {
    packs,
    missing,
    open: packs.length > 0,
    tax: { regime: rule.regime, rate: rule.rate, mention: rule.mention },
    sale: (pack) => buildSale(config.seller, rule, customer, prices.get(pack.id)!, pack.credits),
  };
}

// ---------------------------------------------------------------------------
// Checkout

const frontendUrl = () => (process.env.FRONTEND_URL || 'https://erp.robust-code.com').replace(/\/$/, '');

export async function openCreditCheckout(p: {
  companyId: string;
  userId: string;
  pack: EuroPack;
  sale: Sale;
}): Promise<{ reference: string; url: string }> {
  const amount = p.sale.gross;
  const inserted = await db.query(
    `INSERT INTO finance_credit_orders (company_id, pack, credits, amount_cents, currency, created_by, sale)
     VALUES ($1, $2, $3, $4, 'EUR', $5, $6) RETURNING id`,
    [p.companyId, p.pack.id, p.pack.credits, amount, p.userId, JSON.stringify(p.sale)],
  );
  const orderId: string = inserted.rows[0].id;
  const metadata = { kind: CREDIT_ORDER_KIND, orderId, companyId: p.companyId, pack: p.pack.id };
  const back = (outcome: string) => `${frontendUrl()}/billing?tab=finance&card=${outcome}&order=${orderId}`;

  try {
    const session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        payment_method_types: ['card'],
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: 'eur',
              unit_amount: amount,
              product_data: { name: `REM Finance : ${p.pack.credits} jetons` },
            },
          },
        ],
        // The customer pays the amount recorded on the order, in euros, and nothing else.
        adaptive_pricing: { enabled: false },
        client_reference_id: p.companyId,
        metadata,
        // Copied by Stripe onto the charge: a refund finds its order with it.
        payment_intent_data: { metadata },
        success_url: back('success'),
        cancel_url: back('cancelled'),
      },
      { idempotencyKey: `credit-order-${orderId}` },
    );
    if (!session.url) throw new Error('Stripe a répondu sans page de paiement');
    // The webhook can already have written it.
    await db.query(
      `UPDATE finance_credit_orders SET stripe_session_id = $2, updated_at = now()
        WHERE id = $1 AND stripe_session_id IS NULL`,
      [orderId, session.id],
    );
    return { reference: orderId, url: session.url };
  } catch (error) {
    await db
      .query(`UPDATE finance_credit_orders SET status = 'failed', updated_at = now() WHERE id = $1 AND status = 'pending'`, [orderId])
      .catch(() => undefined);
    throw error;
  }
}

export async function creditOrderStatus(companyId: string, orderId: string): Promise<{ status: string; credits: number } | null> {
  if (!UUID.test(orderId)) return null;
  const r = await db.query('SELECT status, credits FROM finance_credit_orders WHERE id = $1 AND company_id = $2', [orderId, companyId]);
  return r.rows[0] ? { status: r.rows[0].status, credits: Number(r.rows[0].credits) } : null;
}

// ---------------------------------------------------------------------------
// Webhook

const idOf = (ref: any): string | null => (typeof ref === 'string' ? ref : ref?.id) || null;

export function isCreditOrder(object: any): boolean {
  return object?.metadata?.kind === CREDIT_ORDER_KIND && UUID.test(object.metadata.orderId || '');
}

async function lockOrder(q: Queryable, orderId: string): Promise<any | null> {
  const r = await q.query('SELECT * FROM finance_credit_orders WHERE id = $1 FOR UPDATE', [orderId]);
  return r.rows[0] || null;
}

const setStatus = (q: Queryable, orderId: string, status: string) =>
  q.query('UPDATE finance_credit_orders SET status = $2, updated_at = now() WHERE id = $1', [orderId, status]);

// checkout.session.completed and async_payment_succeeded. The order row is locked, so
// events sent twice or at the same moment are applied one after the other and only the
// first one finds an order still open.
export async function settleCreditSession(session: any): Promise<CreditOrderOutcome> {
  if (session.mode !== 'payment' || !isCreditOrder(session)) return 'ignored';
  // Completed but not paid yet (delayed payment method): async_payment_succeeded follows.
  if (session.payment_status !== 'paid') return 'unchanged';

  return inTransaction<CreditOrderOutcome>(async (q) => {
    const order = await lockOrder(q, session.metadata.orderId);
    if (!order) {
      logger.error({ session: session.id }, '[JETONS CARTE] Paiement sans commande connue : à vérifier dans Stripe');
      return 'ignored';
    }
    if (!['pending', 'failed', 'expired'].includes(order.status)) return 'unchanged';
    if (order.stripe_session_id && order.stripe_session_id !== session.id) {
      logger.error({ orderId: order.id, session: session.id }, '[JETONS CARTE] Session différente de celle de la commande : ignorée');
      return 'ignored';
    }

    const matches =
      session.amount_total === order.amount_cents &&
      String(session.currency).toUpperCase() === order.currency &&
      session.metadata.pack === order.pack &&
      session.metadata.companyId === order.company_id &&
      session.client_reference_id === order.company_id;
    await q.query(
      `UPDATE finance_credit_orders
          SET status = $2, stripe_session_id = $3, stripe_payment_intent_id = $4, paid_at = now(), updated_at = now()
        WHERE id = $1`,
      [order.id, matches ? 'paid' : 'review', session.id, idOf(session.payment_intent)],
    );
    if (!matches) {
      // Also the case of a company deleted before paying (company_id is NULL).
      logger.error({ orderId: order.id, session: session.id }, '[JETONS CARTE] Paiement différent de la commande : aucun jeton, à rembourser ou corriger');
      return 'review';
    }
    if (!(await creditPurchase(q, order.company_id, order.id, order.credits, order.pack))) return 'unchanged';
    // Same transaction: no credits without an invoice, no invoice without credits.
    const invoice = await issueCreditInvoice(q, order);
    logger.info({ orderId: order.id, companyId: order.company_id, credits: order.credits, invoice }, '[JETONS CARTE] Jetons crédités, facture émise');
    return 'credited';
  });
}

// async_payment_failed and expired: the page is over and nothing was paid.
export async function closeCreditSession(session: any, status: 'failed' | 'expired'): Promise<CreditOrderOutcome> {
  if (session.mode !== 'payment' || !isCreditOrder(session)) return 'ignored';
  await db.query(
    `UPDATE finance_credit_orders SET status = $2, updated_at = now()
      WHERE id = $1 AND status = 'pending' AND (stripe_session_id IS NULL OR stripe_session_id = $3)`,
    [session.metadata.orderId, status, session.id],
  );
  return 'unchanged';
}

// charge.refunded. Any refund of an invoiced payment gets a credit note of the same amount.
// Only a full refund takes the pack back; a partial one is a commercial gesture and leaves
// the credits.
export async function refundCreditCharge(charge: any): Promise<CreditOrderOutcome> {
  if (!isCreditOrder(charge)) return 'ignored';
  const full = charge.refunded === true;
  return inTransaction<CreditOrderOutcome>(async (q) => {
    const order = await lockOrder(q, charge.metadata.orderId);
    if (!order) return 'ignored';
    const intent = idOf(charge.payment_intent);
    if (order.stripe_payment_intent_id && order.stripe_payment_intent_id !== intent) return 'ignored';
    if (order.status === 'refunded') return 'unchanged';
    if (!full) {
      // The payment is not known yet, so there is no invoice to correct: sent again later.
      if (['pending', 'failed', 'expired'].includes(order.status)) throw new Error(`Remboursement partiel reçu avant le paiement ${order.id} : à renvoyer`);
      await noteRefund(q, order, charge.amount_refunded);
      return 'unchanged';
    }
    // Not credited yet (events out of order), or already taken back by a dispute: the
    // order only changes state, and a late "paid" event will find it closed.
    await setStatus(q, order.id, 'refunded');
    let outcome: CreditOrderOutcome = 'unchanged';
    if (order.status === 'paid' && order.company_id) {
      const removed = await reversePurchase(q, order.company_id, order.id, order.pack, 'refund');
      await q.query('UPDATE finance_credit_orders SET reversed_credits = $2 WHERE id = $1', [order.id, removed]);
      logger.info({ orderId: order.id, removed, credits: order.credits }, '[JETONS CARTE] Pack remboursé, jetons non utilisés retirés');
      outcome = 'reversed';
    }
    await noteRefund(q, order, order.amount_cents);
    return outcome;
  });
}

async function noteRefund(q: Queryable, order: any, refundedCents: unknown): Promise<void> {
  if (!Number.isInteger(refundedCents)) throw new Error(`Montant remboursé illisible pour la commande ${order.id}`);
  const note = await issueRefundNote(q, order, refundedCents as number);
  if (note) logger.info({ orderId: order.id, note }, '[JETONS CARTE] Avoir émis');
}

// charge.dispute.*: the money leaves the account when the dispute opens and comes back if
// it is won. The event is a signal; the dispute's current state is read from Stripe.
const DISPUTE_OPEN = ['needs_response', 'under_review', 'lost'];

export async function applyCreditDispute(disputeId: string): Promise<CreditOrderOutcome> {
  const options = { timeout: 8_000, maxNetworkRetries: 1 };
  const read = (): Promise<any> => stripe.disputes.retrieve(disputeId, { expand: ['payment_intent'] }, options);
  const intent = (await read()).payment_intent;
  if (!isCreditOrder(intent)) return 'ignored';

  return inTransaction<CreditOrderOutcome>(async (q) => {
    const order = await lockOrder(q, intent.metadata.orderId);
    if (!order) return 'ignored';
    if (order.status === 'pending') throw new Error(`Litige ${disputeId} reçu avant le paiement : à renvoyer`);
    if (order.stripe_payment_intent_id !== intent.id) return 'ignored';
    // Read again now that the order is locked: two events may carry two states.
    const { status } = await read();

    if (DISPUTE_OPEN.includes(status) && order.status === 'paid') {
      const removed = order.company_id ? await reversePurchase(q, order.company_id, order.id, order.pack, 'dispute') : 0;
      await q.query(
        `UPDATE finance_credit_orders SET status = 'disputed', reversed_credits = $2, updated_at = now() WHERE id = $1`,
        [order.id, removed],
      );
      logger.error({ orderId: order.id, disputeId, removed }, '[JETONS CARTE] Paiement contesté, jetons non utilisés retirés');
      return 'reversed';
    }
    if (status === 'won' && order.status === 'disputed') {
      if (order.company_id) await restorePurchase(q, order.company_id, order.id, order.pack, order.reversed_credits);
      await q.query(`UPDATE finance_credit_orders SET status = 'paid', reversed_credits = 0, updated_at = now() WHERE id = $1`, [order.id]);
      logger.info({ orderId: order.id, disputeId }, '[JETONS CARTE] Litige gagné, jetons rendus');
      return 'restored';
    }
    // Inquiries (warning_*) do not move money.
    return 'unchanged';
  });
}
