import type { PoolClient } from 'pg';
import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { Actor, withTransaction } from '../config/transaction';
import { TIME_ZONES } from './invoice.service';

/**
 * Daily, monthly and yearly closings. The rules are explained in docs/CLOTURES-ET-JOURNAL.md; in short:
 * a period is closed once it is over in the time zone of the company, in order, days without a sale included.
 * A closing covers the documents that follow the ones of the previous closing, by number, so that each invoice
 * and each credit note is in exactly one daily, one monthly and one yearly closing, whatever happens to the dates.
 */
type Queryable = Pick<PoolClient, 'query'>;
export type Kind = 'DAY' | 'MONTH' | 'YEAR';
export interface Period { kind: Kind; start: string; end: string }
/** Last closed day of each kind ("2026-12-31"), or null. */
export type LastClosed = Record<Kind, string | null>;

const logger = createLogger();
const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
const parts = (day: string) => day.split('-').map(Number) as [number, number, number];
export const nextDay = (day: string) => { const [y, m, d] = parts(day); return iso(y, m - 1, d + 1); };

export function periodOf(kind: Kind, day: string): Period {
  const [y, m] = parts(day);
  if (kind === 'DAY') return { kind, start: day, end: day };
  if (kind === 'MONTH') return { kind, start: iso(y, m - 1, 1), end: iso(y, m, 0) };
  return { kind, start: iso(y, 0, 1), end: iso(y, 11, 31) };
}

/**
 * The next period to close, or null when everything is up to date.
 * first: day of the first invoice. today: not over yet, so never closed, unless the company itself closes (final).
 */
export function nextPeriod(last: LastClosed, first: string, today: string, final = false): Period | null {
  if (last.DAY) {
    // A month, then a year, is closed right after its last day.
    for (const kind of ['MONTH', 'YEAR'] as const) {
      const period = periodOf(kind, last.DAY);
      const over = period.end === last.DAY || (final && last.DAY >= today);
      if (over && last[kind] !== period.end) return period;
    }
  }
  const day = last.DAY ? nextDay(last.DAY) : first;
  return day < today || (final && day === today) ? periodOf('DAY', day) : null;
}

const NUMBER = `substring(d.invoice_number from '[0-9]+$')::int`;

// Exact decimals, as text: "1234.50". Nothing goes through a floating-point number.
const money = (sql: string) => `COALESCE(${sql}, 0)::numeric(18,2)::text`;
const minus = (a: string, b: string) => `(COALESCE(${a}, 0) - COALESCE(${b}, 0))::numeric(18,2)::text`;
const carried = (key: string, sql: string) => `(COALESCE((b.c->>'${key}')::numeric, 0) + COALESCE(${sql}, 0))::numeric(18,2)::text`;

