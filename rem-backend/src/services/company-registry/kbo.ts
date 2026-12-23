/**
 * BCE / KBO Open Data (Belgian company register, SPF Économie) → company_registry rows.
 *
 * Input: the official zip (KboOpenData_<n>_<yyyy>_<mm>_<dd>_Full.zip or …_Update.zip) or a folder
 * holding its CSV files. CSV, comma separated, values in double quotes, dates dd-mm-yyyy.
 * The zip is never unpacked on disk: each CSV is streamed with `unzip -p` (macOS/Linux).
 *
 * Licence (Licence Open Data BCE, conditions d'utilisation):
 *  - art. 2.2: every record about a natural-person entity is personal data → ONLY legal persons
 *    (TypeOfEnterprise = 2) are ever kept, whatever the scope;
 *  - art. 2.8: the source and its update date must be shown → source_updated_at = SnapshotDate.
 */
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { RegistryRow } from './sources';

export const KBO_SOURCE = 'KBO';

/* ── CSV ── */

/** One CSV line → values. Handles quotes, commas inside quotes and doubled quotes (""). */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else if (ch !== '\r') cur += ch;
  }
  out.push(cur);
  return out;
}

/** "30-11-2026" → "2026-11-30"; null when it is not a dd-mm-yyyy date. */
export function kboDate(value: string | null | undefined): string | null {
  const m = value?.trim().match(/^(\d{2})-(\d{2})-(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

export const isEnterpriseNumber = (n: string) => /^\d{4}\.\d{3}\.\d{3}$/.test(n);

function openCsv(source: string, file: string): Readable | null {
  if (statSync(source).isDirectory()) {
    const p = join(source, file);
    return existsSync(p) ? createReadStream(p) : null;
  }
  const child = spawn('unzip', ['-p', source, file], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => (err += String(d)));
  child.on('close', (code) => {
    // unzip exits 11 when the file is not in the archive: treated as an empty file.
    if (code && code !== 0 && code !== 11) child.stdout.destroy(new Error(`unzip ${file}: ${err.trim() || `exit ${code}`}`));
  });
  return child.stdout;
}

/** Calls onRow for each data line as {header: value}. `prefilter` skips lines cheaply before parsing. */
export async function eachCsvRow(
  source: string,
  file: string,
  onRow: (r: Record<string, string>) => void,
  prefilter?: (line: string) => boolean,
): Promise<void> {
  const input = openCsv(source, file);
  if (!input) return;
  const rl = createInterface({ input, crlfDelay: Infinity });
  let header: string[] | null = null;
  for await (const raw of rl) {
    if (!header) {
      header = parseCsvLine(raw.replace(/^\uFEFF/, ''));
      continue;
    }
    if (!raw || (prefilter && !prefilter(raw))) continue;
    const v = parseCsvLine(raw);
    const r: Record<string, string> = {};
    for (let i = 0; i < header.length; i++) r[header[i]] = v[i] ?? '';
    onRow(r);
  }
}

/** First quoted field of a line ("0123.456.789",...) without parsing the rest. */
const firstField = (line: string) => {
  const end = line.indexOf('"', 1);
  return line.charCodeAt(0) === 34 && end > 0 ? line.slice(1, end) : parseCsvLine(line)[0];
};

/* ── Scope ── */

/**
 * What is kept. Legal persons only is NOT optional (licence art. 2.2).
 * Default: every active legal person in a normal situation (≈ 1.14 million in Dec 2026).
 */
export interface KboScope {
  /** Belgian postal-code ranges of the registered seat; empty = whole country (and foreign seats). */
  zips?: Array<[number, number]>;
  /** Juridical situations kept; default ['000'] = situation normale (no bankruptcy, liquidation…). */
  situations?: string[];
}

export const KBO_REGIONS: Record<string, Array<[number, number]>> = {
  belgium: [],
  brussels: [[1000, 1299]],
  wallonia: [[1300, 1499], [4000, 7999]],
  flanders: [[1500, 3999], [8000, 9999]],
};

/** "1000-1299,1300-1499" → ranges. */
export function parseZipRanges(value: string): Array<[number, number]> {
  return value
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const [a, b] = p.split('-').map((x) => Number(x.trim()));
      if (!Number.isInteger(a) || (b !== undefined && !Number.isInteger(b))) throw new Error(`Plage de codes postaux invalide : ${p}`);
      return [a, b ?? a] as [number, number];
    });
}

const inZips = (zip: string | null, zips: Array<[number, number]>) => {
  if (!zips.length) return true;
  const n = Number(zip);
  return Number.isInteger(n) && zips.some(([a, b]) => n >= a && n <= b);
};

/* ── Names, legal forms ── */

/** Usual French abbreviations; other forms use the official French description of code.csv. */
const LEGAL_FORM_ABBR: Record<string, string> = {
  '006': 'SCRI', '008': 'SCRL', '010': 'SPRLU', '011': 'SNC', '012': 'SCS', '013': 'SCA', '014': 'SA',
  '015': 'SPRL', '016': 'SC', '017': 'ASBL', '026': 'Fondation privée', '027': 'SE', '029': 'FUP',
  '060': 'GIE', '065': 'GEIE', '070': 'ACP', '125': 'AISBL', '610': 'SRL', '612': 'SComm', '706': 'SC',
  '114': 'SA de droit public', '117': 'ASBL de droit public', '411': 'Commune', '414': 'Intercommunale',
};

export function legalFormLabel(code: string, descriptions: Map<string, string>): string | null {
  if (!code) return null;
  return LEGAL_FORM_ABBR[code] ?? descriptions.get(code) ?? null;
}

interface Denomination { language: string; type: string; value: string }

/** Language preference for the displayed name: French, Dutch, German, English, unknown. */
const LANG_ORDER = ['1', '2', '3', '4', '0'];
const MAX_ALT_NAMES = 6;

/** Main name = legal denomination (001), French first; others (other languages, 002, 003) = alt names. */
export function pickNames(list: Denomination[]): { name: string | null; altNames: string[] } {
  const rank = (d: Denomination) => {
    const t = d.type === '001' ? 0 : d.type === '003' ? 1 : d.type === '002' ? 2 : 3;
    const l = LANG_ORDER.indexOf(d.language);
    return t * 10 + (l < 0 ? 9 : l);
  };
  const sorted = list.filter((d) => d.value.trim()).sort((a, b) => rank(a) - rank(b));
  if (!sorted.length) return { name: null, altNames: [] };
  const name = sorted[0].value.trim();
  const altNames: string[] = [];
  const seen = new Set([name.toLowerCase()]);
  for (const d of sorted.slice(1)) {
    const v = d.value.trim();
    if (seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    altNames.push(v);
    if (altNames.length >= MAX_ALT_NAMES) break;
  }
  return { name, altNames };
}

/* ── Reading an extract ── */

export interface KboMeta { snapshotDate: string | null; extractNumber: string | null; extractType: string | null }

export async function readKboMeta(source: string): Promise<KboMeta> {
  const m: Record<string, string> = {};
  await eachCsvRow(source, 'meta.csv', (r) => (m[r.Variable] = r.Value));
  return { snapshotDate: kboDate(m.SnapshotDate), extractNumber: m.ExtractNumber ?? null, extractType: m.ExtractType ?? null };
}

async function readLegalForms(source: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  await eachCsvRow(
    source,
    'code.csv',
    (r) => {
      if (r.Category === 'JuridicalForm' && r.Language === 'FR') out.set(r.Code, r.Description.trim());
    },
    (line) => line.startsWith('"JuridicalForm"'),
  );
  return out;
}

interface EntState { jf: string; start: string | null; situation: string; denoms: Denomination[]; zip: string | null; city: string | null }

export interface KboReadStats {
  enterprises: number;
  skippedNaturalPersons: number;
  skippedSituation: number;
  outsideScope: number;
  noName: number;
  kept: number;
}

function toRow(num: string, e: EntState, legalForms: Map<string, string>, snapshot: string | null): RegistryRow | null {
  const { name, altNames } = pickNames(e.denoms);
  if (!name) return null;
  return {
    country: 'BE',
    source: KBO_SOURCE,
    registryId: num,
    name,
    altNames,
    legalForm: legalFormLabel(e.jf, legalForms),
    city: e.city,
    postalCode: e.zip,
    status: 'active',
    startedOn: e.start,
    sourceUpdatedAt: snapshot,
  };
}

function seatAddress(r: Record<string, string>): { zip: string | null; city: string | null } {
  return {
    zip: r.Zipcode?.trim() || null,
    city: (r.MunicipalityFR || r.MunicipalityNL || '').trim() || null,
  };
}

/**
 * Reads a FULL extract and returns the rows of the scope. Three streaming passes
 * (enterprise.csv, denomination.csv, address.csv); about 1.2 GB of RAM for the whole country.
 */
export async function readKboFull(source: string, scope: KboScope = {}, log: (m: string) => void = () => {}) {
  const meta = await readKboMeta(source);
  const legalForms = await readLegalForms(source);
  const situations = new Set(scope.situations?.length ? scope.situations : ['000']);
  const zips = scope.zips ?? [];
  const stats: KboReadStats = { enterprises: 0, skippedNaturalPersons: 0, skippedSituation: 0, outsideScope: 0, noName: 0, kept: 0 };
  const ents = new Map<string, EntState>();

  await eachCsvRow(source, 'enterprise.csv', (r) => {
    stats.enterprises++;
    if (r.TypeOfEnterprise !== '2') return void stats.skippedNaturalPersons++;
    if (!situations.has(r.JuridicalSituation)) return void stats.skippedSituation++;
    ents.set(r.EnterpriseNumber, { jf: r.JuridicalForm, start: kboDate(r.StartDate), situation: r.JuridicalSituation, denoms: [], zip: null, city: null });
  });
  log(`enterprise.csv : ${stats.enterprises} entités, ${ents.size} personnes morales retenues`);

  await eachCsvRow(
    source,
    'denomination.csv',
    (r) => {
      ents.get(r.EntityNumber)?.denoms.push({ language: r.Language, type: r.TypeOfDenomination, value: r.Denomination });
    },
    (line) => ents.has(firstField(line)),
  );
  log('denomination.csv : lu');

  await eachCsvRow(
    source,
    'address.csv',
    (r) => {
      if (r.TypeOfAddress !== 'REGO') return;
      const e = ents.get(r.EntityNumber);
      if (e) Object.assign(e, seatAddress(r));
    },
    (line) => line.includes('"REGO"') && ents.has(firstField(line)),
  );
  log('address.csv : lu');

  const rows: RegistryRow[] = [];
  for (const [num, e] of ents) {
    if (!inZips(e.zip, zips)) {
      stats.outsideScope++;
      continue;
    }
    const row = toRow(num, e, legalForms, meta.snapshotDate);
    if (!row) {
      stats.noName++;
      continue;
    }
    rows.push(row);
  }
  ents.clear();
  stats.kept = rows.length;
  return { meta, rows, stats };
}

/* ── Daily update extract ── */

export interface KboUpdatePlan {
  meta: KboMeta;
  /** Enterprises that left the register or the scope: delete them. */
  deletes: string[];
  /** Changes per enterprise; fields absent = unchanged (merge with the existing row). */
  changes: Map<string, KboChange>;
}

export interface KboChange {
  enterprise?: { jf: string; start: string | null; keep: boolean };
  /** Present when the denominations of the entity were replaced (possibly by none). */
  denoms?: Denomination[];
  /** Present when the addresses were replaced: the new registered seat, or null. */
  seat?: { zip: string | null; city: string | null } | null;
}

/**
 * Reads an UPDATE extract (…_delete.csv / …_insert.csv). In the KBO format a changed entity is
 * listed in <file>_delete.csv (all its rows go) and its current rows are in <file>_insert.csv.
 */
export async function readKboUpdate(source: string, scope: KboScope = {}): Promise<KboUpdatePlan> {
  const meta = await readKboMeta(source);
  const situations = new Set(scope.situations?.length ? scope.situations : ['000']);
  const changes = new Map<string, KboChange>();
  const ch = (n: string) => {
    let c = changes.get(n);
    if (!c) changes.set(n, (c = {}));
    return c;
  };
  const deletedEnterprises = new Set<string>();

  await eachCsvRow(source, 'enterprise_delete.csv', (r) => deletedEnterprises.add(r.EnterpriseNumber));
  await eachCsvRow(source, 'enterprise_insert.csv', (r) => {
    deletedEnterprises.delete(r.EnterpriseNumber);
    const keep = r.TypeOfEnterprise === '2' && situations.has(r.JuridicalSituation);
    ch(r.EnterpriseNumber).enterprise = { jf: r.JuridicalForm, start: kboDate(r.StartDate), keep };
  });
  await eachCsvRow(source, 'denomination_delete.csv', (r) => {
    if (isEnterpriseNumber(r.EntityNumber)) ch(r.EntityNumber).denoms = [];
  });
  await eachCsvRow(source, 'denomination_insert.csv', (r) => {
    if (!isEnterpriseNumber(r.EntityNumber)) return;
    const c = ch(r.EntityNumber);
    (c.denoms ??= []).push({ language: r.Language, type: r.TypeOfDenomination, value: r.Denomination });
  });
  await eachCsvRow(source, 'address_delete.csv', (r) => {
    if (isEnterpriseNumber(r.EntityNumber)) ch(r.EntityNumber).seat = null;
  });
  await eachCsvRow(source, 'address_insert.csv', (r) => {
    if (!isEnterpriseNumber(r.EntityNumber) || r.TypeOfAddress !== 'REGO') return;
    ch(r.EntityNumber).seat = seatAddress(r);
  });

  const deletes = new Set(deletedEnterprises);
  for (const [n, c] of changes) {
    if (deletes.has(n)) changes.delete(n);
    else if (c.enterprise && !c.enterprise.keep) {
      deletes.add(n);
      changes.delete(n);
    }
  }
  return { meta, deletes: [...deletes], changes };
}

export interface ExistingRegistryRow {
  registry_id: string;
  name: string;
  alt_names: string[] | null;
  legal_form: string | null;
  city: string | null;
  postal_code: string | null;
  started_on: string | Date | null;
}

/**
 * Merges an update with what is already stored. Returns the rows to upsert and the ids to delete
 * (moved out of the postal-code scope, or left without any name). An enterprise not stored yet and
 * without its enterprise_insert row is skipped (its legal form and status are unknown).
 */
export function mergeKboUpdate(
  plan: KboUpdatePlan,
  existing: Map<string, ExistingRegistryRow>,
  legalForms: Map<string, string>,
  scope: KboScope = {},
): { upserts: RegistryRow[]; deletes: string[]; skipped: number } {
  const zips = scope.zips ?? [];
  const upserts: RegistryRow[] = [];
  const deletes = [...plan.deletes];
  let skipped = 0;
  const iso = (d: string | Date | null) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ? String(d).slice(0, 10) : null);

  for (const [num, c] of plan.changes) {
    const old = existing.get(num);
    if (!old && !c.enterprise) {
      skipped++;
      continue;
    }
    let name = old?.name ?? null;
    let altNames = old?.alt_names ?? [];
    if (c.denoms) {
      const picked = pickNames(c.denoms);
      name = picked.name;
      altNames = picked.altNames;
    }
    const seat = c.seat === undefined ? { zip: old?.postal_code ?? null, city: old?.city ?? null } : c.seat ?? { zip: null, city: null };
    if (!name || !inZips(seat.zip, zips)) {
      if (old) deletes.push(num);
      else skipped++;
      continue;
    }
    upserts.push({
      country: 'BE',
      source: KBO_SOURCE,
      registryId: num,
      name,
      altNames,
      legalForm: c.enterprise ? legalFormLabel(c.enterprise.jf, legalForms) : old?.legal_form ?? null,
      city: seat.city,
      postalCode: seat.zip,
      status: 'active',
      startedOn: c.enterprise ? c.enterprise.start : iso(old?.started_on ?? null),
      sourceUpdatedAt: plan.meta.snapshotDate,
    });
  }
  return { upserts, deletes, skipped };
}

export { readLegalForms };
