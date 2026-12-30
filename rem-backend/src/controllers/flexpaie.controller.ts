import { Request, Response } from 'express';
import { randomBytes, timingSafeEqual } from 'crypto';
import { waitUntil } from '@vercel/functions';
import { createLogger } from '../config/logger';
import { afterCheckoutError, settleForgottenPayments } from '../services/flexpaiePending.service';
import { purgeIdempotency } from '../services/idempotency.service';
import { db } from '../config/db';
import {
  ALLOWED_MONTHS,
  FlexCurrency,
  FlexpaieConfig,
  checkTransaction,
  flexpaieConfig,
  flexpaiePrices,
  MONTH_FACTORS,
  formatAmount,
  normalizeCongoPhone,
  periodAmount,
  periodTotals,
  requestPayment,
} from '../services/flexpaie.service';
import { normalizePlan, refreshFlexpaieAccess } from '../services/subscription.service';
import { apiPublicUrl } from '../services/oauth.service';
import { creditPurchase } from '../services/financeCredits.service';

const logger = createLogger();
const TRIAL_DAYS = 30;
const frontendUrl = () => (process.env.FRONTEND_URL || 'https://erp.robust-code.com').replace(/\/$/, '');

const STATUS_BY_CODE: Record<string, 'paid' | 'failed' | 'pending' | 'refunded' | 'cancelled'> = {
  '0': 'paid',
  '1': 'failed',
  '2': 'pending',
  '3': 'refunded',
  '4': 'refunded',
  '5': 'cancelled',
};

function session(req: Request) {
  return (req as any).user as { id: string; companyId: string; role: string };
}

function newReference(): string {
  // Short, unique, letters and digits only: FlexPaie shows it to the support team.
  return `REM${Date.now().toString(36).toUpperCase()}${randomBytes(3).toString('hex').toUpperCase()}`;
}

