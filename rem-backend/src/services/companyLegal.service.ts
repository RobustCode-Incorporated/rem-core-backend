import { createHash } from 'crypto';

export type LegalCountry = 'CD' | 'BE' | 'ZZ';

/**
 * Rates offered in the settings (any other rate can still be typed).
 * DRC: 16 % normal rate; groups at 5 % and 1 % per DGI communiqué 01/010 of 25/02/2026 (5 % replaces 8 %).
 * Belgium: 21, 12, 6 and 0 % (SPF Finances, royal decree no. 20).
 */
export const SUGGESTED_RATES: Record<LegalCountry, number[]> = { CD: [16, 5, 1, 0], BE: [21, 12, 6, 0], ZZ: [] };

/** Printed when the company is not subject to VAT and has not written its own wording. */
export const DEFAULT_EXEMPTION_MENTION: Record<LegalCountry, string> = {
  BE: 'Régime particulier de la franchise de taxe',
  CD: "TVA non applicable : entreprise non assujettie (article 14 de l'ordonnance-loi n° 10/001 du 20 août 2010)",
  ZZ: '',
};

const TEXT_FIELDS = {
  legal_name: 200,
  legal_address: 250,
  legal_postal_code: 20,
  legal_city: 120,
  legal_phone: 40,
  legal_email: 200,
  legal_rccm: 60,
  legal_nif: 40,
  legal_id_nat: 60,
  legal_bce: 20,
  legal_vat_number: 20,
  legal_register_court: 120,
  vat_exemption_mention: 250,
} as const;
type TextField = keyof typeof TEXT_FIELDS;

export type LegalSettings = Record<TextField, string | null> & {
  legal_country: LegalCountry | null;
  vat_liable: boolean | null;
  vat_rate: string | null;
  prices_include_vat: boolean;
};

export const LEGAL_COLUMNS = [
  'legal_country', ...Object.keys(TEXT_FIELDS), 'vat_liable', 'vat_rate', 'prices_include_vat',
] as (keyof LegalSettings)[];

/** Free-text country typed at sign-up → code. Only a suggestion: the settings store the real choice. */
export function guessCountry(country: string | null | undefined): LegalCountry | null {
  const c = String(country || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  if (!c) return null;
  if (/^(be|bel|belgi(que|um|e))$/.test(c)) return 'BE';
  if (/^(cd|cod|rdc|drc|r\.d\.c\.?|congo[- ]kinshasa)$/.test(c)) return 'CD';
  if (/congo/.test(c) && /democrati/.test(c)) return 'CD';
  return null;
}

/** Belgian enterprise number: 10 digits, the last two are 97 minus the first eight modulo 97. */
export function normalizeBelgianNumber(value: string): string | null {
  let digits = value.toUpperCase().replace(/^BE/, '').replace(/[\s.\-/]/g, '');
  if (/^\d{9}$/.test(digits)) digits = `0${digits}`;
  if (!/^[01]\d{9}$/.test(digits)) return null;
  return 97 - (Number(digits.slice(0, 8)) % 97) === Number(digits.slice(8)) ? digits : null;
}
export const formatBce = (d: string) => `${d.slice(0, 4)}.${d.slice(4, 7)}.${d.slice(7)}`;

export function parseRate(value: unknown): string | null {
  const text = String(value ?? '').trim().replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(text) || Number(text) > 100) return null;
  return Number(text).toFixed(2);
}

