// FlexPaie client (FlexPaie API v2.1, Infoset). Two calls are used:
//   POST {FLEXPAIE_API_URL}/api/rest/v1/paymentService   type 1 = mobile money, 2 = card
//   GET  {FLEXPAIE_API_URL}/api/rest/v1/check/{orderNumber}
// code "0" on paymentService only means the request left; a payment is confirmed by
// the check call (transaction.status "0"), never by the callback body alone.

import { Plan } from './subscription.service';

export type FlexCurrency = 'USD' | 'CDF';

export interface FlexpaieConfig {
  apiUrl: string;
  merchant: string;
  token: string;
}

export function flexpaieConfig(): FlexpaieConfig | null {
  const apiUrl = (process.env.FLEXPAIE_API_URL || '').replace(/\/$/, '');
  const merchant = process.env.FLEXPAIE_MERCHANT || '';
  // The token is stored without the word "Bearer"; tolerate it if pasted with it.
  const token = (process.env.FLEXPAIE_TOKEN || '').replace(/^Bearer\s+/i, '').trim();
  if (!apiUrl || !merchant || !token) return null;
  return { apiUrl, merchant, token };
}

// Monthly prices for FlexPaie, one variable per currency:
//   FLEXPAIE_PRICES_USD="entree:150,standard:300,pro:500"
//   FLEXPAIE_PRICES_CDF="entree:420000,standard:840000,pro:1400000"   (optional)
export function flexpaiePrices(): Partial<Record<FlexCurrency, Record<Plan, number>>> {
  const out: Partial<Record<FlexCurrency, Record<Plan, number>>> = {};
  for (const currency of ['USD', 'CDF'] as FlexCurrency[]) {
    const raw = process.env[`FLEXPAIE_PRICES_${currency}`];
    if (!raw) continue;
    const table: Partial<Record<Plan, number>> = {};
    for (const pair of raw.split(',')) {
      const [key, value] = pair.split(':').map((s) => s.trim().toLowerCase());
      const plan = key === 'entree' || key === 'entrée' ? 'entrée' : key === 'standard' ? 'standard' : key === 'pro' ? 'pro' : null;
      const amount = Number(value);
      if (plan && Number.isFinite(amount) && amount > 0) table[plan] = amount;
    }
    if (table['entrée'] && table.standard && table.pro) out[currency] = table as Record<Plan, number>;
  }
  return out;
}

export const ALLOWED_MONTHS = [1, 3, 6, 12];

// Prepayment discounts (no automatic renewal with FlexPaie, so paying ahead is
// rewarded): 3 months −5 %, 6 months −10 %, 12 months = 10 months paid.
export const MONTH_FACTORS: Record<number, number> = { 1: 1, 3: 0.95, 6: 0.9, 12: 10 / 12 };

// Amount charged for a plan over a period, rounded the way it is shown:
// whole dollars in USD, 500 FC steps in CDF.
export function periodAmount(monthly: number, months: number, currency: FlexCurrency): number {
  const raw = monthly * months * (MONTH_FACTORS[months] ?? 1);
  return currency === 'CDF' ? Math.round(raw / 500) * 500 : Math.round(raw);
}

// Every total the billing page can show, computed here so page and charge agree.
export function periodTotals(prices: Partial<Record<FlexCurrency, Record<Plan, number>>>) {
  const out: Record<string, Record<string, Record<number, number>>> = {};
  for (const [currency, table] of Object.entries(prices)) {
    out[currency] = {};
    for (const [plan, monthly] of Object.entries(table as Record<string, number>)) {
      out[currency][plan] = {};
      for (const m of ALLOWED_MONTHS) out[currency][plan][m] = periodAmount(monthly, m, currency as FlexCurrency);
    }
  }
  return out;
}

// Congolese number in the international form FlexPaie wants: 243 + 9 digits, no "+".
export function normalizeCongoPhone(input: unknown): string | null {
  let digits = String(input || '').replace(/[^\d]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length === 10) digits = `243${digits.slice(1)}`;
  if (digits.length === 9) digits = `243${digits}`;
  return /^243\d{9}$/.test(digits) ? digits : null;
}

export function formatAmount(amount: number, currency: FlexCurrency): string {
  return currency === 'CDF' ? String(Math.round(amount)) : amount.toFixed(2).replace(/\.00$/, '');
}

export interface PaymentRequest {
  method: 'mobile' | 'card';
  reference: string;
  amount: string;
  currency: FlexCurrency;
  callbackUrl: string;
  phone?: string;
  approveUrl?: string;
  cancelUrl?: string;
  declineUrl?: string;
}

export interface PaymentResponse {
  code: string;
  message: string;
  orderNumber?: string;
  url?: string;
}

async function call(config: FlexpaieConfig, path: string, init: RequestInit): Promise<any> {
  const response = await fetch(`${config.apiUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`FlexPaie a répondu ${response.status} sans JSON`);
  }
}

export async function requestPayment(config: FlexpaieConfig, req: PaymentRequest): Promise<PaymentResponse> {
  const body: Record<string, string> = {
    merchant: config.merchant,
    type: req.method === 'mobile' ? '1' : '2',
    reference: req.reference,
    amount: req.amount,
    currency: req.currency,
    callback_url: req.callbackUrl,
  };
  if (req.method === 'mobile') body.phone = req.phone || '';
  else {
    body.approve_url = req.approveUrl || '';
    body.cancel_url = req.cancelUrl || '';
    body.decline_url = req.declineUrl || '';
  }
  const data = await call(config, '/api/rest/v1/paymentService', { method: 'POST', body: JSON.stringify(body) });
  // Neither accepted nor refused: the customer may still receive the request, so it is not a refusal.
  if (data?.code === undefined || data?.code === null || (String(data.code) === '0' && !data.orderNumber)) {
    throw new Error('FlexPaie : réponse incomplète à la demande de paiement');
  }
  return {
    code: String(data.code),
    message: String(data.message ?? ''),
    orderNumber: data.orderNumber ? String(data.orderNumber) : undefined,
    url: data.url ? String(data.url) : undefined,
  };
}

export interface CheckedTransaction {
  found: boolean;
  status?: string; // 0 paid, 1 failed, 2 pending, 3 to be refunded, 4 refunded, 5 cancelled
  reference?: string;
  amount?: number;
  amountCustomer?: number;
  currency?: string;
  channel?: string;
}

export async function checkTransaction(config: FlexpaieConfig, orderNumber: string): Promise<CheckedTransaction> {
  const data = await call(config, `/api/rest/v1/check/${encodeURIComponent(orderNumber)}`, { method: 'GET' });
  const t = data?.transaction;
  if (String(data?.code) !== '0' || !t) return { found: false };
  return {
    found: true,
    status: String(t.status),
    reference: t.reference ? String(t.reference) : undefined,
    amount: t.amount !== undefined ? Number(t.amount) : undefined,
    amountCustomer: t.amountCustomer !== undefined ? Number(t.amountCustomer) : undefined,
    currency: t.currency ? String(t.currency) : undefined,
    channel: t.channel ? String(t.channel) : undefined,
  };
}