async function trialEligible(companyId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT c.trial_ends_at IS NULL AND c.stripe_subscription_id IS NULL AND c.paid_until IS NULL
            AND c.plan_type IS DISTINCT FROM 'unlimited'
            AND c.billing_provider IS DISTINCT FROM 'stripe'
            AND NOT EXISTS (SELECT 1 FROM subscription_payments p WHERE p.company_id = c.id AND p.status = 'paid' AND p.product = 'subscription')
            AS eligible
       FROM companies c WHERE c.id = $1`,
    [companyId],
  );
  return Boolean(r.rows[0]?.eligible);
}

// GET /api/billing/overview — what the billing page needs to show the FlexPaie option.
export const billingOverview = async (req: Request, res: Response): Promise<void> => {
  const { companyId } = session(req);
  try {
    if (flexpaieConfig()) await settleForgottenPayments(companyId, verifyAndSettle);
    await refreshFlexpaieAccess(companyId);
    const c = await db.query(
      `SELECT country, currency, plan_type, chosen_plan, is_premium, billing_provider,
              paid_until, trial_ends_at, stripe_subscription_id IS NOT NULL AS has_stripe
         FROM companies WHERE id = $1`,
      [companyId],
    );
    if (!c.rowCount) {
      res.status(404).json({ error: 'Entreprise introuvable.' });
      return;
    }
    const prices = flexpaiePrices();
    res.json({
      company: c.rows[0],
      flexpaie: {
        enabled: Boolean(flexpaieConfig()) && Object.keys(prices).length > 0,
        prices,
        totals: periodTotals(prices),
        monthFactors: MONTH_FACTORS,
        months: ALLOWED_MONTHS,
        trialDays: TRIAL_DAYS,
        trialEligible: await trialEligible(companyId),
      },
    });
  } catch (error) {
    logger.error(error, '[BILLING] Aperçu impossible');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
};

// POST /api/billing/flexpaie/trial — 30 days of Pro, no payment; then access stops
// until the first FlexPaie payment.
export const startFlexpaieTrial = async (req: Request, res: Response): Promise<void> => {
  const { companyId, role } = session(req);
  if (role !== 'ADMIN') {
    res.status(403).json({ error: "Seul l'administrateur gère l'abonnement." });
    return;
  }
  const plan = normalizePlan(req.body?.plan);
  if (!plan) {
    res.status(400).json({ error: 'Plan inconnu.' });
    return;
  }
  try {
    if (!(await trialEligible(companyId))) {
      res.status(409).json({ error: "L'essai gratuit a déjà été utilisé pour cette entreprise." });
      return;
    }
    const r = await db.query(
      `UPDATE companies
          SET billing_provider = 'flexpaie', plan_type = 'pro', chosen_plan = $2, is_premium = true,
              trial_ends_at = (now() AT TIME ZONE 'UTC') + make_interval(days => $3),
              renewal_reminder_sent = NULL, updated_at = now()
        WHERE id = $1 AND trial_ends_at IS NULL
        RETURNING plan_type, chosen_plan, is_premium, trial_ends_at`,
      [companyId, plan, TRIAL_DAYS],
    );
    if (!r.rowCount) {
      res.status(409).json({ error: "L'essai gratuit a déjà été utilisé pour cette entreprise." });
      return;
    }
    logger.info({ companyId, plan }, '[FLEXPAIE] Essai gratuit démarré');
    res.json({ company: r.rows[0] });
  } catch (error) {
    logger.error(error, '[FLEXPAIE] Essai impossible');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
};

export const PHONE_ERROR = 'Numéro mobile money invalide (format 243 suivi de 9 chiffres).';

// Payment method and mobile money number of a checkout body.
export function paymentMethodFrom(body: any): { method: 'mobile' | 'card' | null; phone: string | null; phoneInvalid: boolean } {
  const method = body?.method === 'card' ? 'card' : body?.method === 'mobile' ? 'mobile' : null;
  const phone = method === 'mobile' ? normalizeCongoPhone(body?.phone) : null;
  return { method, phone, phoneInvalid: method === 'mobile' && !phone };
}

// POST /api/billing/flexpaie/checkout  { plan, months, currency, method, phone? }
export const flexpaieCheckout = async (req: Request, res: Response): Promise<void> => {
  const { companyId, role, id: userId } = session(req);
  if (role !== 'ADMIN') {
    res.status(403).json({ error: "Seul l'administrateur gère l'abonnement." });
    return;
  }
  const config = flexpaieConfig();
  const prices = flexpaiePrices();
  if (!config || !Object.keys(prices).length) {
    res.status(503).json({ error: "Le paiement FlexPaie n'est pas encore activé." });
    return;
  }

  const plan = normalizePlan(req.body?.plan);
  const months = Number(req.body?.months || 1);
  const currency = String(req.body?.currency || 'USD').toUpperCase() as FlexCurrency;
  const { method, phone, phoneInvalid } = paymentMethodFrom(req.body);
  const table = prices[currency];

  if (!plan || !method || !ALLOWED_MONTHS.includes(months) || !table) {
    res.status(400).json({ error: 'Plan, durée, devise ou moyen de paiement invalide.' });
    return;
  }
  if (phoneInvalid) {
    res.status(400).json({ error: PHONE_ERROR });
    return;
  }

  try {
    const company = await db.query(
      'SELECT plan_type, billing_provider, stripe_subscription_id FROM companies WHERE id = $1',
      [companyId],
    );
    const c = company.rows[0];
    if (!c) {
      res.status(404).json({ error: 'Entreprise introuvable.' });
      return;
    }
    if (c.plan_type === 'unlimited') {
      res.status(400).json({ error: "Vous bénéficiez déjà d'un accès illimité administrateur." });
      return;
    }
    if (c.stripe_subscription_id && c.billing_provider !== 'flexpaie') {
      res.status(409).json({ error: 'Un abonnement par carte (Stripe) est déjà actif pour cette entreprise.' });
      return;
    }

    const amount = formatAmount(periodAmount(table[plan], months, currency), currency);
    const started = await startFlexpaiePayment(config, {
      companyId,
      userId,
      plan,
      months,
      amount,
      currency,
      method,
      phone,
      returnPath: '/billing?',
    });
    res.status(started.status).json(started.body);
  } catch (error) {
    logger.error(error, '[FLEXPAIE] Demande de paiement impossible');
    const answer = await afterCheckoutError(companyId, error);
    res.status(answer.status).json(answer.body);
  }
};

export interface StartPayment {
  companyId: string;
  userId: string;
  plan: string; // subscription plan, or credit pack id
  months: number | null; // null for a credit pack
  amount: string; // already formatted for FlexPaie
  currency: FlexCurrency;
  method: 'mobile' | 'card';
  phone: string | null;
  // Start of the card return URL, before "flexpaie=…&ref=…": '/billing?' or '/billing?tab=finance&'.
  returnPath: string;
  product?: 'subscription' | 'finance_credits';
  credits?: number;
}

// Records the payment attempt and asks FlexPaie for it (mobile push or card page).
// Shared by the subscription checkout and the REM Finance credit checkout.
// Throws when FlexPaie cannot be reached; the caller answers 502.
export async function startFlexpaiePayment(
  config: FlexpaieConfig,
  p: StartPayment,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const reference = newReference();
  if (p.product === 'finance_credits') {
    await db.query(
      `INSERT INTO subscription_payments
         (company_id, reference, plan, months, amount, currency, method, phone, created_by, product, credits)
       VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, 'finance_credits', $9)`,
      [p.companyId, reference, p.plan, p.amount, p.currency, p.method, p.phone, p.userId, p.credits],
    );
  } else {
    await db.query(
      `INSERT INTO subscription_payments (company_id, reference, plan, months, amount, currency, method, phone, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [p.companyId, reference, p.plan, p.months, p.amount, p.currency, p.method, p.phone, p.userId],
    );
  }

  const back = (outcome: string) => `${frontendUrl()}${p.returnPath}flexpaie=${outcome}&ref=${reference}`;
  const answer = await requestPayment(config, {
    method: p.method,
    reference,
    amount: p.amount,
    currency: p.currency,
    phone: p.phone || undefined,
    callbackUrl: `${apiPublicUrl()}/api/webhooks/flexpaie`,
    approveUrl: back('approved'),
    cancelUrl: back('cancelled'),
    declineUrl: back('declined'),
  });

  if (answer.code !== '0' || !answer.orderNumber) {
    await db.query(`UPDATE subscription_payments SET status = 'failed', settled_at = now() WHERE reference = $1`, [reference]);
    logger.warn({ reference, message: answer.message }, '[FLEXPAIE] Requête refusée');
    return { status: 502, body: { error: answer.message || 'FlexPaie a refusé la demande de paiement.' } };
  }
  await db.query('UPDATE subscription_payments SET order_number = $2 WHERE reference = $1', [reference, answer.orderNumber]);
  logger.info(
    { companyId: p.companyId, reference, method: p.method, amount: p.amount, currency: p.currency, product: p.product || 'subscription' },
    '[FLEXPAIE] Paiement demandé',
  );
  return {
    status: 201,
    body: {
      reference,
      method: p.method,
      amount: p.amount,
      currency: p.currency,
      url: p.method === 'card' ? answer.url : undefined,
    },
  };
}

