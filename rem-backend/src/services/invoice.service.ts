import type { PoolClient } from 'pg';
import { db } from '../config/db';
import { HttpError } from '../config/transaction';
import { LEGAL_COLUMNS, LegalSettings, exemptionMention, missingLegalFields } from './companyLegal.service';
import { creditState } from './creditNote.service';
import { VatResult, computeVat, currencyDecimals, divRound, fromMinor, toMinor } from './vat.service';

type Queryable = Pick<PoolClient, 'query'>;

export type CompanyRow = LegalSettings & {
  id: string; name: string; country: string; currency: string; legal_logo_id: string | null;
};

/** Internal orders between a depot and the central stock are not sales: no VAT, no invoice. */
const isSale = (type: string) => !String(type).toUpperCase().includes('RESTOCK');
export const canBeInvoiced = (type: string) => isSale(type) && type !== 'QUOTE';

export async function loadCompany(q: Queryable, companyId: string): Promise<CompanyRow> {
  const r = await q.query(
    `SELECT id, name, country, currency, legal_logo_id, ${LEGAL_COLUMNS.join(', ')} FROM companies WHERE id = $1`,
    [companyId],
  );
  if (!r.rows[0]) throw new HttpError(404, 'Entreprise introuvable.');
  return r.rows[0];
}

export interface SaleLine {
  productId: string;
  name: string;
  quantity: number;
  unitPrice: number | string;
  currency: string | null;
  vatRate: string | null;
}

/** Quantities come from the browser: a negative one would add stock and lower the total. */
export function parseQuantity(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000) throw new HttpError(400, 'Quantité invalide.');
  return n;
}

/** Product of this company with its price, or 404. Another company's product does not exist here. */
export async function loadProductLine(q: Queryable, companyId: string, productId: unknown, quantity: unknown): Promise<SaleLine> {
  const r = await q.query(
    'SELECT id, name, selling_price, currency, vat_rate FROM public.products WHERE id = $1 AND company_id = $2',
    [productId, companyId],
  );
  const p = r.rows[0];
  if (!p) throw new HttpError(404, 'Produit introuvable dans votre catalogue.');
  return {
    productId: p.id, name: p.name, quantity: parseQuantity(quantity),
    unitPrice: p.selling_price, currency: p.currency, vatRate: p.vat_rate,
  };
}

export interface PricedSale {
  currency: string;
  /** NULL when the company has not chosen its VAT regime: the sale is recorded without tax data, as before. */
  vat: VatResult | null;
  total: string;
  lines: { base: string; rate: string | null; net: string | null; vat: string | null; gross: string | null }[];
}

export function priceSale(lines: SaleLine[], company: CompanyRow, type: string): PricedSale {
  const currencies = [...new Set(lines.map((l) => l.currency || company.currency || 'USD'))];
  if (currencies.length > 1 && isSale(type)) {
    throw new HttpError(400, `Une vente ne peut pas mélanger plusieurs devises (${currencies.join(', ')}).`, 'MIXED_CURRENCIES');
  }
  const currency = currencies.length === 1 ? currencies[0] : company.currency || 'USD';
  const configured = isSale(type) && company.vat_liable !== null && company.vat_liable !== undefined
    && (!company.vat_liable || company.vat_rate !== null);
  const result = computeVat(
    lines.map((l) => ({ quantity: l.quantity, unitPrice: l.unitPrice, rate: l.vatRate ?? company.vat_rate ?? 0 })),
    { currency, liable: configured && Boolean(company.vat_liable), pricesIncludeVat: company.prices_include_vat !== false },
  );
  return {
    currency,
    vat: configured ? result : null,
    total: result.gross,
    lines: result.lines.map((l) => (configured ? l : { base: l.base, rate: null, net: null, vat: null, gross: null })),
  };
}

