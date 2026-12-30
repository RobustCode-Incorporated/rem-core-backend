// Invoices of REM's publisher to its own customers, for REM Finance credits bought by card.
//
// Nothing here touches the customers' own invoices (documents, credit_notes): the seller is
// the publisher, with its own tables and its own gapless numbers.
//
// The law is not decided here. Who the publisher is, and which VAT regime applies to which
// customer, come only from FINANCE_INVOICE_SELLER (see docs/FINANCE-CREDITS.md). Without a
// complete and valid configuration nothing is sold.

import { db } from '../config/db';
import { createLogger } from '../config/logger';
import {
  LEGAL_COLUMNS,
  LegalSettings,
  formatBce,
  missingLegalFields,
  normalizeBelgianNumber,
  parseRate,
} from './companyLegal.service';
import { splitLine } from './creditNote.service';
import type { Queryable } from './financeCredits.service';
import { TIME_ZONES, perUnit } from './invoice.service';
import { computeVat, fromMinor, toMinor } from './vat.service';

const logger = createLogger();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SELLER_VARIABLE = 'FINANCE_INVOICE_SELLER';

const euros = (cents: number | bigint) => fromMinor(BigInt(cents), 2);

// ---------------------------------------------------------------------------
// Configuration

export type Regime = 'vat' | 'reverse_charge' | 'none';

export interface TaxRule {
  // Conditions; null = any customer.
  customerCountry: string | null;
  customerHasVatNumber: boolean | null;
  regime: Regime;
  rate: string | null; // regime "vat" only
  // Without VAT: the VAT rate to take out of the listed price first, or null when the
  // customer pays the listed price as it is. Always an explicit choice in the configuration.
  removeRate: string | null;
  mention: string;
}

export interface Seller {
  name: string;
  address: string;
  postal_code: string | null;
  city: string;
  country: string;
  rccm: string | null;
  nif: string | null;
  id_nat: string | null;
  bce: string | null;
  vat_number: string | null;
  email: string | null;
  phone: string | null;
  time_zone: string;
}

const SELLER_KEYS = [
  'name', 'address', 'postalCode', 'city', 'country', 'rccm', 'nif', 'idNat', 'enterpriseNumber', 'vatNumber', 'email', 'phone',
  'timeZone', 'taxRules',
];
const RULE_KEYS = ['customerCountry', 'customerHasVatNumber', 'regime', 'rate', 'customerPays', 'listedPriceVatRate', 'mention'];

function object(value: any, name: string, keys: string[]): any {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} : objet attendu`);
  const unknown = Object.keys(value).find((k) => !keys.includes(k));
  if (unknown) throw new Error(`${name} : champ inconnu « ${unknown} »`);
  return value;
}

function text(source: any, key: string, required = false): string | null {
  const value = source[key];
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`${key} manquant`);
    return null;
  }
  // "<" and ">": a placeholder of the documentation left as it was.
  if (typeof value !== 'string' || !value.trim() || value.length > 250 || /[<>\u0000-\u001f\u007f]/.test(value)) throw new Error(`${key} invalide`);
  return value.trim();
}

function percentage(value: unknown, name: string): string {
  const rate = typeof value === 'number' ? parseRate(value) : null;
  if (rate === null || Number(rate) === 0) throw new Error(`${name} : taux invalide`);
  return rate;
}

function parseRule(raw: any, index: number, seller: Seller): TaxRule {
  const name = `taxRules[${index}]`;
  const r = object(raw, name, RULE_KEYS);
  const customerCountry = r.customerCountry ?? null;
  if (![null, 'BE', 'CD', 'ZZ'].includes(customerCountry)) throw new Error(`${name} : customerCountry vaut BE, CD ou ZZ`);
  const customerHasVatNumber = r.customerHasVatNumber ?? null;
  if (![null, true, false].includes(customerHasVatNumber)) throw new Error(`${name} : customerHasVatNumber vaut true ou false`);
  const rule = { customerCountry, customerHasVatNumber, regime: r.regime, rate: null, removeRate: null, mention: '' };

  if (r.regime === 'vat') {
    if (!seller.vat_number) throw new Error(`${name} : pas de TVA sans vatNumber du vendeur`);
    if (r.customerPays !== undefined || r.listedPriceVatRate !== undefined) throw new Error(`${name} : avec TVA, le client paie toujours le prix de la grille`);
    return { ...rule, rate: percentage(r.rate, `${name}.rate`), mention: text(r, 'mention') || '' } as TaxRule;
  }
  if (r.regime !== 'reverse_charge' && r.regime !== 'none') throw new Error(`${name} : regime vaut vat, reverse_charge ou none`);
  if (r.regime === 'reverse_charge' && customerHasVatNumber !== true) throw new Error(`${name} : l'autoliquidation exige customerHasVatNumber: true`);
  if (r.rate !== undefined) throw new Error(`${name} : pas de rate sans TVA`);
  // The price list includes VAT: what is due when no VAT applies has to be written down.
  if (r.customerPays === 'listed_price') {
    if (r.listedPriceVatRate !== undefined) throw new Error(`${name} : listedPriceVatRate ne sert qu'avec listed_price_without_vat`);
  } else if (r.customerPays === 'listed_price_without_vat') {
    rule.removeRate = percentage(r.listedPriceVatRate, `${name}.listedPriceVatRate`) as any;
  } else throw new Error(`${name} : customerPays vaut listed_price ou listed_price_without_vat`);
  return { ...rule, mention: text(r, 'mention', true)! } as TaxRule;
}