// Asks FlexPaie for the real state of a payment and applies it once.
// Returns the payment's status after the check.
// callbackOrder: order number given by a callback, for a payment whose request got no answer. It is only a
// clue: it is used when FlexPaie itself confirms that this order carries our reference.
export async function verifyAndSettle(reference: string, callbackOrder?: string): Promise<string> {
  const config = flexpaieConfig();
  const found = await db.query('SELECT * FROM subscription_payments WHERE reference = $1', [reference]);
  const payment = found.rows[0];
  if (!payment) return 'unknown';
  const orderNumber: string | undefined = payment.order_number || callbackOrder;
  if (payment.status !== 'pending' || !orderNumber || !config) return payment.status;

  const tx = await checkTransaction(config, orderNumber);
  if (!tx.found) return 'pending';
  if (!payment.order_number) {
    if (tx.reference !== payment.reference) {
      logger.error({ reference }, '[FLEXPAIE] Callback ignoré : ce numéro de commande appartient à un autre paiement');
      return 'pending';
    }
    await db.query('UPDATE subscription_payments SET order_number = $2 WHERE reference = $1 AND order_number IS NULL', [reference, orderNumber]);
  }
  const status = STATUS_BY_CODE[tx.status || ''] || 'pending';
  if (status === 'pending') return 'pending';

  if (status === 'paid') {
    const amountOk = tx.amount !== undefined && Math.abs(tx.amount - Number(payment.amount)) < 0.01;
    const currencyOk = (tx.currency || '').toUpperCase() === payment.currency;
    const referenceOk = !tx.reference || tx.reference === payment.reference;
    if (!amountOk || !currencyOk || !referenceOk) {
      logger.error({ reference, tx }, '[FLEXPAIE] Montant, devise ou référence ne correspondent pas : paiement non appliqué');
      return 'pending';
    }
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Only one caller (callback, polling) moves the row out of 'pending'.
    const moved = await client.query(
      `UPDATE subscription_payments
          SET status = $2, channel = $3, amount_customer = $4, settled_at = now()
        WHERE reference = $1 AND status = 'pending'
        RETURNING company_id, plan, months`,
      [reference, status, tx.channel || null, tx.amountCustomer ?? null],
    );
    if (moved.rowCount && status === 'paid' && payment.product === 'finance_credits') {
      // REM Finance credit pack: credits only, the subscription (paid_until, plan) is not touched.
      const { company_id } = moved.rows[0];
      const credits = Number(payment.credits);
      if (!Number.isInteger(credits) || credits <= 0) throw new Error(`Paiement ${reference} sans nombre de jetons`);
      await creditPurchase(client, company_id, reference, credits, String(payment.plan));
      logger.info({ reference, company_id, credits }, '[FLEXPAIE] Paiement confirmé, jetons REM Finance crédités');
    } else if (moved.rowCount && status === 'paid') {
      const { company_id, plan, months } = moved.rows[0];
      // Months are added after whatever access is already paid or still on trial.
      await client.query(
        `UPDATE companies
            SET paid_until = GREATEST(now(), COALESCE(paid_until, now()), COALESCE(trial_ends_at AT TIME ZONE 'UTC', now()))
                             + make_interval(months => $3),
                plan_type = $2, chosen_plan = $2, is_premium = true,
                billing_provider = 'flexpaie', renewal_reminder_sent = NULL, updated_at = now()
          WHERE id = $1`,
        [company_id, plan, months],
      );
      logger.info({ reference, company_id, plan, months }, '[FLEXPAIE] Paiement confirmé, accès prolongé');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return status;
}

// GET /api/billing/flexpaie/payments/:reference — polled by the billing page.
export const flexpaiePaymentStatus = async (req: Request, res: Response): Promise<void> => {
  const { companyId } = session(req);
  const { reference } = req.params;
  try {
    const owned = await db.query(
      'SELECT reference FROM subscription_payments WHERE reference = $1 AND company_id = $2',
      [reference, companyId],
    );
    if (!owned.rowCount) {
      res.status(404).json({ error: 'Paiement introuvable.' });
      return;
    }
    const status = await verifyAndSettle(reference);
    const company = await db.query(
      'SELECT plan_type, chosen_plan, is_premium, paid_until, currency FROM companies WHERE id = $1',
      [companyId],
    );
    res.json({ status, company: company.rows[0] });
  } catch (error) {
    logger.error(error, '[FLEXPAIE] Vérification impossible');
    res.status(502).json({ error: 'Vérification FlexPaie impossible pour le moment.' });
  }
};

// POST /api/webhooks/flexpaie — FlexPaie's callback. The body is only a hint: the
// payment is applied after our own check call to FlexPaie.
export const flexpaieWebhook = async (req: Request, res: Response): Promise<void> => {
  const expected = process.env.FLEXPAIE_CALLBACK_TOKEN;
  if (expected) {
    const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
  }
  const reference = typeof req.body?.reference === 'string' ? req.body.reference : '';
  const order = /^[\w-]{1,80}$/.test(String(req.body?.orderNumber ?? '')) ? String(req.body.orderNumber) : undefined;
  res.status(200).json({ received: true });
  if (!reference) return;
  // The check runs after the 200. On Vercel a function can be frozen once the
  // response is sent: waitUntil keeps it alive until the check is done
  // (outside Vercel it does nothing and the promise simply runs on).
  waitUntil(
    verifyAndSettle(reference, order)
      .then((status) => logger.info({ reference, status }, '[FLEXPAIE] Callback traité'))
      .catch((error) => logger.error(error, '[FLEXPAIE] Callback : vérification impossible')),
  );
};

// The scheduler's secret, as sent by the request: header X-Cron-Secret (POST,
// external schedulers) or Authorization: Bearer <CRON_SECRET> (GET, Vercel Cron).
export function cronAuthorized(given: string): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 16 || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function bearerToken(req: Request): string {
  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  return match ? match[1].trim() : '';
}

// POST /api/billing/flexpaie/reminders — run once a day by a scheduler, with the
// header X-Cron-Secret. Reminds admins 7 days, 3 days and on the day access ends.
export const sendRenewalReminders = async (req: Request, res: Response): Promise<void> => {
  if (!cronAuthorized(String(req.headers['x-cron-secret'] || ''))) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  await runRenewalReminders(res);
};

// GET /api/billing/flexpaie/reminders — the same job for Vercel Cron, which sends
// a GET with Authorization: Bearer <CRON_SECRET>.
export const cronRenewalReminders = async (req: Request, res: Response): Promise<void> => {
  if (!cronAuthorized(bearerToken(req))) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  await runRenewalReminders(res);
};

async function runRenewalReminders(res: Response): Promise<void> {
  await purgeIdempotency().catch((error) => logger.error(error, '[MAINTENANCE] Purge impossible'));
  try {
    const due = await db.query(
      `WITH ends AS (
         SELECT id, name, renewal_reminder_sent,
                COALESCE(paid_until, trial_ends_at AT TIME ZONE 'UTC') AS access_end
           FROM companies
          WHERE billing_provider = 'flexpaie' AND plan_type IS DISTINCT FROM 'unlimited')
       SELECT id, name, access_end, renewal_reminder_sent,
              (access_end::date - now()::date) AS days_left
         FROM ends
        WHERE access_end IS NOT NULL AND (access_end::date - now()::date) IN (7, 3, 0)`,
    );
    let sent = 0;
    for (const c of due.rows) {
      const tag = `${new Date(c.access_end).toISOString().slice(0, 10)}:${c.days_left}`;
      if (c.renewal_reminder_sent === tag) continue;
      const admins = await db.query(
        `SELECT email, first_name FROM users WHERE company_id = $1 AND role = 'ADMIN' AND is_active IS NOT FALSE`,
        [c.id],
      );
      let delivered = false;
      for (const admin of admins.rows) {
        if (await sendReminderEmail(admin.email, admin.first_name, c.name, Number(c.days_left))) delivered = true;
      }
      // Mark the reminder only once an e-mail actually left, so a missing key or a
      // refused send is retried on the next run instead of being silently skipped.
      if (!delivered) continue;
      await db.query('UPDATE companies SET renewal_reminder_sent = $2 WHERE id = $1', [c.id, tag]);
      sent += 1;
    }
    res.json({ companiesReminded: sent });
  } catch (error) {
    logger.error(error, '[FLEXPAIE] Rappels impossibles');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
}

async function sendReminderEmail(to: string, firstName: string | null, companyName: string, daysLeft: number): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.BILLING_FROM_EMAIL;
  const when = daysLeft === 0 ? "aujourd'hui" : `dans ${daysLeft} jours`;
  const subject = `REM : votre accès ${companyName} se termine ${when}`;
  const text =
    `Bonjour ${firstName || ''},\n\n` +
    `L'accès de ${companyName} à Robust Enterprise Management se termine ${when}.\n` +
    `Pour continuer sans interruption, renouvelez votre abonnement par mobile money ou carte via FlexPaie :\n` +
    `${frontendUrl()}/billing\n\n` +
    `L'équipe Robust Code`;
  if (!key || !from) {
    logger.warn({ to, daysLeft }, '[FLEXPAIE] Rappel non envoyé : RESEND_API_KEY ou BILLING_FROM_EMAIL manquant');
    return false;
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to, subject, text }),
  });
  if (!response.ok) {
    logger.error({ to, status: response.status }, '[FLEXPAIE] Envoi du rappel refusé');
    return false;
  }
  return true;
}