/** Writes the lines and freezes the amounts of a document that was just inserted. */
export async function saveSale(client: Queryable, documentId: string, lines: SaleLine[], priced: PricedSale, company: CompanyRow) {
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i], p = priced.lines[i];
    await client.query(
      `INSERT INTO public.document_items
         (document_id, product_id, quantity, unit_price, total_price, product_name, vat_rate, net_amount, vat_amount, gross_amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [documentId, l.productId, l.quantity, l.unitPrice, p.base, l.name, p.rate, p.net, p.vat, p.gross],
    );
  }
  await client.query(
    `UPDATE public.documents
        SET total_amount = $2, currency = $3, net_amount = $4, vat_amount = $5, vat_breakdown = $6,
            vat_liable = $7, prices_include_vat = $8
      WHERE id = $1`,
    [
      documentId, priced.total, priced.currency, priced.vat?.net ?? null, priced.vat?.vat ?? null,
      priced.vat ? JSON.stringify(priced.vat.breakdown) : null,
      priced.vat ? company.vat_liable : null, priced.vat ? company.prices_include_vat : null,
    ],
  );
}

export const TIME_ZONES: Record<string, string> = { BE: 'Europe/Brussels', CD: 'Africa/Kinshasa' };

const DOCUMENT_CURRENCY = `COALESCE(d.currency, (
  SELECT CASE WHEN COUNT(DISTINCT p.currency) = 1 THEN MIN(p.currency) END
    FROM public.document_items di JOIN public.products p ON p.id = di.product_id AND p.company_id = d.company_id
   WHERE di.document_id = d.id), co.currency, 'USD')`;
export const documentCurrencySql = DOCUMENT_CURRENCY;

const ITEMS_SQL = `
  SELECT di.id, di.product_id, COALESCE(di.product_name, p.name) AS product_name, di.quantity, di.unit_price, di.total_price,
         di.vat_rate, di.net_amount, di.vat_amount, di.gross_amount, p.vat_rate AS product_vat_rate
    FROM public.document_items di
    LEFT JOIN public.products p ON p.id = di.product_id AND p.company_id = $2
   WHERE di.document_id = $1
   ORDER BY product_name, di.id`;

export interface IssueResult { issued: boolean; invoiceNumber?: string; missing: string[] }

/**
 * Turns a recorded sale into an invoice, inside the caller's transaction: freezes issuer, customer and
 * amounts, then takes the next number. Does nothing (and never blocks the sale) while the legal identity
 * is incomplete. The total is never changed: on an older sale without VAT data, the tax is extracted from it.
 */
export async function issueInvoice(
  client: Queryable, companyId: string, documentId: string, customer: Record<string, unknown> = {},
): Promise<IssueResult> {
  const found = await client.query(
    `SELECT id, type, status, client_id, total_amount, invoice_number, net_amount, vat_liable, vat_breakdown
       FROM public.documents WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [documentId, companyId],
  );
  const doc = found.rows[0];
  if (!doc) throw new HttpError(404, 'Document introuvable.');
  if (doc.invoice_number) return { issued: true, invoiceNumber: doc.invoice_number, missing: [] };
  if (!canBeInvoiced(doc.type)) throw new HttpError(409, 'Ce document ne donne pas lieu à une facture.');
  if (!['PAID', 'DRAFT', 'SENT'].includes(doc.status)) throw new HttpError(409, 'Un document annulé ne peut pas être facturé.');

  const company = await loadCompany(client, companyId);
  const missing = missingLegalFields(company);
  if (missing.length) return { issued: false, missing };

  const items = (await client.query(ITEMS_SQL, [documentId, companyId])).rows;
  if (!items.length) throw new HttpError(409, 'Ce document ne contient aucun article.');
  const currency = (await client.query(
    `SELECT ${DOCUMENT_CURRENCY} AS currency FROM public.documents d JOIN public.companies co ON co.id = d.company_id WHERE d.id = $1`,
    [documentId],
  )).rows[0].currency as string;

  let liable: boolean = doc.vat_liable;
  let breakdown = doc.vat_breakdown as { rate: string }[];
  if (doc.net_amount === null) {
    // Older sale: what the customer paid is the VAT-inclusive total, whatever the price setting is today.
    liable = Boolean(company.vat_liable);
    const vat = computeVat(
      items.map((i) => ({ quantity: 1, unitPrice: i.total_price, rate: i.product_vat_rate ?? company.vat_rate ?? 0 })),
      { currency, liable, pricesIncludeVat: true },
    );
    const d = currencyDecimals(currency);
    if (toMinor(vat.gross, d) !== toMinor(doc.total_amount, d)) {
      throw new HttpError(409, 'Le total du document ne correspond pas à ses lignes : facture non émise.', 'TOTAL_MISMATCH');
    }
    breakdown = vat.breakdown;
    for (let i = 0; i < items.length; i++) {
      const l = vat.lines[i];
      await client.query(
        `UPDATE public.document_items SET product_name = COALESCE(product_name, $2), vat_rate = $3, net_amount = $4, vat_amount = $5, gross_amount = $6 WHERE id = $1`,
        [items[i].id, items[i].product_name, l.rate, l.net, l.vat, l.gross],
      );
    }
    await client.query(
      `UPDATE public.documents SET currency = $2, net_amount = $3, vat_amount = $4, vat_breakdown = $5, vat_liable = $6, prices_include_vat = true WHERE id = $1`,
      [documentId, currency, vat.net, vat.vat, JSON.stringify(breakdown), liable],
    );
  }

  // No VAT on a line must be justified in writing.
  const mention = exemptionMention({ ...company, vat_liable: liable });
  const needsMention = !liable || breakdown.some((g) => Number(g.rate) === 0);
  if (needsMention && !mention) return { issued: false, missing: ['vat_exemption_mention'] };

  const stored = doc.client_id
    ? (await client.query('SELECT name, address, phone, email, tax_id FROM public.clients WHERE id = $1 AND company_id = $2', [doc.client_id, companyId])).rows[0]
    : null;
  const pick = (k: string) => (customer[k] as string) || stored?.[k] || null;
  const customerSnapshot = Object.fromEntries(['name', 'address', 'phone', 'email', 'tax_id'].map((k) => [k, pick(k)]));

  // Last step, so the counter row is locked as briefly as possible.
  const next = await client.query(
    `INSERT INTO company_invoice_counters (company_id, last_number) VALUES ($1, 1)
     ON CONFLICT (company_id) DO UPDATE SET last_number = company_invoice_counters.last_number + 1
     RETURNING last_number`,
    [companyId],
  );
  const invoiceNumber = `F-${String(next.rows[0].last_number).padStart(6, '0')}`;
  // clock_timestamp(): read after the lock, so dates follow the numbers.
  await client.query(
    `UPDATE public.documents
        SET invoice_number = $2, invoice_issued_at = clock_timestamp(), invoice_date = (clock_timestamp() AT TIME ZONE $3)::date,
            issuer_snapshot = $4, customer_snapshot = $5
      WHERE id = $1`,
    [
      documentId, invoiceNumber, TIME_ZONES[company.legal_country!] || 'UTC',
      JSON.stringify({ ...issuerOf(company), vat_mention: needsMention ? mention : '' }), JSON.stringify(customerSnapshot),
    ],
  );
  return { issued: true, invoiceNumber, missing: [] };
}

