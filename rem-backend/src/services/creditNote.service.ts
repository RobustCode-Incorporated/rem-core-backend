import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { db } from '../config/db';
import { HttpError } from '../config/transaction';
import { missingLegalFields } from './companyLegal.service';
import { TIME_ZONES, issuerOf, loadCompany, perUnit } from './invoice.service';
import { VatGroup, currencyDecimals, divRound, fromMinor, toMinor } from './vat.service';

type Queryable = Pick<PoolClient, 'query'>;
type User = { id: string; role: string; companyId: string };

/**
 * How credit notes enter every total: an issued invoice keeps its status and its amount, and its credit
 * notes are deducted once, here. Requires `documents d`. An invoice cancelled before credit notes existed
 * is already out of the revenue through its status, so a later credit note does not deduct it again.
 */
export const CREDITS_JOIN = `
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(n.gross_amount), 0) AS credited,
           COALESCE(json_agg(json_build_object('id', n.id, 'number', n.number, 'issued_at', n.issued_at, 'gross', n.gross_amount::text)
                             ORDER BY n.sequence), '[]'::json) AS notes
      FROM public.credit_notes n WHERE n.document_id = d.id
  ) cr ON true`;
export const NET_AMOUNT = `(CASE WHEN d.status = 'CANCELLED' THEN d.total_amount ELSE d.total_amount - cr.credited END)`;

export interface CreditNoteInput {
  /** full: everything not credited yet. quantity: units per line. discount: VAT-inclusive reduction per line. */
  mode: 'full' | 'quantity' | 'discount';
  lines: { id: string; quantity?: number; amount?: string }[];
  restock: boolean;
  reason: string;
}

const invalid = (message: string, code: string) => new HttpError(400, message, code);

/** Validates the request body. The reason may be missing only for a preview. */
export function parseCreditNote(body: any, preview = false): CreditNoteInput {
  const reason = typeof body?.reason === 'string' ? body.reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
  if (!preview && !reason) throw invalid("Le motif de l'avoir est obligatoire.", 'REASON_REQUIRED');
  if (reason.length > 500) throw invalid("Le motif de l'avoir est trop long.", 'REASON_TOO_LONG');
  const mode = body?.mode;
  if (!['full', 'quantity', 'discount'].includes(mode)) throw invalid("Type d'avoir inconnu.", 'INVALID_REQUEST');
  if (typeof body.restock !== 'boolean') throw invalid('Indiquez si les articles retournent en stock.', 'INVALID_REQUEST');
  if (mode === 'discount' && body.restock) throw invalid('Une réduction de prix ne fait rien revenir en stock.', 'RESTOCK_NOT_ALLOWED');

  const lines: CreditNoteInput['lines'] = [];
  if (mode !== 'full') {
    if (!Array.isArray(body.lines) || !body.lines.length) throw invalid('Choisissez au moins une ligne.', 'NO_LINES');
    for (const l of body.lines) {
      if (typeof l?.id !== 'string' || lines.some((x) => x.id === l.id)) throw invalid('Ligne invalide.', 'INVALID_REQUEST');
      if (mode === 'quantity') {
        if (!Number.isInteger(l.quantity) || l.quantity < 1) throw invalid('Quantité invalide.', 'INVALID_QUANTITY');
        lines.push({ id: l.id, quantity: l.quantity });
      } else {
        const amount = String(l.amount ?? '').trim().replace(',', '.');
        if (!/^\d{1,13}(\.\d{1,2})?$/.test(amount)) throw invalid('Montant invalide.', 'INVALID_AMOUNT');
        lines.push({ id: l.id, amount });
      }
    }
    lines.sort((a, b) => (a.id < b.id ? -1 : 1));
  }
  return { mode, lines, restock: body.restock, reason };
}

const max = (a: bigint, b: bigint) => (a > b ? a : b);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * Part num/den of what is left on a line. The last part takes exactly the remainder, so successive credit
 * notes always add up to the original line, to the cent, for the net, the VAT and the total.
 * The amount in which the price was set (VAT included or not) is the one that is split; the other follows.
 */
