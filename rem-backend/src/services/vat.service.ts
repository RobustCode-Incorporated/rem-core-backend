/**
 * VAT arithmetic. Everything is computed in minor units with BigInt: no floating point.
 * One VAT amount per rate (rounded once, half up), then the lines are adjusted so that they add up to it.
 */

/** ISO 4217 minor units. */
const NO_DECIMALS = new Set(['XOF', 'XAF', 'RWF', 'BIF']);
export const currencyDecimals = (currency: string): number => (NO_DECIMALS.has(currency) ? 0 : 2);

export const divRound = (a: bigint, b: bigint): bigint => (2n * a + b) / (2n * b); // a >= 0, b > 0, half up

/** Decimal number or string ("12.345") → minor units, rounded half up. */
export function toMinor(value: number | string, decimals: number): bigint {
  const text = typeof value === 'number' ? value.toFixed(6) : String(value).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new Error(`Montant invalide : ${value}`);
  const fraction = m[2] || '';
  return divRound(BigInt(m[1] + fraction) * 10n ** BigInt(decimals), 10n ** BigInt(fraction.length));
}

export function fromMinor(minor: bigint, decimals: number): string {
  if (!decimals) return minor.toString();
  const s = minor.toString().padStart(decimals + 1, '0');
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
}

export interface VatLineInput {
  quantity: number;
  unitPrice: number | string;
  /** Percentage, e.g. 21 or "16.00". Ignored when the company is not liable. */
  rate: number | string;
}
export interface VatLine { base: string; rate: string | null; net: string; vat: string; gross: string }
export interface VatGroup { rate: string; net: string; vat: string; gross: string }
export interface VatResult { net: string; vat: string; gross: string; breakdown: VatGroup[]; lines: VatLine[] }

/** base = quantity × unit price as typed in the catalogue (gross or net, see pricesIncludeVat). */
export function computeVat(
  input: VatLineInput[],
  options: { currency: string; liable: boolean; pricesIncludeVat: boolean },
): VatResult {
  const d = currencyDecimals(options.currency);
  const show = (n: bigint) => fromMinor(n, d);
  // The unit price keeps its own precision; only the line amount is rounded.
  const lines = input.map((l) => {
    const base = divRound(toMinor(l.unitPrice, 6) * BigInt(l.quantity), 10n ** BigInt(6 - d));
    return { base, rate: options.liable ? toMinor(l.rate, 2) : 0n, net: base, vat: 0n, gross: base };
  });

  const groups = new Map<bigint, typeof lines>();
  for (const line of lines) groups.set(line.rate, [...(groups.get(line.rate) || []), line]);

  const breakdown: VatGroup[] = [];
  const total = { net: 0n, vat: 0n, gross: 0n };
  for (const [rate, members] of [...groups].sort((a, b) => Number(b[0] - a[0]))) {
    const vatOf = (base: bigint) =>
      options.pricesIncludeVat ? divRound(base * rate, 10000n + rate) : divRound(base * rate, 10000n);
    const base = members.reduce((sum, l) => sum + l.base, 0n);
    const vat = vatOf(base);
    for (const line of members) line.vat = vatOf(line.base);
    // Rounding each line can miss the total by a few minor units: spread them, largest lines first.
    let gap = vat - members.reduce((sum, l) => sum + l.vat, 0n);
    const bySize = [...members].sort((a, b) => (a.base < b.base ? 1 : a.base > b.base ? -1 : 0));
    for (let i = 0; gap !== 0n; i = (i + 1) % bySize.length) {
      const step = gap > 0n ? 1n : -1n;
      if (bySize[i].vat + step < 0n) continue;
      bySize[i].vat += step;
      gap -= step;
    }
    for (const line of members) {
      if (options.pricesIncludeVat) line.net = line.base - line.vat;
      else line.gross = line.base + line.vat;
    }
    const net = options.pricesIncludeVat ? base - vat : base;
    if (options.liable) {
      breakdown.push({ rate: fromMinor(rate, 2), net: show(net), vat: show(vat), gross: show(net + vat) });
    }
    total.net += net;
    total.vat += vat;
    total.gross += net + vat;
  }

  return {
    net: show(total.net),
    vat: show(total.vat),
    gross: show(total.gross),
    breakdown,
    lines: lines.map((l) => ({
      base: show(l.base),
      rate: options.liable ? fromMinor(l.rate, 2) : null,
      net: show(l.net),
      vat: show(l.vat),
      gross: show(l.gross),
    })),
  };
}
