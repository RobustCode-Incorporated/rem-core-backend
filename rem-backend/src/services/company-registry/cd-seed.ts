/**
 * RDC: no official, re-usable company register with an API exists today (see docs/COMPANY-REGISTRY.md).
 * Until the GUCE / RCCM grants a feed, a small seed comes from an official public list of the
 * DGI (legal persons only: name, NIF, city). Implemented as a RegistrySource so an official feed
 * can replace it later without touching the suggestions endpoint.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCsvLine } from './kbo';
import type { RegistryRow, RegistrySource } from './sources';

export const CD_DGI_SFE_FILE = join(__dirname, '..', '..', '..', 'data', 'registry', 'cd-dgi-sfe-2026-10-22.csv');

export function parseCdSeed(csv: string, source = 'DGI-SFE', sourceUpdatedAt = '2026-10-22'): RegistryRow[] {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim());
  const header = parseCsvLine(lines.shift() ?? '');
  const idx = (k: string) => header.indexOf(k);
  const rows: RegistryRow[] = [];
  for (const line of lines) {
    const v = parseCsvLine(line);
    const name = v[idx('name')]?.trim();
    const nif = v[idx('nif')]?.trim();
    if (!name || !nif) continue;
    rows.push({
      country: 'CD',
      source,
      registryId: nif,
      name,
      legalForm: v[idx('legal_form')]?.trim() || null,
      city: v[idx('city')]?.trim() || null,
      status: 'active',
      sourceUpdatedAt,
    });
  }
  return rows;
}

export const cdDgiSfeSource: RegistrySource = {
  code: 'DGI-SFE',
  country: 'CD',
  attribution: 'DGI (RDC) — Liste des SFE homologués et DEF agréés au 22 octobre 2026',
  async *rows() {
    for (const r of parseCdSeed(readFileSync(CD_DGI_SFE_FILE, 'utf8'))) yield r;
  },
};
