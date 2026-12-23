/**
 * Import BCE/KBO Open Data → company_registry (suggestions de noms à l'inscription).
 * Voir docs/COMPANY-REGISTRY.md.
 *
 *   npx ts-node --transpile-only scripts/import-kbo.ts <zip|dossier> --target-env TARGET_DATABASE_URL [options]
 *   npx ts-node --transpile-only scripts/import-kbo.ts --download full --target-env TARGET_DATABASE_URL
 *
 * La base cible est TOUJOURS donnée explicitement (--target-env NOM_DE_VARIABLE, ou --target <url>) :
 * le DATABASE_URL du backend n'est jamais utilisé par défaut. Rien n'est écrit sans --yes.
 *
 * Options
 *   --download full|update   télécharge le dernier fichier (env KBO_USER / KBO_PASSWORD), puis le supprime
 *   --region belgium|brussels|wallonia|flanders   périmètre par siège social (défaut : belgium)
 *   --zip 1000-1299,1300-1499 plages de codes postaux (remplace --region)
 *   --migrate                applique migrations/003_company_registry.sql avant l'import
 *   --rebuild-indexes        (fichier Full) supprime puis recrée les index de recherche : import plus rapide
 *   --keep-missing           (fichier Full) ne supprime pas les entreprises absentes du fichier
 *   --batch 2000             lignes par requête
 *   --dry-run                lit le fichier et affiche les chiffres, sans base
 *   --yes                    écrit réellement dans la base cible
 */
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Pool } from 'pg';
import {
  KBO_REGIONS,
  KBO_SOURCE,
  mergeKboUpdate,
  parseZipRanges,
  readKboFull,
  readKboMeta,
  readKboUpdate,
  readLegalForms,
  type ExistingRegistryRow,
  type KboScope,
} from '../src/services/company-registry/kbo';
import { downloadKboFile, kboSession } from '../src/services/company-registry/kbo-download';
import { deleteRegistryRows, upsertRegistryRows } from '../src/services/company-registry/sources';

function args(argv: string[]) {
  const flags: Record<string, string | true> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--') && !['dry-run', 'yes', 'migrate', 'rebuild-indexes', 'keep-missing'].includes(key)) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

const log = (m: string) => console.log(`[kbo] ${m}`);

/** Retries a batch after a dropped connection (Neon compute restart, network): upserts are idempotent. */
async function withRetry<T>(fn: () => Promise<T>, tries = 6): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = (e as Error).message || '';
      const transient = /terminated|ECONNRESET|ETIMEDOUT|timeout|Connection|57P01|server closed/i.test(msg);
      if (!transient || i >= tries) throw e;
      log(`connexion perdue (${msg}) — nouvel essai ${i}/${tries - 1}`);
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}

function targetUrl(flags: Record<string, string | true>): string | null {
  if (typeof flags['target-env'] === 'string') {
    const v = process.env[flags['target-env']];
    if (!v) throw new Error(`La variable ${flags['target-env']} est vide.`);
    return v;
  }
  if (typeof flags.target === 'string') return flags.target;
  return null;
}

/** Host and database only — never the password. */
function describeTarget(url: string) {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return '(URL illisible)';
  }
}

