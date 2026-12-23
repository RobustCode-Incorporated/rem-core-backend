/**
 * Accent-insensitive, punctuation-insensitive form of a company name, used both when the
 * registry is imported (column company_registry.name_norm) and when a suggestion is searched.
 * Doing it in code (not with Postgres unaccent) keeps the index simple and identical everywhere.
 *
 *   « Société Générale de Belgique S.A. » → "societe generale de belgique s a"
 */
export function normalizeName(value: string | null | undefined): string {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // accents
    .toLowerCase()
    .replace(/[œ]/g, 'oe')
    .replace(/[æ]/g, 'ae')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** name_norm of a registry row: the main name first (prefix search), then its other names. */
export function registryNameNorm(name: string, altNames: readonly string[] = []): string {
  const parts: string[] = [];
  for (const n of [name, ...altNames]) {
    const v = normalizeName(n);
    if (v && !parts.includes(v)) parts.push(v);
  }
  return parts.join(' ');
}

/** Escape LIKE wildcards (normalized text has none, kept for safety). */
export const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