/** What a closing contains. $1 company, $2/$3 last numbers covered, $4/$5 period, $6 time zone, $7 totals of the previous closing. */
const FIGURES = `
  WITH inv AS (
    SELECT d.id, d.currency, ${NUMBER} AS seq, d.invoice_number AS number, d.net_amount AS net, d.vat_amount AS vat, d.total_amount AS gross
      FROM documents d
     WHERE d.company_id = $1 AND d.invoice_number IS NOT NULL AND ${NUMBER} > $2::int
       AND ${NUMBER} <= (SELECT max(${NUMBER}) FROM documents d WHERE d.company_id = $1 AND d.invoice_number IS NOT NULL AND d.invoice_date <= $5::date)),
  cn AS (
    SELECT n.id, n.currency, n.sequence AS seq, n.number, n.net_amount AS net, n.vat_amount AS vat, n.gross_amount AS gross
      FROM credit_notes n
     WHERE n.company_id = $1 AND n.sequence > $3::int
       AND n.sequence <= (SELECT max(sequence) FROM credit_notes WHERE company_id = $1 AND credit_date <= $5::date)),
  rates AS (
    SELECT currency, vat_rate AS rate, SUM(net) AS net, SUM(vat) AS vat, SUM(gross) AS gross, SUM(c_net) AS c_net, SUM(c_vat) AS c_vat, SUM(c_gross) AS c_gross
      FROM (SELECT inv.currency, i.vat_rate, i.net_amount AS net, i.vat_amount AS vat, i.gross_amount AS gross, 0 AS c_net, 0 AS c_vat, 0 AS c_gross
              FROM inv JOIN document_items i ON i.document_id = inv.id
            UNION ALL
            SELECT cn.currency, i.vat_rate, 0, 0, 0, i.net_amount, i.vat_amount, i.gross_amount FROM cn JOIN credit_note_items i ON i.credit_note_id = cn.id) x
     GROUP BY currency, vat_rate),
  -- Payments seen in the period: invoices already paid when issued, and later payments of any earlier invoice.
  paid AS (
    SELECT currency, count(*) AS count, SUM(amount) AS amount
      FROM (SELECT inv.currency, inv.gross AS amount FROM inv JOIN fiscal_audit_log l
                ON l.company_id = $1 AND l.entity_id = inv.id::text AND l.event IN ('INVOICE_ISSUED', 'INVOICE_BASELINE') AND l.after->>'status' = 'PAID'
            UNION ALL
            SELECT l.after->>'currency', (l.after->>'amount')::numeric FROM fiscal_audit_log l
             WHERE l.company_id = $1 AND l.event = 'INVOICE_PAID'
               AND l.occurred_at >= ($4::date::timestamp AT TIME ZONE $6) AND l.occurred_at < (($5::date + 1)::timestamp AT TIME ZONE $6)) x
     GROUP BY currency),
  before AS (
    SELECT p->>'currency' AS currency, p->'cumulative' AS c FROM jsonb_array_elements($7::jsonb) p),
  i AS (SELECT currency, count(*) AS count, (array_agg(number ORDER BY seq))[1] AS first, (array_agg(number ORDER BY seq DESC))[1] AS last,
               SUM(net) AS net, SUM(vat) AS vat, SUM(gross) AS gross FROM inv GROUP BY currency),
  c AS (SELECT currency, count(*) AS count, (array_agg(number ORDER BY seq))[1] AS first, (array_agg(number ORDER BY seq DESC))[1] AS last,
               SUM(net) AS net, SUM(vat) AS vat, SUM(gross) AS gross FROM cn GROUP BY currency),
  figures AS (
    SELECT currency, jsonb_build_object(
        'currency', currency,
        'invoices', jsonb_build_object('count', COALESCE(i.count, 0), 'first', i.first, 'last', i.last,
          'net', ${money('i.net')}, 'vat', ${money('i.vat')}, 'gross', ${money('i.gross')}),
        'credit_notes', jsonb_build_object('count', COALESCE(c.count, 0), 'first', c.first, 'last', c.last,
          'net', ${money('c.net')}, 'vat', ${money('c.vat')}, 'gross', ${money('c.gross')}),
        'result', jsonb_build_object('net', ${minus('i.net', 'c.net')}, 'vat', ${minus('i.vat', 'c.vat')}, 'gross', ${minus('i.gross', 'c.gross')}),
        'rates', COALESCE((SELECT jsonb_agg(jsonb_build_object('rate', r.rate::text, 'net', ${money('r.net')}, 'vat', ${money('r.vat')}, 'gross', ${money('r.gross')},
                   'credited_net', ${money('r.c_net')}, 'credited_vat', ${money('r.c_vat')}, 'credited_gross', ${money('r.c_gross')}) ORDER BY r.rate DESC NULLS LAST)
                   FROM rates r WHERE r.currency = k.currency), '[]'),
        'payments', jsonb_build_object('count', COALESCE(p.count, 0), 'amount', ${money('p.amount')}),
        'cumulative', jsonb_build_object(
          'invoiced_net', ${carried('invoiced_net', 'i.net')}, 'invoiced_vat', ${carried('invoiced_vat', 'i.vat')}, 'invoiced_gross', ${carried('invoiced_gross', 'i.gross')},
          'credited_net', ${carried('credited_net', 'c.net')}, 'credited_vat', ${carried('credited_vat', 'c.vat')}, 'credited_gross', ${carried('credited_gross', 'c.gross')})
      ) AS totals
      FROM (SELECT currency FROM i UNION SELECT currency FROM c UNION SELECT currency FROM paid UNION SELECT currency FROM before) k
      LEFT JOIN i USING (currency) LEFT JOIN c USING (currency) LEFT JOIN paid p USING (currency) LEFT JOIN before b USING (currency))
  SELECT (SELECT count(*)::int FROM inv) AS invoice_count, COALESCE((SELECT max(seq) FROM inv), $2::int) AS invoice_to,
         (SELECT count(*)::int FROM cn) AS credit_note_count, COALESCE((SELECT max(seq) FROM cn), $3::int) AS credit_note_to,
         COALESCE((SELECT jsonb_agg(totals ORDER BY currency) FROM figures), '[]') AS totals`;

