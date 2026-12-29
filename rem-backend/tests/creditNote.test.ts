import { parseCreditNote, splitLine } from '../src/services/creditNote.service';
import { computeVat, toMinor } from '../src/services/vat.service';

describe('Répartition des montants d’un avoir', () => {
  // Deterministic pseudo-random numbers: a failure can be replayed.
  let seed = 42;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };

  it('des avoirs partiels successifs redonnent exactement la ligne, jamais négatifs', () => {
    for (let i = 0; i < 5000; i++) {
      const pricesIncludeVat = rnd(2) === 0;
      const quantity = 1 + rnd(12);
      const currency = rnd(4) === 0 ? 'XOF' : 'EUR';
      const decimals = currency === 'XOF' ? 0 : 2;
      const [line] = computeVat([{ quantity, unitPrice: `${rnd(rnd(2) ? 3 : 500)}.${String(rnd(1000)).padStart(3, '0')}`, rate: [0, 1, 5, 16, 21, 100][rnd(6)] }],
        { currency, liable: true, pricesIncludeVat }).lines;
      const whole = { net: toMinor(line.net, decimals), vat: toMinor(line.vat, decimals) };
      let left = { ...whole }, units = quantity;
      const sum = { net: 0n, vat: 0n };
      while (units > 0) {
        const gross = left.net + left.vat;
        // Now and then, a price reduction between two returns.
        const reduce = gross > 1n && rnd(3) === 0;
        const q = 1 + rnd(units);
        const part = reduce
          ? splitLine(left, 1n + BigInt(rnd(Number(gross - 1n))), gross, true)
          : splitLine(left, BigInt(q), BigInt(units), pricesIncludeVat);
        expect(part.net >= 0n && part.vat >= 0n && part.net <= left.net && part.vat <= left.vat).toBe(true);
        left = { net: left.net - part.net, vat: left.vat - part.vat };
        sum.net += part.net; sum.vat += part.vat;
        if (!reduce) units -= q;
      }
      expect(sum).toEqual(whole);
    }
  });

  it('garde le prix unitaire affiché quand il contient la TVA', () => {
    // 3 × 100.00, 16 % included: one unit is worth 100.00, not 99.99 or 100.01.
    expect(splitLine({ net: 25862n, vat: 4138n }, 1n, 3n, true)).toEqual({ net: 8621n, vat: 1379n });
  });
});

describe('Demande d’avoir', () => {
  const ok = { mode: 'quantity', restock: false, reason: ' Retour\nclient ', lines: [{ id: 'b', quantity: 1 }, { id: 'a', quantity: 2 }] };
  const code = (body: any, preview?: boolean) => { try { parseCreditNote(body, preview); return null; } catch (e: any) { return e.code; } };

  it('nettoie le motif et range les lignes', () => {
    expect(parseCreditNote(ok)).toEqual({ mode: 'quantity', restock: false, reason: 'Retour client', lines: [{ id: 'a', quantity: 2 }, { id: 'b', quantity: 1 }] });
  });

  it.each([
    ['REASON_REQUIRED', { ...ok, reason: '  ' }], ['REASON_REQUIRED', { ...ok, reason: undefined }], ['REASON_TOO_LONG', { ...ok, reason: 'x'.repeat(501) }],
    ['INVALID_REQUEST', { ...ok, restock: undefined }], ['INVALID_REQUEST', { ...ok, mode: 'x' }], ['INVALID_REQUEST', undefined],
    ['NO_LINES', { ...ok, lines: [] }], ['INVALID_REQUEST', { ...ok, lines: [ok.lines[0], ok.lines[0]] }],
    ['INVALID_QUANTITY', { ...ok, lines: [{ id: 'a', quantity: -1 }] }], ['INVALID_QUANTITY', { ...ok, lines: [{ id: 'a', quantity: 1.5 }] }],
    ['INVALID_AMOUNT', { ...ok, mode: 'discount', lines: [{ id: 'a', amount: '-5' }] }], ['INVALID_AMOUNT', { ...ok, mode: 'discount', lines: [{ id: 'a', amount: '1.234' }] }],
    ['RESTOCK_NOT_ALLOWED', { ...ok, mode: 'discount', restock: true, lines: [{ id: 'a', amount: '5' }] }],
  ])('refuse : %s', (expected, body) => expect(code(body)).toBe(body ? expected : 'REASON_REQUIRED'));

  it('accepte un aperçu sans motif', () => expect(code({ ...ok, reason: '' }, true)).toBeNull());
});
