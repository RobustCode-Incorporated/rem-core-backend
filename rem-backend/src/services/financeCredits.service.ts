// REM Finance prepaid credits ("jetons"). Two markets are metered with the same rules:
// the DRC (packs in USD/CDF through FlexPaie) and Belgium with the other companies
// billed in euros (packs in EUR by card, see financeCreditOrders.service.ts).
// Everyone else uses REM Finance without counting, and so does a market whose sale is
// closed (isMetered): nobody is ever charged for what they cannot buy.
//
// Every movement is a row of finance_credit_ledger (append-only, unique reference)
// and companies.finance_credits is kept equal to the sum of those rows: both are
// written in the same statement or the same transaction.
//
// Each SQL statement starts with a /* fc:<name> */ tag: it names the statement in
// logs and lets the tests recognise it.

import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { euroOffer } from './financeEuroOffer.service';
import type { CustomerRow } from './financeInvoices.service';
import { LEGAL_COLUMNS } from './companyLegal.service';

const logger = createLogger();

export * from './financePacks';

export const WELCOME_CREDITS = 20;
export const CREDIT_VALIDITY_MONTHS = 12;

// ---------------------------------------------------------------------------
// Who is metered

const DRC_NAMES = new Set([
  'rdc',
  'rd congo',
  'drc',
  'cd',
  'cod',
  'congo kinshasa',
  'republique democratique du congo',
  'democratic republic of the congo',
  'democratic republic of congo',
]);