export function splitLine(left: { net: bigint; vat: bigint }, num: bigint, den: bigint, pricesIncludeVat: boolean) {
  if (num === den) return { ...left };
  if (!pricesIncludeVat) return { net: divRound(left.net * num, den), vat: divRound(left.vat * num, den) };
  const gross = divRound((left.net + left.vat) * num, den);
  // Never more VAT, nor more net, than what is left.
  const vat = min(max(divRound(left.vat * num, den), max(0n, gross - left.net)), min(gross, left.vat));
  return { net: gross - vat, vat };
}

/** Lines of an issued invoice with what previous credit notes have left on each of them. */
export async function loadRemaining(q: Queryable, documentId: string, decimals: number) {
  const { rows } = await q.query(
    `SELECT di.id, di.product_id, di.product_name, di.vat_rate, di.quantity, di.net_amount, di.vat_amount,
            COALESCE(SUM(ci.quantity), 0)::int AS c_quantity, COALESCE(SUM(ci.net_amount), 0) AS c_net, COALESCE(SUM(ci.vat_amount), 0) AS c_vat
       FROM public.document_items di
       LEFT JOIN public.credit_note_items ci ON ci.document_item_id = di.id
      WHERE di.document_id = $1
      GROUP BY di.id
      ORDER BY di.product_name, di.id`,
    [documentId],
  );
  return rows.map((r) => {
    if (r.net_amount === null || r.vat_amount === null) throw new HttpError(409, 'Cette facture ne contient pas le détail de ses montants.', 'NO_AMOUNTS');
    return {
      id: r.id as string, productId: r.product_id as string | null, name: r.product_name as string | null, rate: r.vat_rate as string | null,
      quantity: r.quantity - r.c_quantity,
      net: toMinor(r.net_amount, decimals) - toMinor(r.c_net, decimals),
      vat: toMinor(r.vat_amount, decimals) - toMinor(r.c_vat, decimals),
    };
  });
}

/**
 * Issues a credit note inside the caller's transaction. The invoice row is locked first: two requests on the
 * same invoice run one after the other, and the second one sees what the first one credited.
 * preview: computes the same amounts and writes nothing.
 */