interface Figures { invoice_count: number; invoice_to: number; credit_note_count: number; credit_note_to: number; totals: any[] }

async function figures(q: Queryable, companyId: string, period: Period, timeZone: string): Promise<Figures> {
  const last = (await q.query(
    'SELECT invoice_to, credit_note_to, totals FROM fiscal_closings WHERE company_id = $1 AND kind = $2 ORDER BY sequence DESC LIMIT 1',
    [companyId, period.kind],
  )).rows[0];
  return (await q.query(FIGURES, [
    companyId, last?.invoice_to ?? 0, last?.credit_note_to ?? 0, period.start, period.end, timeZone, JSON.stringify(last?.totals ?? []),
  ])).rows[0];
}

export async function companyTimeZone(q: Queryable, companyId: string): Promise<string> {
  const r = await q.query('SELECT legal_country FROM companies WHERE id = $1', [companyId]);
  return TIME_ZONES[r.rows[0]?.legal_country] || 'UTC';
}

/** Where the company stands. Local dates: a day ends at midnight where the company is, not in UTC. */
async function situation(q: Queryable, companyId: string) {
  const timeZone = await companyTimeZone(q, companyId);
  const r = (await q.query(
    `SELECT to_char(clock_timestamp() AT TIME ZONE $2, 'YYYY-MM-DD') AS today,
            (SELECT to_char(min(invoice_date), 'YYYY-MM-DD') FROM documents WHERE company_id = $1 AND invoice_number IS NOT NULL) AS first,
            (SELECT to_char(max(period_end), 'YYYY-MM-DD') FROM fiscal_closings WHERE company_id = $1 AND kind = 'DAY') AS day,
            (SELECT to_char(max(period_end), 'YYYY-MM-DD') FROM fiscal_closings WHERE company_id = $1 AND kind = 'MONTH') AS month,
            (SELECT to_char(max(period_end), 'YYYY-MM-DD') FROM fiscal_closings WHERE company_id = $1 AND kind = 'YEAR') AS year`,
    [companyId, timeZone],
  )).rows[0];
  return { timeZone, today: r.today as string, first: r.first as string | null, last: { DAY: r.day, MONTH: r.month, YEAR: r.year } as LastClosed };
}

/**
 * Closes the next period inside the caller's transaction. Issuing an invoice or a credit note locks its counter
 * before reading the clock: once both counters are held here, everything issued is visible, and whatever is
 * issued next is dated later. Same order of locks as the sales (counters, then log): they wait, they never fail.
 */
export async function closeNext(client: Queryable, companyId: string, options: { by?: string; final?: boolean } = {}): Promise<Period | null> {
  // Waits for a company that is closing, holding nothing yet.
  const company = (await client.query('SELECT closed_at FROM companies WHERE id = $1 FOR KEY SHARE', [companyId])).rows[0];
  if (!company || company.closed_at) return null;
  for (const table of ['company_invoice_counters', 'company_credit_note_counters']) {
    await client.query(`INSERT INTO ${table} (company_id, last_number) VALUES ($1, 0) ON CONFLICT DO NOTHING`, [companyId]);
    await client.query(`SELECT 1 FROM ${table} WHERE company_id = $1 FOR UPDATE`, [companyId]);
  }
  await client.query('SELECT 1 FROM fiscal_audit_heads WHERE company_id = $1 FOR UPDATE', [companyId]); // payments
  const s = await situation(client, companyId);
  const period = s.first && nextPeriod(s.last, s.first, s.today, options.final);
  if (!period) return null;
  const f = await figures(client, companyId, period, s.timeZone);
  // Number in the chain, hash and log entry: triggers of migration 006.
  await client.query(
    `INSERT INTO fiscal_closings (company_id, kind, period_start, period_end, time_zone, closed_at, closed_by, final,
                                  invoice_count, invoice_to, credit_note_count, credit_note_to, totals)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp(), $6, $7, $8, $9, $10, $11, $12)`,
    [companyId, period.kind, period.start, period.end, s.timeZone, options.by ?? null, Boolean(options.final),
      f.invoice_count, f.invoice_to, f.credit_note_count, f.credit_note_to, JSON.stringify(f.totals)],
  );
  return period;
}