/** Validates the settings form. errors: { field: code }, translated by the frontend. */
export function parseLegalSettings(body: any): { values: LegalSettings; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const values = {} as LegalSettings;
  for (const [field, max] of Object.entries(TEXT_FIELDS) as [TextField, number][]) {
    const raw = body?.[field];
    if (raw !== undefined && raw !== null && typeof raw !== 'string') errors[field] = 'invalid';
    const text = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
    if (text.length > max) errors[field] = 'too_long';
    values[field] = text || null;
  }

  const country = body?.legal_country;
  values.legal_country = ['CD', 'BE', 'ZZ'].includes(country) ? country : null;
  if (!values.legal_country) errors.legal_country = 'required';

  if (values.legal_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.legal_email)) errors.legal_email = 'invalid';
  if (values.legal_phone && !/^[+\d][\d\s().\-/]{5,}$/.test(values.legal_phone)) errors.legal_phone = 'invalid';
  if (values.legal_nif) {
    values.legal_nif = values.legal_nif.toUpperCase().replace(/\s+/g, '');
    if (!/^(?=.*\d)[A-Z0-9./-]{5,40}$/.test(values.legal_nif)) errors.legal_nif = 'invalid';
  }
  for (const field of ['legal_rccm', 'legal_id_nat'] as const) {
    if (!values[field]) continue;
    values[field] = values[field]!.toUpperCase();
    if (!/^(?=.*\d)[A-Z0-9 ./-]{5,60}$/.test(values[field]!)) errors[field] = 'invalid';
  }
  if (values.legal_bce) {
    const n = normalizeBelgianNumber(values.legal_bce);
    if (n) values.legal_bce = formatBce(n);
    else errors.legal_bce = 'invalid';
  }
  if (values.legal_vat_number) {
    const n = normalizeBelgianNumber(values.legal_vat_number);
    if (n) values.legal_vat_number = `BE${n}`;
    else errors.legal_vat_number = 'invalid';
  }

  values.vat_liable = typeof body?.vat_liable === 'boolean' ? body.vat_liable : null;
  if (values.vat_liable === null) errors.vat_liable = 'required';
  if (typeof body?.prices_include_vat !== 'boolean') errors.prices_include_vat = 'required';
  values.prices_include_vat = body?.prices_include_vat !== false;
  values.vat_rate = null;
  if (values.vat_liable) {
    values.vat_rate = parseRate(body?.vat_rate);
    if (values.vat_rate === null) errors.vat_rate = 'invalid';
  }
  return { values, errors };
}

/** What is still missing before this company can issue an invoice (empty = ready). */
export function missingLegalFields(c: Partial<LegalSettings>): string[] {
  const required: (keyof LegalSettings)[] = ['legal_country', 'legal_name', 'legal_address', 'legal_city'];
  if (c.legal_country === 'CD') required.push('legal_nif', 'legal_rccm');
  if (c.legal_country === 'BE') {
    required.push('legal_postal_code', 'legal_bce');
    if (c.vat_liable) required.push('legal_vat_number');
  }
  if (c.legal_country === 'ZZ') required.push('legal_nif');
  required.push('vat_liable');
  if (c.vat_liable) required.push('vat_rate');
  const missing = required.filter((f) => c[f] === null || c[f] === undefined || c[f] === '') as string[];
  if (c.vat_liable === false && !exemptionMention(c)) missing.push('vat_exemption_mention');
  return missing;
}

/** Wording that justifies the absence of VAT: the company's own, else the usual one for its country. */
export function exemptionMention(c: Partial<LegalSettings>): string {
  if (c.vat_exemption_mention) return c.vat_exemption_mention;
  return c.vat_liable === false && c.legal_country ? DEFAULT_EXEMPTION_MENTION[c.legal_country] : '';
}

const MAX_LOGO_BYTES = 300 * 1024;
const SIGNATURES: Record<string, (b: Buffer) => boolean> = {
  png: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};

/** PNG, JPEG or WebP data URL whose content matches its type (no SVG: it can carry scripts). */
export function parseLogo(value: unknown): { dataUrl: string; sha256: string } | { error: string } {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(typeof value === 'string' ? value : '');
  if (!m) return { error: 'invalid' };
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length > MAX_LOGO_BYTES) return { error: 'too_large' };
  if (!SIGNATURES[m[1]](bytes)) return { error: 'invalid' };
  return { dataUrl: value as string, sha256: createHash('sha256').update(bytes).digest('hex') };
}
