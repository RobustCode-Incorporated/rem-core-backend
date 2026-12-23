/**
 * Pluggable registry sources. A source turns an official publication into RegistryRow values;
 * the import scripts upsert them into company_registry with upsertRegistryRows().
 *
 * Today:
 *  - BE / KBO      → BCE/KBO Open Data (SPF Économie), see kbo.ts + scripts/import-kbo.ts
 *  - CD / DGI-SFE  → liste officielle DGI des SFE homologués et DEF agréés (22/10/2026),
 *                    see scripts/seed-cd.ts (small seed while no official RDC feed exists)
 * Adding a source (e.g. an official RCCM/GUCE export once obtained): implement RegistrySource,
 * write a script that calls upsertRegistryRows(), document it in docs/COMPANY-REGISTRY.md.
 */
import type { PoolClient } from 'pg';
import { registryNameNorm } from './normalize';

export type RegistryCountry = 'BE' | 'CD';

export interface RegistryRow {
  country: RegistryCountry;
  source: string; // ≤ 20 chars
  registryId: string; // ≤ 40 chars
  name: string;
  altNames?: string[];
  legalForm?: string | null;
  city?: string | null;
  postalCode?: string | null;
  status?: string | null;
  startedOn?: string | null; // yyyy-mm-dd
  sourceUpdatedAt?: string | null; // yyyy-mm-dd
}

export interface RegistrySource {
  /** Short code stored in company_registry.source. */
  readonly code: string;
  readonly country: RegistryCountry;
  /** Human-readable attribution, shown in docs and required by some licences. */
  readonly attribution: string;
  rows(): AsyncIterable<RegistryRow>;
}

type Queryable = Pick<PoolClient, 'query'>;

const cut = (v: string | null | undefined, n: number) => (v == null || v === '' ? null : String(v).slice(0, n));

/** Insert or update a batch in one statement (unnest of arrays). Idempotent. */
export async function upsertRegistryRows(db: Queryable, rows: RegistryRow[]): Promise<number> {
  if (!rows.length) return 0;
  // A batch must not contain the same key twice (ON CONFLICT would fail): keep the last one.
  const byKey = new Map<string, RegistryRow>();
  for (const r of rows) byKey.set(`${r.country}|${r.source}|${r.registryId}`, r);
  const list = [...byKey.values()];
  const col = <T>(f: (r: RegistryRow) => T) => list.map(f);
  await db.query(
    `INSERT INTO company_registry
       (country, source, registry_id, name, name_norm, alt_names, legal_form, city, postal_code,
        status, started_on, source_updated_at, imported_at)
     SELECT u.country, u.source, u.registry_id, u.name, u.name_norm,
            CASE WHEN u.alt_names = '' THEN NULL ELSE string_to_array(u.alt_names, E'\\x1f') END,
            u.legal_form, u.city, u.postal_code, u.status, u.started_on, u.source_updated_at, now()
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
                   $8::text[], $9::text[], $10::text[], $11::date[], $12::date[])
         AS u(country, source, registry_id, name, name_norm, alt_names, legal_form, city, postal_code,
              status, started_on, source_updated_at)
     ON CONFLICT (country, source, registry_id) DO UPDATE SET
       name = EXCLUDED.name, name_norm = EXCLUDED.name_norm, alt_names = EXCLUDED.alt_names,
       legal_form = EXCLUDED.legal_form, city = EXCLUDED.city, postal_code = EXCLUDED.postal_code,
       status = EXCLUDED.status, started_on = EXCLUDED.started_on,
       source_updated_at = EXCLUDED.source_updated_at, imported_at = now()`,
    [
      col((r) => r.country),
      col((r) => cut(r.source, 20)),
      col((r) => cut(r.registryId, 40)),
      col((r) => r.name),
      col((r) => registryNameNorm(r.name, r.altNames)),
      col((r) => (r.altNames ?? []).filter((a) => a && a !== r.name).join('\x1f')),
      col((r) => cut(r.legalForm, 80)),
      col((r) => cut(r.city, 120)),
      col((r) => cut(r.postalCode, 20)),
      col((r) => cut(r.status, 20)),
      col((r) => r.startedOn ?? null),
      col((r) => r.sourceUpdatedAt ?? null),
    ],
  );
  return list.length;
}

/** Remove entries that left the register (e.g. KBO enterprise struck off). */
export async function deleteRegistryRows(db: Queryable, country: RegistryCountry, source: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const r = await db.query(
    'DELETE FROM company_registry WHERE country = $1 AND source = $2 AND registry_id = ANY($3::text[])',
    [country, source, ids],
  );
  return r.rowCount ?? 0;
}
