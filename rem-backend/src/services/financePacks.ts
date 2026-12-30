// Credit packs of REM Finance: the same credits in every market.

import type { FlexCurrency } from './flexpaie.service';

export interface FinanceCreditPack {
  id: string;
  usd: number;
  cdf: number;
  credits: number;
  bonusPercent: number;
}

// Base rate: 50 credits per dollar (the Découverte pack). Larger packs add a bonus.
const BASE_CREDITS_PER_USD = 50;
const pack = (id: string, usd: number, cdf: number, credits: number): FinanceCreditPack => ({
  id,
  usd,
  cdf,
  credits,
  bonusPercent: Math.round((credits / (usd * BASE_CREDITS_PER_USD) - 1) * 100),
});

export const FINANCE_CREDIT_PACKS: readonly FinanceCreditPack[] = Object.freeze([
  pack('decouverte', 1, 2_500, 50),
  pack('mini', 2, 4_500, 105),
  pack('essentiel', 5, 11_500, 275),
  pack('pro', 10, 23_000, 575),
  pack('business', 25, 57_000, 1_500),
  pack('entreprise', 50, 114_000, 3_125),
]);

export function findPack(id: unknown): FinanceCreditPack | null {
  const key = String(id || '').trim().toLowerCase();
  return FINANCE_CREDIT_PACKS.find((p) => p.id === key) || null;
}

export function packPrice(p: FinanceCreditPack, currency: FlexCurrency): number {
  return currency === 'CDF' ? p.cdf : p.usd;
}