/** Closes every finished period, oldest first, one short transaction each: a sale waits for one closing at most. */
export async function closeDue(companyId: string, options: { actor?: Actor; by?: string; until?: number } = {}): Promise<{ closed: number; complete: boolean }> {
  let closed = 0;
  while (Date.now() < (options.until ?? Infinity)) {
    const done = await withTransaction((client) => closeNext(client, companyId, { by: options.by }), options.actor);
    if (!done) return { closed, complete: true };
    closed += 1;
  }
  return { closed, complete: false };
}

/** Every open company, the ones left behind first. What does not fit in this run is caught up by the next one. */
export async function closeAllDue(budgetMs = 45_000) {
  const until = Date.now() + budgetMs;
  const { rows } = await db.query(
    `SELECT co.id FROM companies co LEFT JOIN fiscal_closings c ON c.company_id = co.id AND c.kind = 'DAY'
      WHERE co.closed_at IS NULL AND EXISTS (SELECT 1 FROM documents d WHERE d.company_id = co.id AND d.invoice_number IS NOT NULL)
      GROUP BY co.id ORDER BY max(c.period_end) NULLS FIRST, co.id`,
  );
  const result = { companies: rows.length, closings: 0, failed: 0, complete: true };
  for (const { id } of rows) {
    try {
      const r = await closeDue(id, { until });
      result.closings += r.closed;
      result.complete &&= r.complete;
    } catch (error) {
      // One company never stops the others.
      logger.error(error, `[CLÔTURE] Échec pour l'entreprise ${id}`);
      result.failed += 1;
    }
  }
  return result;
}

/** Figures since the last daily closing. Provisional: nothing is written. */
export async function currentFigures(companyId: string) {
  const q = db as unknown as Queryable;
  const s = await situation(q, companyId);
  if (!s.first) return null;
  const start = s.last.DAY ? nextDay(s.last.DAY) : s.first;
  if (start > s.today) return null;
  const { totals } = await figures(q, companyId, { kind: 'DAY', start, end: s.today }, s.timeZone);
  return { start, end: s.today, time_zone: s.timeZone, pending: nextPeriod(s.last, s.first, s.today) !== null, totals };
}

const CLOSING = `id, sequence::int, kind, to_char(period_start, 'YYYY-MM-DD') AS period_start, to_char(period_end, 'YYYY-MM-DD') AS period_end,
  time_zone, closed_at, closed_by, final, invoice_count, invoice_to, credit_note_count, credit_note_to, totals, previous_hash, hash`;

export async function listClosings(companyId: string, f: { kind: Kind | null; from: string | null; to: string | null; limit: number | null; offset: number }) {
  const where = `FROM fiscal_closings WHERE company_id = $1 AND ($2::text IS NULL OR kind = $2)
                   AND ($3::date IS NULL OR period_end >= $3::date) AND ($4::date IS NULL OR period_start <= $4::date)`;
  const params = [companyId, f.kind, f.from, f.to];
  // Exports read from the oldest to the newest, the screen shows the newest first.
  const [rows, count] = await Promise.all([
    db.query(`SELECT ${CLOSING} ${where} ORDER BY sequence ${f.limit === null ? 'ASC' : 'DESC'} LIMIT $5 OFFSET $6`, [...params, f.limit, f.offset]),
    db.query(`SELECT count(*)::int AS n ${where}`, params),
  ]);
  return { rows: rows.rows, count: count.rows[0].n as number };
}

export async function getClosing(companyId: string, id: string) {
  return (await db.query(
    `SELECT ${CLOSING}, (SELECT concat_ws(' ', u.first_name, u.last_name) FROM users u WHERE u.id::text = c.closed_by AND u.company_id = c.company_id) AS closed_by_name
       FROM fiscal_closings c WHERE company_id = $1 AND id = $2`, [companyId, id],
  )).rows[0] ?? null;
}
