import { computeVat, toMinor } from '../src/services/vat.service';

const one = (unitPrice: number | string, rate: number, currency: string, pricesIncludeVat = true, quantity = 1) =>
  computeVat([{ quantity, unitPrice, rate }], { currency, liable: true, pricesIncludeVat });
const cents = (v: string, d = 2) => toMinor(v, d);

describe('TVA : arrondis', () => {
  it('extrait la TVA d’un prix TTC sans changer le total', () => {
    expect(one(100, 21, 'EUR')).toMatchObject({ net: '82.64', vat: '17.36', gross: '100.00' });
    expect(one(116, 16, 'USD')).toMatchObject({ net: '100.00', vat: '16.00', gross: '116.00' });
    expect(one(25000, 16, 'CDF')).toMatchObject({ net: '21551.72', vat: '3448.28', gross: '25000.00' });
  });

  it('ajoute la TVA à un prix HT', () => {
    expect(one(100, 21, 'EUR', false)).toMatchObject({ net: '100.00', vat: '21.00', gross: '121.00' });
    expect(one('0.5', 21, 'EUR', false)).toMatchObject({ net: '0.50', vat: '0.11', gross: '0.61' }); // 0.105 → 0.11
  });

  it('ne met pas de centimes en franc CFA', () => {
    expect(one(1000, 18, 'XOF')).toMatchObject({ net: '847', vat: '153', gross: '1000' });
  });

  it('ne subit pas les erreurs de virgule flottante', () => {
    expect(one(1.005, 0, 'EUR').gross).toBe('1.01');
    expect(one('9999999999999.99', 16, 'CDF').gross).toBe('9999999999999.99');
  });

  it('calcule un montant par taux et les lignes tombent juste', () => {
    const r = computeVat(
      [
        { quantity: 3, unitPrice: '3.33', rate: 21 },
        { quantity: 1, unitPrice: '0.99', rate: 21 },
        { quantity: 7, unitPrice: '1.11', rate: 6 },
        { quantity: 1, unitPrice: '5', rate: 0 },
      ],
      { currency: 'EUR', liable: true, pricesIncludeVat: true },
    );
    expect(r.breakdown.map((g) => g.rate)).toEqual(['21.00', '6.00', '0.00']);
    expect(r.gross).toBe('23.75');
  });

  it('garde lignes, taux et totaux cohérents sur 3 000 ventes au hasard', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 3000; i++) {
      const currency = ['EUR', 'USD', 'CDF', 'XOF'][rnd(4)], d = currency === 'XOF' ? 0 : 2;
      const lines = Array.from({ length: 1 + rnd(6) }, () => ({
        quantity: 1 + rnd(9), unitPrice: (rnd(100000) / 100).toFixed(2), rate: [21, 16, 12, 6, 5, 1, 0][rnd(7)],
      }));
      const r = computeVat(lines, { currency, liable: true, pricesIncludeVat: rnd(2) === 0 });
      const sum = (rows: any[], k: string) => rows.reduce((s, x) => s + cents(x[k], d), 0n);
      for (const k of ['net', 'vat', 'gross'] as const) {
        expect(sum(r.lines, k)).toBe(cents(r[k], d));
        expect(sum(r.breakdown, k)).toBe(cents(r[k], d));
      }
      expect(cents(r.net, d) + cents(r.vat, d)).toBe(cents(r.gross, d));
    }
  });

  it('ne produit aucune TVA pour une entreprise non assujettie', () => {
    const r = computeVat([{ quantity: 2, unitPrice: 50, rate: 21 }], { currency: 'EUR', liable: false, pricesIncludeVat: false });
    expect(r).toMatchObject({ net: '100.00', vat: '0.00', gross: '100.00', breakdown: [] });
    expect(r.lines[0].rate).toBeNull();
  });
});
