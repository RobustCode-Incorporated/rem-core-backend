import { Request, Response, NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { createLogger } from '../config/logger';
import { db } from '../config/db';
import { FlexCurrency, flexpaieConfig, formatAmount } from '../services/flexpaie.service';
import {
  CREDIT_VALIDITY_MONTHS,
  FINANCE_CREDIT_PACKS,
  WELCOME_CREDITS,
  consume,
  creditMarket,
  financeCreditLinks,
  findPack,
  getStatus,
  history,
  packPrice,
  refund,
} from '../services/financeCredits.service';
import { creditOrderStatus, euroPacks, openCreditCheckout } from '../services/financeCreditOrders.service';
import { PHONE_ERROR, paymentMethodFrom, startFlexpaiePayment } from './flexpaie.controller';

const logger = createLogger();
const MIN_METER_SECRET_LENGTH = 32;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTION = /^[a-z0-9._-]{1,40}$/;

function session(req: Request) {
  return (req as any).user as { id: string; companyId: string; role: string };
}

// ---------------------------------------------------------------------------
// Internal API for REM Finance (server to server)
// Authorization: Bearer <FINANCE_METER_SECRET>. Without a secret of at least 32
// characters every internal route answers 503.

const digest = (value: string) => createHash('sha256').update(value).digest();

export const requireFinanceMeterSecret = (req: Request, res: Response, next: NextFunction): void => {
  const secret = process.env.FINANCE_METER_SECRET || '';
  if (secret.length < MIN_METER_SECRET_LENGTH) {
    res.status(503).json({ error: 'FINANCE_METER_DISABLED' });
    return;
  }
  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  const given = match ? match[1].trim() : '';
  // Hashes have the same length: the comparison time says nothing about the secret.
  if (!given || !timingSafeEqual(digest(given), digest(secret))) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  next();
};

const validKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 8 && value.length <= 100;

// GET /api/internal/finance-credits/:erpCompanyId
export const internalCreditStatus = async (req: Request, res: Response): Promise<void> => {
  const { erpCompanyId } = req.params;
  if (!UUID.test(erpCompanyId)) {
    res.status(404).json({ error: 'UNKNOWN_COMPANY' });
    return;
  }
  try {
    const status = await getStatus(erpCompanyId);
    if (!status) {
      res.status(404).json({ error: 'UNKNOWN_COMPANY' });
      return;
    }
    res.json({
      metered: status.metered,
      balance: status.balance,
      expiresAt: status.expiresAt,
      // Euro companies keep reading REM Finance with an empty balance; only paid actions stop.
      readableWhenExhausted: status.market === 'EUR',
      ...financeCreditLinks(status.market),
    });
  } catch (error) {
    logger.error(error, '[FINANCE-CREDITS] Lecture du solde impossible');
    res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
};

// POST /api/internal/finance-credits/consume { erpCompanyId, units, action, idempotencyKey }
export const internalConsume = async (req: Request, res: Response): Promise<void> => {
  const { erpCompanyId, units, action, idempotencyKey } = req.body || {};
  if (
    typeof erpCompanyId !== 'string' || !UUID.test(erpCompanyId) ||
    !Number.isInteger(units) || units < 1 || units > 100 ||
    typeof action !== 'string' || !ACTION.test(action) ||
    !validKey(idempotencyKey)
  ) {
    res.status(400).json({ ok: false, error: 'INVALID_REQUEST' });
    return;
  }
  try {
    const result = await consume(erpCompanyId, units, action, idempotencyKey);
    if (!('error' in result)) {
      res.json({ ok: true, charged: result.charged, balance: result.balance, metered: result.metered });
      return;
    }
    if (result.error === 'UNKNOWN_COMPANY') {
      res.status(404).json({ error: 'UNKNOWN_COMPANY' });
      return;
    }
    if (result.error === 'IDEMPOTENCY_KEY_CONFLICT') {
      res.status(400).json({ ok: false, error: 'IDEMPOTENCY_KEY_CONFLICT' });
      return;
    }
    const { balance, market } = result as { balance: number; market: 'CD' | 'EUR' };
    res.status(402).json({ ok: false, error: 'FINANCE_CREDITS_EXHAUSTED', balance, ...financeCreditLinks(market) });
  } catch (error) {
    logger.error(error, '[FINANCE-CREDITS] Débit impossible');
    res.status(500).json({ ok: false, error: 'INTERNAL_ERROR' });
  }
};

// POST /api/internal/finance-credits/refund { erpCompanyId, idempotencyKey }
export const internalRefund = async (req: Request, res: Response): Promise<void> => {
  const { erpCompanyId, idempotencyKey } = req.body || {};
  if (typeof erpCompanyId !== 'string' || !UUID.test(erpCompanyId) || !validKey(idempotencyKey)) {
    res.status(400).json({ ok: false, error: 'INVALID_REQUEST' });
    return;
  }
  try {
    const result = await refund(erpCompanyId, idempotencyKey);
    if ('error' in result) {
      res.status(404).json({ error: 'UNKNOWN_COMPANY' });
      return;
    }
    res.json({ ok: true, refunded: result.refunded, balance: result.balance });
  } catch (error) {
    logger.error(error, '[FINANCE-CREDITS] Remboursement impossible');
    res.status(500).json({ ok: false, error: 'INTERNAL_ERROR' });
  }
};

// ---------------------------------------------------------------------------
// Billing page (user session)

// GET /api/billing/finance-credits — balance, packs and the last 20 movements.
export const financeCreditsOverview = async (req: Request, res: Response): Promise<void> => {
  const { companyId, role } = session(req);
  try {
    const status = await getStatus(companyId);
    if (!status) {
      res.status(404).json({ error: 'Entreprise introuvable.' });
      return;
    }
    // Euro companies pay by card (Stripe); without configured prices no pack and no price is sent.
    const euro = status.market === 'EUR' ? euroPacks() : null;
    res.json({
      metered: status.metered,
      balance: status.balance,
      expiresAt: status.expiresAt,
      currency: status.currency,
      paymentProvider: euro ? 'stripe' : 'flexpaie',
      welcomeCredits: WELCOME_CREDITS,
      validityMonths: CREDIT_VALIDITY_MONTHS,
      packs: euro ?? FINANCE_CREDIT_PACKS,
      canPurchase: role === 'ADMIN',
      paymentEnabled: euro ? euro.length > 0 : Boolean(flexpaieConfig()),
      history: status.metered ? await history(companyId, 20) : [],
    });
  } catch (error) {
    logger.error(error, '[FINANCE-CREDITS] Aperçu impossible');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
};

const CARD_UNAVAILABLE = "L'achat de jetons par carte n'est pas encore ouvert. Contactez-nous.";

// A euro company buys by card. The body only names a pack: the price and the number of
// credits come from the server.
async function cardCheckout(res: Response, companyId: string, userId: string, body: any): Promise<void> {
  const packs = euroPacks();
  if (!packs.length) {
    res.status(503).json({ code: 'CARD_NOT_AVAILABLE', error: CARD_UNAVAILABLE });
    return;
  }
  const pack = packs.find((p) => p.id === body?.pack);
  if (!pack) {
    res.status(400).json({ error: 'Pack inconnu.' });
    return;
  }
  try {
    const { reference, url } = await openCreditCheckout({ companyId, userId, pack });
    res.status(201).json({ reference, method: 'card', url });
  } catch (error) {
    logger.error(error, '[JETONS CARTE] Page de paiement impossible');
    res.status(502).json({ code: 'CARD_ERROR', error: 'La page de paiement ne peut pas être ouverte pour le moment. Réessayez dans un instant.' });
  }
}

// GET /api/billing/finance-credits/orders/:id, polled after a card payment. It only reads
// the order: credits are granted by Stripe's webhook and nowhere else.
export const financeCreditOrder = async (req: Request, res: Response): Promise<void> => {
  const { companyId } = session(req);
  try {
    const order = await creditOrderStatus(companyId, req.params.id);
    if (!order) {
      res.status(404).json({ error: 'Commande introuvable.' });
      return;
    }
    res.json(order);
  } catch (error) {
    logger.error(error, '[JETONS CARTE] Lecture de la commande impossible');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
};

// POST /api/billing/finance-credits/checkout
//   DRC: { pack, currency, method, phone? } through FlexPaie; euros: { pack } by card.
export const financeCreditsCheckout = async (req: Request, res: Response): Promise<void> => {
  const { companyId, role, id: userId } = session(req);
  if (role !== 'ADMIN') {
    res.status(403).json({ error: "Seul l'administrateur peut acheter des jetons REM Finance." });
    return;
  }
  let market: ReturnType<typeof creditMarket>;
  try {
    const company = await db.query('SELECT country, currency, legal_country FROM companies WHERE id = $1', [companyId]);
    if (!company.rows[0]) {
      res.status(404).json({ error: 'Entreprise introuvable.' });
      return;
    }
    market = creditMarket(company.rows[0]);
  } catch (error) {
    logger.error(error, '[FINANCE-CREDITS] Entreprise illisible');
    res.status(500).json({ error: 'Erreur serveur.' });
    return;
  }
  if (market === 'EUR') return cardCheckout(res, companyId, userId, req.body);
  if (market === null) {
    res.status(400).json({ error: "Pour votre entreprise, REM Finance est inclus : il n'y a rien à acheter." });
    return;
  }

  const config = flexpaieConfig();
  if (!config) {
    res.status(503).json({ error: "Le paiement FlexPaie n'est pas encore activé." });
    return;
  }

  const pack = findPack(req.body?.pack);
  const currency = String(req.body?.currency || 'USD').toUpperCase() as FlexCurrency;
  const { method, phone, phoneInvalid } = paymentMethodFrom(req.body);
  if (!pack || !method || (currency !== 'USD' && currency !== 'CDF')) {
    res.status(400).json({ error: 'Pack, devise ou moyen de paiement invalide.' });
    return;
  }
  if (phoneInvalid) {
    res.status(400).json({ error: PHONE_ERROR });
    return;
  }

  try {
    const started = await startFlexpaiePayment(config, {
      companyId,
      userId,
      plan: pack.id,
      months: null,
      amount: formatAmount(packPrice(pack, currency), currency),
      currency,
      method,
      phone,
      returnPath: '/billing?tab=finance&',
      product: 'finance_credits',
      credits: pack.credits,
    });
    res.status(started.status).json(started.body);
  } catch (error) {
    logger.error(error, '[FINANCE-CREDITS] Demande de paiement impossible');
    res.status(502).json({ error: 'FlexPaie est injoignable pour le moment. Réessayez dans un instant.' });
  }
};