export async function createCreditNote(
  client: Queryable, user: Pick<User, 'id' | 'companyId'>, documentId: string, input: CreditNoteInput,
  options: { idempotencyKey?: string; preview?: boolean } = {},
) {
  const doc = (await client.query(
    `SELECT id, status, reseller_id, invoice_number, to_char(invoice_date, 'YYYY-MM-DD') AS invoice_date, currency,
            prices_include_vat, vat_liable, issuer_snapshot, customer_snapshot
       FROM public.documents WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [documentId, user.companyId],
  )).rows[0];
  if (!doc) throw new HttpError(404, 'Document introuvable.', 'NOT_FOUND');
  if (!doc.invoice_number) throw new HttpError(409, "Seule une facture émise peut faire l'objet d'un avoir.", 'NOT_ISSUED');

  const key = options.idempotencyKey ?? null;
  const hash = createHash('sha256').update(JSON.stringify({ documentId: doc.id, ...input })).digest('hex');
  if (key) {
    const same = (await client.query(
      'SELECT id, number, gross_amount, request_hash FROM public.credit_notes WHERE company_id = $1 AND idempotency_key = $2', [user.companyId, key],
    )).rows[0];
    if (same && same.request_hash !== hash) throw new HttpError(409, 'Cette demande a déjà servi pour un autre avoir.', 'IDEMPOTENCY_MISMATCH');
    if (same) return { id: same.id as string, number: same.number as string, gross: same.gross_amount as string, replayed: true };
  }

  // Goods only come back if they left: the stock is taken when a sale is paid. An invoice cancelled before
  // credit notes existed was already put back in stock, and can only be regularised as a whole.
  if (input.restock && doc.status !== 'PAID') {
    throw new HttpError(409, 'Les articles de cette facture ne sont pas sortis du stock.', 'RESTOCK_NOT_ALLOWED');
  }
  if (doc.status === 'CANCELLED' && input.mode !== 'full') {
    throw new HttpError(409, "Une facture annulée ne peut recevoir qu'un avoir total.", 'FULL_ONLY');
  }

  const decimals = currencyDecimals(doc.currency);
  const show = (n: bigint) => fromMinor(n, decimals);
  const remaining = await loadRemaining(client, doc.id, decimals);
  if (!remaining.some((l) => l.quantity > 0)) throw new HttpError(409, 'Cette facture est déjà entièrement créditée.', 'ALREADY_CREDITED');
  if (input.lines.some((l) => !remaining.some((r) => r.id === l.id))) throw new HttpError(404, 'Ligne introuvable sur cette facture.', 'LINE_NOT_FOUND');

  const lines: { source: (typeof remaining)[number]; quantity: number; net: bigint; vat: bigint }[] = [];
  for (const left of remaining) {
    const asked = input.lines.find((l) => l.id === left.id);
    const quantity = input.mode === 'full' ? left.quantity : asked?.quantity ?? 0;
    if (asked?.amount !== undefined) {
      const amount = toMinor(asked.amount, decimals);
      const gross = left.net + left.vat;
      if (amount <= 0n) throw invalid('Montant invalide.', 'INVALID_AMOUNT');
      // Reducing a line to zero is a credit by quantity: it would leave units worth nothing.
      if (amount >= gross) throw new HttpError(409, 'La réduction dépasse ce qui reste sur la ligne.', 'EXCEEDS_REMAINING');
      lines.push({ source: left, quantity: 0, ...splitLine(left, amount, gross, true) });
    } else if (quantity > 0) {
      if (quantity > left.quantity) throw new HttpError(409, 'La quantité dépasse ce qui reste sur la facture.', 'EXCEEDS_REMAINING');
      lines.push({ source: left, quantity, ...splitLine(left, BigInt(quantity), BigInt(left.quantity), doc.prices_include_vat) });
    }
  }

  const sum = (of: typeof lines) => of.reduce((t, l) => ({ net: t.net + l.net, vat: t.vat + l.vat }), { net: 0n, vat: 0n });
  const total = sum(lines);
  const breakdown: VatGroup[] = !doc.vat_liable ? [] : [...new Set(lines.map((l) => l.source.rate as string))]
    .sort((a, b) => Number(b) - Number(a))
    .map((rate) => {
      const g = sum(lines.filter((l) => l.source.rate === rate));
      return { rate, net: show(g.net), vat: show(g.vat), gross: show(g.net + g.vat) };
    });
  const amounts = { net: show(total.net), vat: show(total.vat), gross: show(total.net + total.vat) };
  if (options.preview) return { ...amounts, currency: doc.currency as string, breakdown };

  // Each unit is credited once, so it comes back in stock once at most. Same place as a cancelled sale.
  if (input.restock) {
    const back = new Map<string, number>();
    for (const l of lines) if (l.source.productId) back.set(l.source.productId, (back.get(l.source.productId) || 0) + l.quantity);
    // Always in the same order of products, as the sales: no deadlock between them.
    for (const [productId, quantity] of [...back].sort(([a], [b]) => a.localeCompare(b))) {
      if (doc.reseller_id) {
        await client.query(
          `INSERT INTO public.reseller_stocks (reseller_id, product_id, quantity) VALUES ($1, $2, $3)
           ON CONFLICT (reseller_id, product_id) DO UPDATE SET quantity = public.reseller_stocks.quantity + EXCLUDED.quantity, updated_at = NOW()`,
          [doc.reseller_id, productId, quantity],
        );
      } else {
        await client.query('UPDATE public.products SET stock_quantity = stock_quantity + $1 WHERE id = $2 AND company_id = $3', [quantity, productId, user.companyId]);
      }
    }
  }

  // The issuer as it is today; the customer and the reason for not charging VAT as on the invoice.
  const company = await loadCompany(client, user.companyId);
  const current = !missingLegalFields(company).length && company.legal_country === doc.issuer_snapshot.country;
  const issuer = { ...(current ? issuerOf(company) : doc.issuer_snapshot), vat_mention: doc.issuer_snapshot.vat_mention };

  // Last lock, so the counter row is held as briefly as possible.
  const sequence = (await client.query(
    `INSERT INTO public.company_credit_note_counters AS c (company_id, last_number) VALUES ($1, 1)
     ON CONFLICT (company_id) DO UPDATE SET last_number = c.last_number + 1 RETURNING last_number`,
    [user.companyId],
  )).rows[0].last_number as number;
  const number = `A-${String(sequence).padStart(6, '0')}`;
  // clock_timestamp(): read after the lock, so dates follow the numbers.
  const id = (await client.query(
    `INSERT INTO public.credit_notes
       (company_id, document_id, sequence, number, credit_date, issued_at, invoice_number, invoice_date, reason, restocked, currency,
        prices_include_vat, vat_liable, net_amount, vat_amount, gross_amount, vat_breakdown, issuer_snapshot, customer_snapshot,
        created_by, idempotency_key, request_hash)
     VALUES ($1, $2, $3, $4, (clock_timestamp() AT TIME ZONE $5)::date, clock_timestamp(), $6, $7, $8, $9, $10,
             $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21) RETURNING id`,
    [
      user.companyId, doc.id, sequence, number, TIME_ZONES[issuer.country] || 'UTC', doc.invoice_number, doc.invoice_date, input.reason,
      input.restock, doc.currency, doc.prices_include_vat, doc.vat_liable, amounts.net, amounts.vat, amounts.gross,
      JSON.stringify(breakdown), JSON.stringify(issuer), JSON.stringify(doc.customer_snapshot), user.id, key, key ? hash : null,
    ],
  )).rows[0].id as string;
  for (const [position, l] of lines.entries()) {
    await client.query(
      `INSERT INTO public.credit_note_items (credit_note_id, document_item_id, position, product_name, quantity, vat_rate, net_amount, vat_amount, gross_amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, l.source.id, position, l.source.name, l.quantity, l.source.rate, show(l.net), show(l.vat), show(l.net + l.vat)],
    );
  }
  return { id, number, gross: amounts.gross, replayed: false };
}