export function parseSeller(raw: string): { seller: Seller; rules: TaxRule[] } {
  const s = object(JSON.parse(raw), 'vendeur', SELLER_KEYS);
  const country = text(s, 'country', true)!;
  if (!/^[A-Z]{2}$/.test(country)) throw new Error('country : code à deux lettres attendu');
  const timeZone = text(s, 'timeZone') || TIME_ZONES[country] || 'UTC';
  new Intl.DateTimeFormat('fr', { timeZone }); // throws on an unknown zone

  let bce = text(s, 'enterpriseNumber');
  if (bce && country === 'BE') {
    const digits = normalizeBelgianNumber(bce);
    if (!digits) throw new Error('enterpriseNumber invalide');
    bce = formatBce(digits);
  }
  let vatNumber = text(s, 'vatNumber')?.toUpperCase().replace(/[\s.]/g, '') || null;
  if (vatNumber) {
    const belgian = vatNumber.startsWith('BE') || country === 'BE';
    const digits = belgian ? normalizeBelgianNumber(vatNumber) : null;
    if (belgian ? !digits : !/^(?=.*\d)[A-Z0-9/-]{4,30}$/.test(vatNumber)) throw new Error('vatNumber invalide');
    if (digits) vatNumber = `BE${digits}`;
  }
  const seller: Seller = {
    name: text(s, 'name', true)!, address: text(s, 'address', true)!, postal_code: text(s, 'postalCode'), city: text(s, 'city', true)!, country,
    rccm: text(s, 'rccm'), nif: text(s, 'nif'), id_nat: text(s, 'idNat'), bce, vat_number: vatNumber,
    email: text(s, 'email'), phone: text(s, 'phone'), time_zone: timeZone,
  };
  if (!seller.rccm && !seller.nif && !seller.bce && !seller.vat_number) {
    throw new Error("aucun numéro d'identification du vendeur (rccm, nif, enterpriseNumber ou vatNumber)");
  }
  if (!Array.isArray(s.taxRules) || !s.taxRules.length) throw new Error('taxRules manquant');
  return { seller, rules: s.taxRules.map((r: any, i: number) => parseRule(r, i, seller)) };
}