async function main() {
  const { flags, positional } = args(process.argv.slice(2));
  const dryRun = flags['dry-run'] === true;
  const scope: KboScope = {};
  if (typeof flags.zip === 'string') scope.zips = parseZipRanges(flags.zip);
  else if (typeof flags.region === 'string') {
    if (!(flags.region in KBO_REGIONS)) throw new Error(`Région inconnue : ${flags.region}`);
    scope.zips = KBO_REGIONS[flags.region];
  }
  const batch = Math.max(100, Number(flags.batch) || 2000);

  let source = positional[0];
  let downloaded: string | null = null;
  if (typeof flags.download === 'string') {
    const user = process.env.KBO_USER;
    const password = process.env.KBO_PASSWORD;
    if (!user || !password) throw new Error('KBO_USER et KBO_PASSWORD sont requis pour --download.');
    const want = flags.download === 'update' ? 'Update' : 'Full';
    const { cookie, files } = await kboSession(user, password);
    const file = files.filter((f) => f.type === want).pop();
    if (!file) throw new Error(`Aucun fichier ${want} disponible.`);
    log(`téléchargement de ${file.name}…`);
    downloaded = await downloadKboFile(cookie, file);
    source = downloaded;
  }
  if (!source) throw new Error('Indiquez le fichier zip (ou dossier) KBO, ou --download full|update.');

  try {
    const meta = await readKboMeta(source);
    log(`extrait n° ${meta.extractNumber} (${meta.extractType}), données du ${meta.snapshotDate}`);
    const isUpdate = meta.extractType === 'update';

    const url = dryRun ? null : targetUrl(flags);
    if (!dryRun && !url) throw new Error('Base cible obligatoire : --target-env NOM_DE_VARIABLE (ou --target <url>).');
    if (!dryRun && flags.yes !== true) {
      log(`base cible : ${describeTarget(url!)} — relancez avec --yes pour écrire.`);
      return;
    }
    const pool = url ? new Pool({ connectionString: url, ssl: { rejectUnauthorized: true }, max: 3 }) : null;
    pool?.on('error', (e) => log(`connexion inactive fermée : ${e.message}`));

    try {
      if (pool && flags.migrate === true) {
        const sql = readFileSync(join(dirname(__dirname), 'migrations', '003_company_registry.sql'), 'utf8');
        await pool.query(sql);
        log('migration 003 appliquée');
      }
      if (pool) log(`base cible : ${describeTarget(url!)}`);

      if (!isUpdate) {
        const t0 = Date.now();
        const { rows, stats } = await readKboFull(source, scope, log);
        log(`lecture : ${JSON.stringify(stats)} en ${((Date.now() - t0) / 1000).toFixed(0)} s`);
        if (!pool) return;

        if (flags['rebuild-indexes'] === true) {
          await pool.query('DROP INDEX IF EXISTS company_registry_name_trgm_idx');
          await pool.query('DROP INDEX IF EXISTS company_registry_country_name_idx');
          log('index de recherche supprimés le temps de l’import');
        }
        const t1 = Date.now();
        let done = 0;
        const chunks: typeof rows[] = [];
        for (let i = 0; i < rows.length; i += batch) chunks.push(rows.slice(i, i + batch));
        // Three batches in flight: the network round-trip dominates.
        let next = 0;
        const worker = async () => {
          while (next < chunks.length) {
            const c = chunks[next++];
            const before = done;
            // Read `done` only after the await: `done += await …` would lose concurrent updates.
            const n = await withRetry(() => upsertRegistryRows(pool, c));
            done += n;
            if (Math.floor(done / 100_000) > Math.floor(before / 100_000)) log(`${done} / ${rows.length}`);
          }
        };
        await Promise.all([worker(), worker(), worker()]);
        log(`${done} lignes écrites en ${((Date.now() - t1) / 1000).toFixed(0)} s`);

        if (flags['keep-missing'] !== true && meta.snapshotDate) {
          const r = await pool.query(
            `DELETE FROM company_registry WHERE country = 'BE' AND source = $1
               AND (source_updated_at IS NULL OR source_updated_at < $2::date)`,
            [KBO_SOURCE, meta.snapshotDate],
          );
          log(`${r.rowCount} entreprises absentes du fichier supprimées`);
        }
        if (flags['rebuild-indexes'] === true) {
          const t2 = Date.now();
          await pool.query('SET maintenance_work_mem = \'512MB\'').catch(() => undefined);
          await pool.query('CREATE INDEX IF NOT EXISTS company_registry_name_trgm_idx ON company_registry USING gin (name_norm gin_trgm_ops)');
          await pool.query('CREATE INDEX IF NOT EXISTS company_registry_country_name_idx ON company_registry (country, name_norm)');
          log(`index recréés en ${((Date.now() - t2) / 1000).toFixed(0)} s`);
        }
        await pool.query('ANALYZE company_registry');
      } else {
        const plan = await readKboUpdate(source, scope);
        log(`mise à jour : ${plan.changes.size} entreprises modifiées, ${plan.deletes.length} à retirer`);
        const legalForms = await readLegalForms(source);
        const existing = new Map<string, ExistingRegistryRow>();
        if (pool) {
          const ids = [...plan.changes.keys()];
          for (let i = 0; i < ids.length; i += 5000) {
            const r = await pool.query(
              `SELECT registry_id, name, alt_names, legal_form, city, postal_code, started_on
                 FROM company_registry WHERE country = 'BE' AND source = $1 AND registry_id = ANY($2::text[])`,
              [KBO_SOURCE, ids.slice(i, i + 5000)],
            );
            for (const row of r.rows) existing.set(row.registry_id, row);
          }
        }
        const merged = mergeKboUpdate(plan, existing, legalForms, scope);
        log(`à écrire : ${merged.upserts.length}, à supprimer : ${merged.deletes.length}, ignorées : ${merged.skipped}`);
        if (!pool) return;
        let written = 0;
        for (let i = 0; i < merged.upserts.length; i += batch) written += await withRetry(() => upsertRegistryRows(pool, merged.upserts.slice(i, i + batch)));
        const removed = await deleteRegistryRows(pool, 'BE', KBO_SOURCE, merged.deletes);
        log(`${written} lignes écrites, ${removed} supprimées`);
      }
      if (pool) {
        const r = await pool.query(
          `SELECT count(*)::int AS n, max(source_updated_at)::text AS d FROM company_registry WHERE country = 'BE' AND source = $1`,
          [KBO_SOURCE],
        );
        log(`company_registry BE/KBO : ${r.rows[0].n} lignes, données du ${r.rows[0].d}`);
      }
    } finally {
      await pool?.end();
    }
  } finally {
    if (downloaded) rmSync(dirname(downloaded), { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`[kbo] ERREUR : ${e.message}`);
  process.exit(1);
});