/** What the screens need to know about the credit notes of an issued invoice. */
export async function creditState(user: User, doc: { id: string; status: string; currency: string }) {
  const decimals = currencyDecimals(doc.currency);
  const remaining = await loadRemaining(db as unknown as Queryable, doc.id, decimals);
  const { rows } = await db.query(
    `SELECT id, number, to_char(credit_date, 'YYYY-MM-DD') AS date, gross_amount AS gross, reason
       FROM public.credit_notes WHERE document_id = $1 AND company_id = $2 ORDER BY sequence`,
    [doc.id, user.companyId],
  );
  return {
    notes: rows,
    can_credit: user.role === 'ADMIN' && remaining.some((l) => l.quantity > 0),
    can_restock: doc.status === 'PAID',
    full_only: doc.status === 'CANCELLED',
    remaining: fromMinor(remaining.reduce((t, l) => t + l.net + l.vat, 0n), decimals),
    lines: remaining.map((l) => ({ id: l.id, description: l.name, quantity: l.quantity, gross: fromMinor(l.net + l.vat, decimals) })),
  };
}

/** Printed credit note, in the same shape as getInvoice. Only reads what was frozen. */
export async function getCreditNote(user: User, id: string) {
  const n = (await db.query(
    `SELECT n.*, to_char(n.credit_date, 'YYYY-MM-DD') AS credit_day, to_char(n.invoice_date, 'YYYY-MM-DD') AS invoice_day
       FROM public.credit_notes n JOIN public.documents d ON d.id = n.document_id
      WHERE n.id = $1 AND n.company_id = $2 AND ($3::text IS NULL OR d.reseller_id::text = $3)`,
    [id, user.companyId, user.role === 'STAFF' ? user.id : null],
  )).rows[0];
  if (!n) throw new HttpError(404, 'Avoir introuvable.', 'NOT_FOUND');
  const items = (await db.query('SELECT * FROM public.credit_note_items WHERE credit_note_id = $1 ORDER BY position', [id])).rows;
  const { logo_id: logoId, vat_mention: mention, ...identity } = n.issuer_snapshot;
  const logo = logoId
    ? (await db.query('SELECT data_url FROM company_logos WHERE id = $1 AND company_id = $2', [logoId, user.companyId])).rows[0]?.data_url
    : null;
  const decimals = currencyDecimals(n.currency);

  return {
    id: n.id, type: 'CREDIT_NOTE', status: 'ISSUED', issued: true, can_issue: false, missing: [],
    invoice_number: n.number, invoice_date: n.credit_day, created_at: n.issued_at, reference: n.number,
    credit_note: { document_id: n.document_id, invoice_number: n.invoice_number, invoice_date: n.invoice_day, reason: n.reason, restocked: n.restocked },
    currency: n.currency, decimals,
    issuer: { ...identity, logo: logo || null },
    customer: { ...n.customer_snapshot, depot: null },
    vat_liable: n.vat_liable, vat_mention: mention || '',
    totals: { net: n.net_amount, vat: n.vat_amount, gross: n.gross_amount, breakdown: n.vat_breakdown },
    lines: items.map((i) => ({
      id: i.id, description: i.product_name, quantity: i.quantity, total: i.gross_amount, vat_rate: i.vat_rate,
      net: i.net_amount, vat: i.vat_amount, gross: i.gross_amount,
      unit_price: perUnit(i.gross_amount, i.quantity, decimals), unit_net: perUnit(i.net_amount, i.quantity, decimals),
    })),
    fiscal_device: n.fiscal_device_data || null,
  };
}