export function sellerConfig(raw = process.env[SELLER_VARIABLE]): { seller: Seller; rules: TaxRule[] } | null {
  if (!raw?.trim()) return null;
  try {
    return parseSeller(raw);
  } catch (error: any) {
    logger.error(`[JETONS CARTE] ${SELLER_VARIABLE} invalide, achat par carte fermé : ${error.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Customer and amounts

export type CustomerRow = LegalSettings & { country: string | null; currency: string | null };

export async function loadCustomer(companyId: string): Promise<CustomerRow | null> {
  const r = await db.query(`SELECT country, currency, ${LEGAL_COLUMNS.join(', ')} FROM companies WHERE id = $1`, [companyId]);
  return r.rows[0] || null;
}

// A customer does not need what is only required to issue its own invoices.
export const missingCustomerFields = (c: CustomerRow): string[] =>
  missingLegalFields(c).filter((f) => f !== 'vat_rate' && f !== 'vat_exemption_mention');

const customerSnapshot = (c: CustomerRow) => ({
  name: c.legal_name, address: c.legal_address, postal_code: c.legal_postal_code, city: c.legal_city,
  country: c.legal_country, country_name: c.legal_country === 'ZZ' ? c.country : null,
  bce: c.legal_bce, vat_number: c.legal_vat_number, nif: c.legal_nif, rccm: c.legal_rccm, id_nat: c.legal_id_nat,
  email: c.legal_email, phone: c.legal_phone,
});

/** First rule that fits this customer, or null: then nothing is sold to it. */
export const ruleFor = (rules: TaxRule[], c: CustomerRow): TaxRule | null =>
  rules.find(
    (r) =>
      (r.customerCountry === null || r.customerCountry === c.legal_country) &&
      (r.customerHasVatNumber === null || r.customerHasVatNumber === Boolean(c.legal_vat_number)),
  ) || null;

/** What the customer pays for a listed (VAT included) price, in cents. */
export function amountsFor(rule: TaxRule, listedCents: number): { net: number; vat: number; gross: number } {
  const extract = (rate: string) => {
    const v = computeVat([{ quantity: 1, unitPrice: euros(listedCents), rate }], { currency: 'EUR', liable: true, pricesIncludeVat: true });
    return { net: Number(toMinor(v.net, 2)), vat: Number(toMinor(v.vat, 2)), gross: listedCents };
  };
  if (rule.rate) return extract(rule.rate);
  const net = rule.removeRate ? extract(rule.removeRate).net : listedCents;
  return { net, vat: 0, gross: net };
}

/** Everything the invoice will say, frozen on the order before the customer pays. */
export interface Sale {
  description: string;
  seller: Seller;
  customer: ReturnType<typeof customerSnapshot>;
  regime: Regime;
  vat_rate: string | null;
  mention: string;
  net: number;
  vat: number;
  gross: number;
}

export const buildSale = (seller: Seller, rule: TaxRule, customer: CustomerRow, listedCents: number, credits: number): Sale => ({
  description: `REM Finance : pack de ${credits} jetons`,
  seller,
  customer: customerSnapshot(customer),
  regime: rule.regime,
  vat_rate: rule.rate,
  mention: rule.mention,
  ...amountsFor(rule, listedCents),
});

// ---------------------------------------------------------------------------
// Issuing, always inside the transaction that settles or refunds the order (order locked)

const PREFIX = { invoice: 'RF', credit_note: 'RFA' };

// One counter per kind of document. The row stays locked until the end of the transaction:
// two payments take their numbers one after the other, and a rollback gives the number back.
// Taken last, to hold that lock as briefly as possible.
async function nextNumber(q: Queryable, kind: keyof typeof PREFIX): Promise<{ sequence: number; number: string }> {
  const r = await q.query(
    `INSERT INTO finance_invoice_counters AS c (kind, last_number) VALUES ($1, 1)
     ON CONFLICT (kind) DO UPDATE SET last_number = c.last_number + 1 RETURNING last_number`,
    [kind],
  );
  const sequence = Number(r.rows[0].last_number);
  return { sequence, number: `${PREFIX[kind]}-${String(sequence).padStart(6, '0')}` };
}

async function insert(
  q: Queryable,
  kind: keyof typeof PREFIX,
  d: Omit<Sale, 'net' | 'vat' | 'gross'> & {
    orderId: string; companyId: string | null; invoiceId: string | null; reason: string | null; currency: string;
    net: number | bigint; vat: number | bigint; gross: number | bigint;
  },
): Promise<string> {
  const { sequence, number } = await nextNumber(q, kind);
  // clock_timestamp(): read after the lock, so dates follow the numbers.
  await q.query(
    `INSERT INTO finance_invoices
       (kind, sequence, number, order_id, company_id, invoice_id, issue_date, issued_at, description, currency,
        regime, vat_rate, mention, net_cents, vat_cents, gross_cents, seller, customer, reason)
     VALUES ($1, $2, $3, $4, $5, $6, (clock_timestamp() AT TIME ZONE $7)::date, clock_timestamp(), $8, $9,
             $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
    [
      kind, sequence, number, d.orderId, d.companyId, d.invoiceId, d.seller.time_zone, d.description, d.currency,
      d.regime, d.vat_rate, d.mention, String(d.net), String(d.vat), String(d.gross),
      JSON.stringify(d.seller), JSON.stringify(d.customer), d.reason,
    ],
  );
  return number;
}

export function issueCreditInvoice(q: Queryable, order: any): Promise<string> {
  return insert(q, 'invoice', { ...(order.sale as Sale), orderId: order.id, companyId: order.company_id, invoiceId: null, reason: null, currency: order.currency });
}

/**
 * Credit note for what Stripe has refunded since the previous one. Stripe gives the running
 * total of the refunds, so an event sent twice, late or out of order never counts twice, and
 * the notes of an invoice always add up to it, to the cent. Null when there is nothing to do.
 */
export async function issueRefundNote(q: Queryable, order: any, refundedCents: number): Promise<string | null> {
  const invoice = (await q.query(`SELECT * FROM finance_invoices WHERE order_id = $1 AND kind = 'invoice'`, [order.id])).rows[0];
  if (!invoice) return null;
  const done = (await q.query(
    `SELECT COALESCE(SUM(net_cents), 0) AS net, COALESCE(SUM(vat_cents), 0) AS vat FROM finance_invoices WHERE invoice_id = $1`,
    [invoice.id],
  )).rows[0];
  const left = { net: BigInt(invoice.net_cents) - BigInt(done.net), vat: BigInt(invoice.vat_cents) - BigInt(done.vat) };
  const total = left.net + left.vat;
  const credited = BigInt(done.net) + BigInt(done.vat);
  const amount = BigInt(refundedCents) - credited;
  if (amount <= 0n) return null;
  if (amount > total) throw new Error(`Remboursement supérieur à la facture ${invoice.number}`);
  const part = splitLine(left, amount, total, true);
  return insert(q, 'credit_note', {
    description: invoice.description, seller: invoice.seller, customer: invoice.customer, regime: invoice.regime,
    vat_rate: invoice.vat_rate, mention: invoice.mention, currency: invoice.currency,
    orderId: order.id, companyId: order.company_id, invoiceId: invoice.id,
    reason: amount === total && credited === 0n ? 'Remboursement total' : 'Remboursement partiel',
    net: part.net, vat: part.vat, gross: part.net + part.vat,
  });
}

// ---------------------------------------------------------------------------
// Reading (administrator of the customer company; the caller checks the role)

/** Invoices of a company, most recent first, each with its credit notes. */
export async function listCreditInvoices(companyId: string) {
  const { rows } = await db.query(
    `SELECT f.id, f.kind, f.number, f.invoice_id, to_char(f.issue_date, 'YYYY-MM-DD') AS date, f.currency, f.gross_cents, o.credits
       FROM finance_invoices f JOIN finance_credit_orders o ON o.id = f.order_id
      WHERE f.company_id = $1 ORDER BY f.sequence DESC`,
    [companyId],
  );
  const view = (r: any) => ({ id: r.id, number: r.number, date: r.date, currency: r.currency, gross: euros(r.gross_cents) });
  return rows
    .filter((r: any) => r.kind === 'invoice')
    .map((r: any) => ({
      ...view(r),
      credits: Number(r.credits),
      creditNotes: rows.filter((n: any) => n.invoice_id === r.id).map(view),
    }));
}

/** Printed document, in the shape of getInvoice and getCreditNote. Only reads what was frozen. */
export async function getCreditInvoice(companyId: string, id: string) {
  if (!UUID.test(id)) return null;
  const f = (await db.query(
    `SELECT f.*, to_char(f.issue_date, 'YYYY-MM-DD') AS day, i.number AS original_number, to_char(i.issue_date, 'YYYY-MM-DD') AS original_day
       FROM finance_invoices f LEFT JOIN finance_invoices i ON i.id = f.invoice_id
      WHERE f.id = $1 AND f.company_id = $2`,
    [id, companyId],
  )).rows[0];
  if (!f) return null;
  const [net, vat, gross] = [euros(f.net_cents), euros(f.vat_cents), euros(f.gross_cents)];
  const { time_zone: _zone, ...issuer } = f.seller;
  const withVat = f.regime === 'vat';
  return {
    id: f.id, type: f.kind === 'invoice' ? 'INVOICE' : 'CREDIT_NOTE', status: f.kind === 'invoice' ? 'PAID' : 'ISSUED',
    issued: true, can_issue: false, missing: [],
    invoice_number: f.number, invoice_date: f.day, created_at: f.issued_at, reference: f.order_id,
    credit_note: f.kind === 'invoice'
      ? null
      : { document_id: f.invoice_id, invoice_number: f.original_number, invoice_date: f.original_day, reason: f.reason },
    currency: f.currency, decimals: 2,
    issuer: { ...issuer, logo: null },
    customer: { ...f.customer, depot: null },
    regime: f.regime, vat_liable: withVat, vat_mention: f.mention,
    totals: { net, vat, gross, breakdown: withVat ? [{ rate: f.vat_rate, net, vat, gross }] : [] },
    lines: [{
      id: f.id, description: f.description, quantity: 1, total: gross, vat_rate: f.vat_rate, net, vat, gross,
      unit_price: perUnit(gross, 1, 2), unit_net: perUnit(net, 1, 2),
    }],
  };
}