// Lowercase, no accents, punctuation turned into spaces, single spaces.
export function normalizeCountry(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function isDrcCompany(row: { country?: unknown; currency?: unknown } | null | undefined): boolean {
  if (!row) return false;
  if (String(row.currency ?? '').trim().toUpperCase() === 'CDF') return true;
  const country = normalizeCountry(row.country);
  // "R.D.C." becomes "r d c": also try without the spaces.
  return DRC_NAMES.has(country) || DRC_NAMES.has(country.replace(/ /g, ''));
}

const BELGIAN_NAMES = /(^| )(belgique|belgie|belgium|belgien)( |$)/;

// Where a company would buy. CD: packs in USD/CDF through FlexPaie. EUR: packs in euros by
// card. null: nothing to buy. Whether it is counted today is isMetered.
export type CreditMarket = 'CD' | 'EUR';

export interface MarketRow {
  country?: unknown;
  currency?: unknown;
  legal_country?: unknown;
}

// The country chosen in the legal settings wins over the free text typed at sign-up.
export function creditMarket(row: MarketRow | null | undefined): CreditMarket | null {
  if (!row) return null;
  if (row.legal_country === 'BE') return 'EUR';
  if (isDrcCompany(row)) return 'CD';
  const country = normalizeCountry(row.country);
  if (country === 'be' || country === 'bel' || BELGIAN_NAMES.test(country)) return 'EUR';
  return String(row.currency ?? '').trim().toUpperCase() === 'EUR' ? 'EUR' : null;
}

const DRC_PAUSE = 'FINANCE_DRC_METERING_PAUSED';

// Explicit pause of the DRC, for as long as its credits cannot be bought. Off by default:
// only "true" pauses, and any other word is reported rather than guessed.
export function drcMeteringPaused(): boolean {
  const value = (process.env[DRC_PAUSE] || '').trim().toLowerCase();
  if (value === 'true') return true;
  if (value && value !== 'false') logger.error(`[FINANCE-CREDITS] ${DRC_PAUSE} vaut true ou false : valeur ignorée, la RDC est comptée`);
  return false;
}

// Whether credits are counted for this company right now. Not metered: free use, no welcome
// credits, no ledger row, no expiry applied; an existing balance is left as it is and counts
// again when metering resumes. Euros: only while this company can buy (euroOffer). The DRC
// depends on its own pause and on nothing of the euro sale.
export function isMetered(row: (MarketRow & Partial<CustomerRow>) | null | undefined): boolean {
  const market = creditMarket(row);
  if (market === 'CD') return !drcMeteringPaused();
  return market === 'EUR' && euroOffer(row as CustomerRow).open;
}

// ---------------------------------------------------------------------------
// Ledger

export interface Queryable {
  query: (text: string, params?: any[]) => Promise<any>;
}

export interface CreditStatus {
  companyId: string;
  metered: boolean;
  market: CreditMarket | null;
  balance: number;
  expiresAt: string | null;
  currency: string | null;
}

type CompanyCreditRow = CustomerRow & {
  id: string;
  finance_credits: number | string | null;
  finance_credits_expire_at: Date | string | null;
  welcomed: boolean;
};

const iso = (value: Date | string | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null;

const COMPANY_SELECT = `SELECT c.id, c.country, c.currency, ${LEGAL_COLUMNS.map((x) => `c.${x}`).join(', ')}, c.finance_credits, c.finance_credits_expire_at,
          EXISTS (SELECT 1 FROM finance_credit_ledger l WHERE l.reference = 'welcome:' || c.id::text) AS welcomed
     FROM companies c WHERE c.id = $1`;

async function readCompany(q: Queryable, companyId: string, lock = false): Promise<CompanyCreditRow | null> {
  const r = await q.query(`/* fc:company */ ${COMPANY_SELECT}${lock ? ' FOR UPDATE OF c' : ''}`, [companyId]);
  return r.rows[0] || null;
}

// The welcome credits, once per company: the reference welcome:<id> is unique.
async function grantWelcome(q: Queryable, companyId: string): Promise<void> {
  await q.query(
    `/* fc:welcome */ WITH ins AS (
       INSERT INTO finance_credit_ledger (company_id, delta, kind, reference)
       VALUES ($1::uuid, $2, 'welcome', 'welcome:' || $1::uuid::text)
       ON CONFLICT (reference) DO NOTHING
       RETURNING company_id, delta)
     UPDATE companies c
        SET finance_credits = c.finance_credits + ins.delta,
            finance_credits_expire_at = CASE
              WHEN c.finance_credits_expire_at IS NULL OR c.finance_credits_expire_at < now()
              THEN now() + make_interval(months => $3) ELSE c.finance_credits_expire_at END
       FROM ins WHERE c.id = ins.company_id`,
    [companyId, WELCOME_CREDITS, CREDIT_VALIDITY_MONTHS],
  );
}

// Credits past their expiry date are removed by an 'expire' row of -balance.
// The row lock makes a second, parallel expiry see a zero balance and do nothing.
async function expireIfDue(q: Queryable, companyId: string): Promise<void> {
  await q.query(
    `/* fc:expire */ WITH cur AS (
       SELECT id, finance_credits AS bal, finance_credits_expire_at AS exp
         FROM companies
        WHERE id = $1 AND finance_credits > 0 AND finance_credits_expire_at < now()
        FOR UPDATE),
     ins AS (
       INSERT INTO finance_credit_ledger (company_id, delta, kind, reference)
       SELECT id, -bal, 'expire',
              'expire:' || id::text || ':' || floor(extract(epoch FROM exp))::bigint::text
                || ':' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text
         FROM cur
       ON CONFLICT (reference) DO NOTHING
       RETURNING company_id, delta)
     UPDATE companies c SET finance_credits = c.finance_credits + ins.delta
       FROM ins WHERE c.id = ins.company_id`,
    [companyId],
  );
}

const isExpired = (row: CompanyCreditRow) =>
  Number(row.finance_credits) > 0 &&
  row.finance_credits_expire_at !== null &&
  new Date(row.finance_credits_expire_at).getTime() < Date.now();

// Welcome credits and expiry, applied only when needed, then the fresh row.
async function prepare(q: Queryable, companyId: string, lock = false): Promise<CompanyCreditRow | null> {
  let row = await readCompany(q, companyId, lock);
  if (!row || !isMetered(row)) return row;
  let changed = false;
  if (!row.welcomed) {
    await grantWelcome(q, companyId);
    changed = true;
  }
  if (changed) row = (await readCompany(q, companyId)) || row;
  if (isExpired(row)) {
    await expireIfDue(q, companyId);
    row = (await readCompany(q, companyId)) || row;
  }
  return row;
}

function toStatus(row: CompanyCreditRow): CreditStatus {
  const market = creditMarket(row);
  const metered = isMetered(row);
  return {
    companyId: row.id,
    metered,
    market,
    balance: Number(row.finance_credits) || 0,
    expiresAt: metered ? iso(row.finance_credits_expire_at) : null,
    currency: row.currency,
  };
}

// Balance of a company, after lazy welcome credits and expiry. null = unknown company.
export async function getStatus(companyId: string): Promise<CreditStatus | null> {
  const row = await prepare(db, companyId);
  return row ? toStatus(row) : null;
}

export async function history(companyId: string, limit = 20) {
  const r = await db.query(
    `/* fc:history */ SELECT kind, delta, action, units, created_at
       FROM finance_credit_ledger WHERE company_id = $1
      ORDER BY created_at DESC, id DESC LIMIT $2`,
    [companyId, limit],
  );
  return r.rows.map((x: any) => ({
    kind: x.kind,
    delta: Number(x.delta),
    action: x.action,
    units: x.units === null || x.units === undefined ? null : Number(x.units),
    createdAt: iso(x.created_at),
  }));
}

export async function inTransaction<T>(work: (client: Queryable) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

class Abort<T> extends Error {
  constructor(public readonly value: T) {
    super('abort');
  }
}

// Like inTransaction, but `abort(value)` rolls back and returns value.
async function attempt<T>(work: (client: Queryable, abort: (value: T) => never) => Promise<T>): Promise<T> {
  try {
    return await inTransaction((client) =>
      work(client, (value: T) => {
        throw new Abort(value);
      }),
    );
  } catch (error) {
    if (error instanceof Abort) return error.value as T;
    throw error;
  }
}

export type ConsumeResult =
  | { ok: true; charged: number; balance: number; metered: boolean; replay?: boolean }
  | { ok: false; error: 'FINANCE_CREDITS_EXHAUSTED'; balance: number; market: CreditMarket }
  | { ok: false; error: 'UNKNOWN_COMPANY' }
  | { ok: false; error: 'IDEMPOTENCY_KEY_CONFLICT' };

// Takes `units` credits for one REM Finance action. Atomic and idempotent:
//  - the company row is locked for the whole transaction, so parallel calls are
//    applied one after the other and the balance never goes below zero;
//  - a key already used returns ok with the current balance and charges nothing.
export async function consume(
  companyId: string,
  units: number,
  action: string,
  idempotencyKey: string,
): Promise<ConsumeResult> {
  const reference = `consume:${idempotencyKey}`;
  return attempt<ConsumeResult>(async (q, abort) => {
    const row = await prepare(q, companyId, true);
    if (!row) return abort({ ok: false, error: 'UNKNOWN_COMPANY' });
    const balance = Number(row.finance_credits) || 0;
    if (!isMetered(row)) return { ok: true, charged: 0, balance, metered: false };

    const seen = await q.query(`/* fc:seen */ SELECT company_id FROM finance_credit_ledger WHERE reference = $1`, [reference]);
    if (seen.rows[0]) {
      // Nothing debited yet: commit, so welcome credits or an expiry stay applied.
      if (seen.rows[0].company_id !== companyId) return { ok: false, error: 'IDEMPOTENCY_KEY_CONFLICT' };
      return { ok: true, charged: 0, balance, metered: true, replay: true };
    }

    const taken = await q.query(
      `/* fc:debit */ UPDATE companies SET finance_credits = finance_credits - $2
        WHERE id = $1 AND finance_credits >= $2
        RETURNING finance_credits`,
      [companyId, units],
    );
    // Nothing was written by the debit: commit, so welcome credits or an expiry stay applied.
    if (!taken.rowCount) return { ok: false, error: 'FINANCE_CREDITS_EXHAUSTED', balance, market: creditMarket(row)! };

    const logged = await q.query(
      `/* fc:consume */ INSERT INTO finance_credit_ledger (company_id, delta, kind, reference, action, units)
       VALUES ($1, $2, 'consume', $3, $4, $5)
       ON CONFLICT (reference) DO NOTHING RETURNING id`,
      [companyId, -units, reference, action, units],
    );
    // Same key used at the same instant by another company: undo the debit.
    if (!logged.rowCount) return abort({ ok: false, error: 'IDEMPOTENCY_KEY_CONFLICT' });

    return { ok: true, charged: units, balance: Number(taken.rows[0].finance_credits), metered: true };
  });
}

export type RefundResult =
  | { ok: true; refunded: number; balance: number }
  | { ok: false; error: 'UNKNOWN_COMPANY' };

// Gives back, once, the credits taken by the consume call that used this key.
export async function refund(companyId: string, idempotencyKey: string): Promise<RefundResult> {
  return inTransaction<RefundResult>(async (q) => {
    const row = await readCompany(q, companyId, true);
    if (!row) return { ok: false, error: 'UNKNOWN_COMPANY' };
    const balance = Number(row.finance_credits) || 0;

    const original = await q.query(
      `/* fc:original */ SELECT company_id, delta, action FROM finance_credit_ledger WHERE reference = $1`,
      [`consume:${idempotencyKey}`],
    );
    const consumed = original.rows[0];
    if (!consumed || consumed.company_id !== companyId || Number(consumed.delta) >= 0) {
      return { ok: true, refunded: 0, balance };
    }
    const units = -Number(consumed.delta);

    const back = await q.query(
      `/* fc:refund */ WITH ins AS (
         INSERT INTO finance_credit_ledger (company_id, delta, kind, reference, action, units)
         VALUES ($1, $2, 'refund', $3, $4, $2)
         ON CONFLICT (reference) DO NOTHING
         RETURNING company_id, delta)
       UPDATE companies c SET finance_credits = c.finance_credits + ins.delta
         FROM ins WHERE c.id = ins.company_id
       RETURNING c.finance_credits`,
      [companyId, units, `refund:${idempotencyKey}`, consumed.action],
    );
    if (!back.rowCount) return { ok: true, refunded: 0, balance };
    return { ok: true, refunded: units, balance: Number(back.rows[0].finance_credits) };
  });
}

// Called by the FlexPaie and card settlements, inside their transaction, when the
// payment moves to paid. False when this payment was already credited. The whole balance gets a new expiry: now + 12 months.
// Credits already past their date are removed first, so a purchase never revives them.
export async function creditPurchase(
  q: Queryable,
  companyId: string,
  paymentReference: string,
  credits: number,
  packId: string,
): Promise<boolean> {
  await expireIfDue(q, companyId);
  const r = await q.query(
    `/* fc:purchase */ WITH ins AS (
       INSERT INTO finance_credit_ledger (company_id, delta, kind, reference, action)
       VALUES ($1, $2, 'purchase', $3, $4)
       ON CONFLICT (reference) DO NOTHING
       RETURNING company_id, delta)
     UPDATE companies c
        SET finance_credits = c.finance_credits + ins.delta,
            finance_credits_expire_at = now() + make_interval(months => $5)
       FROM ins WHERE c.id = ins.company_id
     RETURNING c.finance_credits`,
    [companyId, credits, `pay:${paymentReference}`, `pack:${packId}`.slice(0, 40), CREDIT_VALIDITY_MONTHS],
  );
  return Boolean(r.rowCount);
}

// What is left of one purchase. Credits are spent oldest first, so a purchase still has
// what the balance holds beyond everything granted after it. Rows that took a purchase
// back or restored it (reverse:/restore:<payment reference>:<cause>) follow that purchase.
async function unusedOfPurchase(q: Queryable, companyId: string, paymentReference: string): Promise<number> {
  const r = await q.query(
    `/* fc:unused */ WITH grants AS (
       SELECT g.reference, g.created_at,
              g.delta + COALESCE((SELECT SUM(m.delta) FROM finance_credit_ledger m
                                   WHERE m.company_id = g.company_id
                                     AND split_part(m.reference, ':', 1) IN ('reverse', 'restore')
                                     AND split_part(m.reference, ':', 2) = split_part(g.reference, ':', 2)), 0) AS credits
         FROM finance_credit_ledger g
        WHERE g.company_id = $2 AND g.delta > 0 AND g.kind IN ('welcome', 'purchase', 'adjust')
          AND split_part(g.reference, ':', 1) <> 'restore')
     SELECT p.credits, c.finance_credits AS balance,
            COALESCE((SELECT SUM(l.credits) FROM grants l WHERE l.created_at > p.created_at), 0) AS later
       FROM grants p, companies c
      WHERE p.reference = $1 AND c.id = $2`,
    [`pay:${paymentReference}`, companyId],
  );
  const row = r.rows[0];
  if (!row) return 0;
  return Math.max(0, Math.min(Number(row.credits), Number(row.balance) - Number(row.later)));
}

// Moves the balance and writes the matching ledger row, once per reference.
async function move(q: Queryable, companyId: string, delta: number, kind: 'reversal' | 'adjust', reference: string, action: string) {
  const r = await q.query(
    `/* fc:move */ WITH ins AS (
       INSERT INTO finance_credit_ledger (company_id, delta, kind, reference, action)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (reference) DO NOTHING
       RETURNING company_id, delta)
     UPDATE companies c SET finance_credits = c.finance_credits + ins.delta
       FROM ins WHERE c.id = ins.company_id`,
    [companyId, delta, kind, reference, action],
  );
  return Boolean(r.rowCount);
}

// The payment of a pack went back to the customer: its unused credits are removed, once
// per cause. Returns how many were removed. Credits already spent are never claimed back.
export async function reversePurchase(
  q: Queryable,
  companyId: string,
  paymentReference: string,
  packId: string,
  cause: 'refund' | 'dispute',
): Promise<number> {
  // Locked first: an action running at the same time is counted before or after, never half.
  await readCompany(q, companyId, true);
  await expireIfDue(q, companyId);
  const units = await unusedOfPurchase(q, companyId, paymentReference);
  if (!units) return 0;
  return (await move(q, companyId, -units, 'reversal', `reverse:${paymentReference}:${cause}`, `pack:${packId}`)) ? units : 0;
}

// A dispute was won: the credits removed when it opened come back, once.
export async function restorePurchase(
  q: Queryable,
  companyId: string,
  paymentReference: string,
  packId: string,
  units: number,
): Promise<void> {
  await readCompany(q, companyId, true);
  await expireIfDue(q, companyId);
  if (units > 0) await move(q, companyId, units, 'adjust', `restore:${paymentReference}:dispute`, `pack:${packId}`);
}

// Links built from FRONTEND_URL, shared by the internal API and the handoff. A euro company
// may have no ERP subscription (it came from REM Finance), and the dashboard is closed
// without one: it goes straight to the credits page.
export function financeCreditLinks(market: CreditMarket | null = null) {
  const base = (process.env.FRONTEND_URL || 'https://erp.robust-code.com').replace(/\/$/, '');
  const billingUrl = `${base}/billing?tab=finance`;
  return {
    billingUrl,
    exhaustedUrl: market === 'EUR' ? `${billingUrl}&finance=credits_exhausted` : `${base}/dashboard?finance=credits_exhausted`,
  };
}