/** The register, in the order of the numbers. Without limit, every credit note of the period (export). */
export async function listCreditNotes(
  user: User, filters: { from: string | null; to: string | null; search: string | null; limit: number | null; offset: number },
) {
  const params: any[] = [
    user.companyId, user.role === 'STAFF' ? user.id : null, filters.from, filters.to,
    filters.search ? `%${filters.search.replace(/[\\%_]/g, '\\$&')}%` : null,
  ];
  const from = `FROM public.credit_notes n JOIN public.documents d ON d.id = n.document_id
      WHERE n.company_id = $1 AND ($2::text IS NULL OR d.reseller_id::text = $2)
        AND ($3::date IS NULL OR n.credit_date >= $3::date) AND ($4::date IS NULL OR n.credit_date <= $4::date)
        AND ($5::text IS NULL OR n.number ILIKE $5 OR n.invoice_number ILIKE $5 OR n.customer_snapshot->>'name' ILIKE $5)`;
  const [rows, totals] = await Promise.all([
    db.query(
      `SELECT n.id, n.document_id, n.number, to_char(n.credit_date, 'YYYY-MM-DD') AS date, n.invoice_number,
              to_char(n.invoice_date, 'YYYY-MM-DD') AS invoice_date, n.customer_snapshot->>'name' AS customer,
              n.customer_snapshot->>'tax_id' AS customer_tax_id, n.reason, n.restocked, n.currency,
              n.net_amount AS net, n.vat_amount AS vat, n.gross_amount AS gross, n.vat_breakdown AS breakdown
         ${from} ORDER BY n.sequence LIMIT $6 OFFSET $7`,
      [...params, filters.limit, filters.offset],
    ),
    db.query(
      `SELECT n.currency, COUNT(*)::int AS count, SUM(n.net_amount) AS net, SUM(n.vat_amount) AS vat, SUM(n.gross_amount) AS gross
         ${from} GROUP BY n.currency ORDER BY n.currency`,
      params,
    ),
  ]);
  return { rows: rows.rows, totals: totals.rows, count: totals.rows.reduce((t, r) => t + r.count, 0) as number };
}
