/**
 * Company-name suggestions for the sign-up forms (GET /api/company-suggestions).
 * Ranking: names that START with what was typed first (shortest first), then names that
 * merely look like it (pg_trgm word similarity, so a word in the middle also matches).
 */
import { db } from '../../config/db';
import { escapeLike, normalizeName } from './normalize';
import type { RegistryCountry } from './sources';

export const SUGGESTION_LIMIT = 8;
export const SUGGESTION_COUNTRIES: readonly RegistryCountry[] = ['BE', 'CD'];

export interface CompanySuggestion {
  name: string;
  registryId: string | null;
  legalForm: string | null;
  city: string | null;
  postalCode: string | null;
  country: RegistryCountry;
  source: string;
  /** Date of the source data (the BCE licence requires the source and its update date to be shown). */
  sourceUpdatedAt: string | null;
}

// Country names stored in companies.country by the sign-up forms.
const REM_COUNTRY_NAMES: Record<RegistryCountry, string[]> = {
  BE: ['Belgique', 'Belgium', 'België', 'BE'],
  CD: ['République Démocratique du Congo', 'RDC', 'RD Congo', 'Democratic Republic of the Congo', 'CD'],
};

/** Off by default: suggesting names of other REM customers is opt-in (COMPANY_SUGGESTIONS_FROM_REM=true). */
export const remSuggestionsEnabled = () => process.env.COMPANY_SUGGESTIONS_FROM_REM === 'true';

const iso = (d: unknown): string | null => {
  if (!d) return null;
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
};

export async function suggestCompanies(country: RegistryCountry, rawQuery: string, limit = SUGGESTION_LIMIT): Promise<CompanySuggestion[]> {
  const q = normalizeName(rawQuery);
  if (q.length < 2) return [];

  // Trigrams need at least 3 characters: with 2, only "starts with" is searched.
  const fuzzy = q.length >= 3;
  // prefix: the first 64 names in index order (cheap even for "immo"), shortest first.
  // fuzzy: only when fewer than `limit` names start with the text (one-time filter), so a very
  // common word never triggers a large trigram scan.
  const sql = `
    WITH prefix AS (
      SELECT * FROM (
        SELECT name, registry_id, legal_form, city, postal_code, country, source,
               source_updated_at::text AS source_updated_at, 1 AS grp, 1::real AS score
          FROM company_registry
         WHERE country = $1 AND name_norm LIKE $2
         ORDER BY name_norm
         LIMIT 64
      ) AS p
      ORDER BY length(name), name
      LIMIT $3
    )${fuzzy ? `,
    fuzzy AS (
      SELECT name, registry_id, legal_form, city, postal_code, country, source,
             source_updated_at::text AS source_updated_at, 2 AS grp, word_similarity($4, name_norm) AS score
        FROM company_registry
       WHERE $4 <% name_norm AND country = $1 AND (SELECT count(*) FROM prefix) < $3
       ORDER BY score DESC, length(name)
       LIMIT $3
    )` : ''}
    SELECT * FROM (SELECT * FROM prefix${fuzzy ? ' UNION ALL SELECT * FROM fuzzy' : ''}) AS found
     ORDER BY grp, score DESC, length(name), name`;
  const params: unknown[] = [country, `${escapeLike(q)}%`, limit];
  if (fuzzy) params.push(q);
  const result = await db.query(sql, params);

  const out: CompanySuggestion[] = [];
  const seen = new Set<string>();
  for (const r of result.rows) {
    const key = `${r.source}|${r.registry_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: r.name,
      registryId: r.registry_id ?? null,
      legalForm: r.legal_form ?? null,
      city: r.city ?? null,
      postalCode: r.postal_code ?? null,
      country: (String(r.country).trim() as RegistryCountry),
      source: r.source,
      sourceUpdatedAt: iso(r.source_updated_at),
    });
    if (out.length >= limit) break;
  }

  if (out.length < limit && remSuggestionsEnabled()) {
    // Names only: no other detail of another REM customer is ever returned.
    const rem = await db.query(
      `SELECT DISTINCT name FROM companies
        WHERE country = ANY($1::text[]) AND lower(name) LIKE $2
        ORDER BY name LIMIT $3`,
      [REM_COUNTRY_NAMES[country], `%${escapeLike(String(rawQuery).trim().toLowerCase())}%`, limit],
    );
    const names = new Set(out.map((s) => normalizeName(s.name)));
    for (const r of rem.rows) {
      if (out.length >= limit) break;
      const n = normalizeName(r.name);
      if (!n || names.has(n)) continue;
      names.add(n);
      out.push({ name: r.name, registryId: null, legalForm: null, city: null, postalCode: null, country, source: 'REM', sourceUpdatedAt: null });
    }
  }
  return out;
}