/** Same, when recording a sale or a payment: a sale that cannot be invoiced yet is still recorded. */
export async function issueIfPossible(...args: Parameters<typeof issueInvoice>): Promise<IssueResult> {
  try {
    return await issueInvoice(...args);
  } catch (error) {
    // These refusals are raised before anything is written, so the transaction is still usable.
    if (error instanceof HttpError) return { issued: false, missing: [] };
    throw error;
  }
}

export function issuerOf(c: CompanyRow) {
  return {
    country: c.legal_country, name: c.legal_name || c.name, address: c.legal_address, postal_code: c.legal_postal_code,
    city: c.legal_city, phone: c.legal_phone, email: c.legal_email, rccm: c.legal_rccm, nif: c.legal_nif, id_nat: c.legal_id_nat,
    bce: c.legal_bce, vat_number: c.legal_vat_number, register_court: c.legal_register_court, logo_id: c.legal_logo_id,
  };
}

/** Unit amount shown on a document, with two more decimals than the currency so that quantity × unit can be checked. */
export function perUnit(amount: string | null, quantity: number, decimals: number): string | null {
  if (amount === null || !quantity) return null;
  return fromMinor(divRound(toMinor(amount, decimals + 2), BigInt(quantity)), decimals + 2);
}

/** Everything the printed document needs. An issued invoice only reads what was frozen. */
export async function getInvoice(user: { id: string; role: string; companyId: string }, documentId: string) {
  const r = await db.query(
    `SELECT d.id, d.type, d.status, d.number, d.created_at, d.total_amount, d.net_amount, d.vat_amount, d.vat_breakdown,
            d.vat_liable, d.invoice_number, to_char(d.invoice_date, 'YYYY-MM-DD') AS invoice_date, d.issuer_snapshot,
            d.customer_snapshot, d.fiscal_device_data, ${DOCUMENT_CURRENCY} AS currency,
            c.name AS client_name, c.address AS client_address, c.phone AS client_phone, c.email AS client_email, c.tax_id AS client_tax_id,
            r.name AS reseller_name, r.deposit_name AS depot_name
       FROM public.documents d
       JOIN public.companies co ON co.id = d.company_id
       LEFT JOIN public.clients c ON c.id = d.client_id AND c.company_id = d.company_id
       LEFT JOIN public.resellers r ON r.id = d.reseller_id AND r.company_id = d.company_id
      WHERE d.id = $1 AND d.company_id = $2 AND ($3::text IS NULL OR d.reseller_id::text = $3)`,
    [documentId, user.companyId, user.role === 'STAFF' ? user.id : null],
  );
  const d = r.rows[0];
  if (!d) throw new HttpError(404, 'Document introuvable.');
  const company = await loadCompany(db as unknown as Queryable, user.companyId);
  const items = (await db.query(ITEMS_SQL, [documentId, user.companyId])).rows;

  const issued = Boolean(d.invoice_number);
  const invoiceable = canBeInvoiced(d.type) && d.status !== 'CANCELLED';
  const issuer = issued ? d.issuer_snapshot : issuerOf(company);
  const missing = issued || !invoiceable ? [] : missingLegalFields(company);
  const logo = issuer.logo_id
    ? (await db.query('SELECT data_url FROM company_logos WHERE id = $1 AND company_id = $2', [issuer.logo_id, user.companyId])).rows[0]?.data_url
    : null;
  const decimals = currencyDecimals(d.currency);
  const hasVat = d.net_amount !== null;
  const { logo_id: _logoId, vat_mention: mention, ...identity } = issuer;

  return {
    id: d.id, type: d.type, status: d.status, reference: d.number, created_at: d.created_at,
    invoice_number: d.invoice_number, invoice_date: d.invoice_date, issued,
    can_issue: !issued && invoiceable && !missing.length && user.role === 'ADMIN',
    missing, currency: d.currency, decimals,
    issuer: { ...identity, logo: logo || null },
    customer: issued
      ? { ...d.customer_snapshot, depot: null }
      : {
          name: d.client_name || d.reseller_name || null, address: d.client_address, phone: d.client_phone,
          email: d.client_email, tax_id: d.client_tax_id, depot: d.client_name ? null : d.depot_name,
        },
    vat_liable: hasVat ? d.vat_liable : null,
    vat_mention: mention || '',
    totals: { net: hasVat ? d.net_amount : null, vat: hasVat ? d.vat_amount : null, gross: d.total_amount, breakdown: d.vat_breakdown || [] },
    lines: items.map((i) => ({
      id: i.id, description: i.product_name, quantity: i.quantity, unit_price: i.unit_price, total: i.total_price,
      vat_rate: i.vat_rate, net: i.net_amount, vat: i.vat_amount, gross: i.gross_amount,
      unit_net: perUnit(i.net_amount, i.quantity, decimals),
    })),
    // Screens only: the printed invoice never changes.
    credit: issued ? await creditState(user, d) : null,
    // Reserved for a DGI-approved device. Always empty today: this is not a "facture normalisée".
    fiscal_device: d.fiscal_device_data || null,
  };
}
