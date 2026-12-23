/**
 * Latence de suggestCompanies() contre une base réelle (lecture seule).
 *   DATABASE_URL=… npx ts-node --transpile-only scripts/bench-suggestions.ts
 * Affiche, par requête, le temps aller-retour (réseau compris) sur 5 essais après un premier appel à chaud.
 */
import { db } from '../src/config/db';
import { suggestCompanies } from '../src/services/company-registry/suggest';

const QUERIES: Array<['BE' | 'CD', string]> = [
  ['BE', 'bo'], ['BE', 'boulang'], ['BE', 'immo'], ['BE', 'construct'], ['BE', 'societe generale'],
  ['BE', 'colruyt'], ['BE', 'delhaize'], ['BE', 'garage du centre'], ['BE', 'consult'], ['BE', 'anheuser'],
  ['BE', 'xyzqw'], ['CD', 'marsav'], ['CD', 'energ'],
];

async function main() {
  await suggestCompanies('BE', 'warmup');
  for (const [c, q] of QUERIES) {
    const times: number[] = [];
    let first: string[] = [];
    for (let i = 0; i < 5; i++) {
      const t = process.hrtime.bigint();
      const r = await suggestCompanies(c, q);
      times.push(Number(process.hrtime.bigint() - t) / 1e6);
      if (i === 0) first = r.slice(0, 3).map((s) => `${s.name}${s.city ? ` (${s.city})` : ''}`);
    }
    times.sort((a, b) => a - b);
    console.log(`${c} "${q}" médiane ${times[2].toFixed(0)} ms, max ${times[4].toFixed(0)} ms → ${first.join(' | ')}`);
  }
  await db.end();
}
main();
