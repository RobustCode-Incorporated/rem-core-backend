/**
 * Seed RDC → company_registry (source DGI-SFE). Voir docs/COMPANY-REGISTRY.md.
 *   npx ts-node --transpile-only scripts/seed-cd.ts --target-env TARGET_DATABASE_URL [--yes]
 * Idempotent (upsert). La base cible est toujours explicite ; rien n'est écrit sans --yes.
 */
import { Pool } from 'pg';
import { cdDgiSfeSource } from '../src/services/company-registry/cd-seed';
import { upsertRegistryRows, type RegistryRow } from '../src/services/company-registry/sources';

async function main() {
  const argv = process.argv.slice(2);
  const envName = argv[argv.indexOf('--target-env') + 1];
  const url = argv.includes('--target-env') ? process.env[envName] : undefined;
  const rows: RegistryRow[] = [];
  for await (const r of cdDgiSfeSource.rows()) rows.push(r);
  console.log(`[seed-cd] ${rows.length} entreprises (${cdDgiSfeSource.attribution})`);
  if (!url) throw new Error('Base cible obligatoire : --target-env NOM_DE_VARIABLE');
  const host = new URL(url).hostname;
  if (!argv.includes('--yes')) {
    console.log(`[seed-cd] base cible : ${host} — relancez avec --yes pour écrire.`);
    return;
  }
  const pool = new Pool({ connectionString: url, ssl: { rejectUnauthorized: true }, max: 1 });
  try {
    const n = await upsertRegistryRows(pool, rows);
    console.log(`[seed-cd] ${n} lignes écrites sur ${host}`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(`[seed-cd] ERREUR : ${e.message}`);
  process.exit(1);
});
