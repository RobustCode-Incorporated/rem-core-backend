/**
 * Archive of a company for the operator of REM, for instance when a closed company or the tax authority asks for it.
 *   npm run fiscal:archive -- <company id> <from: 2026-01-01> <to: 2026-12-31> [folder]
 * It uses DATABASE_URL, and the delivery is written in the log of the company, like a download from the screen.
 */
import { writeFileSync } from 'fs';
import path from 'path';
import { db } from '../config/db';
import { buildArchive, logArchive } from '../services/fiscalRecords.service';

(async () => {
  const [companyId, from, to, folder = '.'] = process.argv.slice(2);
  if (!companyId || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new Error('Usage : <entreprise> <du AAAA-MM-JJ> <au AAAA-MM-JJ> [dossier]');
  const file = await buildArchive(companyId, from, to);
  if (!file) throw new Error('Entreprise introuvable.');
  await logArchive(companyId, file, from, to);
  const target = path.join(folder, file.name);
  writeFileSync(target, file.data, { flag: 'wx' });
  console.log(`${target}\nSHA-256 ${file.sha256}`);
})()
  .catch((error) => { console.error(error.message); process.exitCode = 1; })
  .finally(() => db.end());
