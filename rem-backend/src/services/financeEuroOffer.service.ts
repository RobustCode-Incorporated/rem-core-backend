// What a euro company can buy by card, at which price, or nothing while the sale is closed.
// The same answer decides whether the company is metered (financeCredits.service.ts).

import { createLogger } from '../config/logger';
import { CustomerRow, Sale, amountsFor, buildSale, missingCustomerFields, ruleFor, sellerConfig } from './financeInvoices.service';
import { FINANCE_CREDIT_PACKS } from './financePacks';

const logger = createLogger();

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
