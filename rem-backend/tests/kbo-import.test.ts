// BCE/KBO Open Data reader, on small fictitious files with the official CSV structure.
import { join } from 'path';
import {
  kboDate,
  mergeKboUpdate,
  parseCsvLine,
  parseZipRanges,
  pickNames,
  readKboFull,
  readKboUpdate,
  readLegalForms,
} from '../src/services/company-registry/kbo';
import { listKboFiles } from '../src/services/company-registry/kbo-download';
import { normalizeName, registryNameNorm } from '../src/services/company-registry/normalize';
import { upsertRegistryRows } from '../src/services/company-registry/sources';

const FULL = join(__dirname, 'fixtures', 'kbo-full');
const UPDATE = join(__dirname, 'fixtures', 'kbo-update');

describe('outils CSV / noms', () => {
  it('lit les guillemets doublés et les virgules entre guillemets', () => {
    expect(parseCsvLine('"a","b, c","d ""e""",,1')).toEqual(['a', 'b, c', 'd "e"', '', '1']);
  });
  it('convertit les dates jj-mm-aaaa', () => {
    expect(kboDate('09-08-1960')).toBe('1960-08-09');
    expect(kboDate('')).toBeNull();
  });
  it('normalise sans accents ni ponctuation', () => {
    expect(normalizeName('  Société Générale — S.A.  ')).toBe('societe generale s a');
    expect(normalizeName('Œuvre & Fils')).toBe('oeuvre fils');
    expect(registryNameNorm('Boulangerie Test', ['Le Pain d’Or', 'boulangerie test'])).toBe('boulangerie test le pain d or');
  });
  it('choisit la dénomination française comme nom principal', () => {
    const r = pickNames([
      { language: '2', type: '001', value: 'Bakkerij X' },
      { language: '1', type: '003', value: 'Pain X' },
      { language: '1', type: '001', value: 'Boulangerie X' },
    ]);
    expect(r).toEqual({ name: 'Boulangerie X', altNames: ['Bakkerij X', 'Pain X'] });
  });
  it('lit les plages de codes postaux', () => {
    expect(parseZipRanges('1000-1299, 4000')).toEqual([[1000, 1299], [4000, 4000]]);
    expect(() => parseZipRanges('abc')).toThrow();
  });
  it('repère les fichiers Full/Update sur la page du portail', () => {
    const files = listKboFiles('<a href="files/KboOpenData_0566_2026_12_06_Update.zip">x</a> <a href="files/KboOpenData_0563_2026_12_03_Full.zip">y</a>');
    expect(files.map((f) => [f.number, f.type, f.date])).toEqual([
      [563, 'Full', '2026-12-03'],
      [566, 'Update', '2026-12-06'],
    ]);
  });
});

describe('readKboFull', () => {
  it('garde uniquement les personnes morales en situation normale, avec le siège social', async () => {
    const { meta, rows, stats } = await readKboFull(FULL);
    expect(meta).toMatchObject({ snapshotDate: '2026-12-02', extractNumber: '563', extractType: 'full' });
    expect(stats).toMatchObject({ enterprises: 6, skippedNaturalPersons: 1, skippedSituation: 1, noName: 1, kept: 3 });
    const byId = Object.fromEntries(rows.map((r) => [r.registryId, r]));
    expect(byId['0100.000.003']).toBeUndefined(); // personne physique : jamais importée (licence art. 2.2)
    expect(byId['0100.000.004']).toBeUndefined(); // faillite
    expect(byId['0100.000.001']).toMatchObject({
      country: 'BE',
      source: 'KBO',
      name: 'Boulangerie Ançienne Test',
      altNames: ['Bakkerij Ançienne Test', 'Le Pain d\'Or'],
      legalForm: 'SRL',
      city: 'Bruxelles',
      postalCode: '1000',
      startedOn: '2020-02-01',
      sourceUpdatedAt: '2026-12-02',
    });
    expect(byId['0100.000.002']).toMatchObject({ name: 'Les Amis du Quartier, ASBL "Test"', legalForm: 'ASBL', city: 'Liège' });
    // Siège social (REGO) et non l'établissement (BAET); forme sans abréviation = libellé officiel.
    expect(byId['0100.000.005']).toMatchObject({ city: 'Gent', postalCode: '9000', legalForm: 'Société momentanée' });
  });

  it('limite le périmètre par codes postaux (ex. Bruxelles)', async () => {
    const { rows, stats } = await readKboFull(FULL, { zips: [[1000, 1299]] });
    expect(rows.map((r) => r.registryId)).toEqual(['0100.000.001']);
    expect(stats.outsideScope).toBe(3); // Liège, Gent, et 006 sans siège connu
  });
});

describe('readKboUpdate + mergeKboUpdate', () => {
  it('applique les changements quotidiens sur les lignes existantes', async () => {
    const plan = await readKboUpdate(UPDATE);
    expect(plan.meta.snapshotDate).toBe('2026-12-05');
    // 002 supprimée sans réinsertion ; 005 passée en situation non normale.
    expect(plan.deletes.sort()).toEqual(['0100.000.002', '0100.000.005']);

    const existing = new Map([
      ['0100.000.001', { registry_id: '0100.000.001', name: 'Boulangerie Ançienne Test', alt_names: ['Le Pain d\'Or'], legal_form: 'SRL', city: 'Bruxelles', postal_code: '1000', started_on: '2020-02-01' }],
      ['0100.000.006', { registry_id: '0100.000.006', name: 'Ancienne Adresse', alt_names: null, legal_form: 'SRL', city: 'Bruxelles', postal_code: '1000', started_on: new Date('2022-04-04T00:00:00Z') }],
    ]);
    const legalForms = await readLegalForms(UPDATE);
    const merged = mergeKboUpdate(plan, existing, legalForms);
    const byId = Object.fromEntries(merged.upserts.map((r) => [r.registryId, r]));
    expect(byId['0100.000.001']).toMatchObject({ name: 'Boulangerie Nouvelle Test', altNames: [], city: 'Bruxelles', sourceUpdatedAt: '2026-12-05' });
    expect(byId['0100.000.006']).toMatchObject({ name: 'Ancienne Adresse', city: 'Namur', postalCode: '5000', startedOn: '2022-04-04' });
    expect(byId['0100.000.007']).toMatchObject({ name: 'Nouvelle Société Test', legalForm: 'SRL', city: 'Woluwe-Saint-Lambert' });
    expect(merged.deletes.sort()).toEqual(['0100.000.002', '0100.000.005']);

    // Périmètre Bruxelles : 006 déménage à Namur → retirée.
    const brussels = mergeKboUpdate(plan, existing, legalForms, { zips: [[1000, 1299]] });
    expect(brussels.deletes).toContain('0100.000.006');
  });
});

describe('upsertRegistryRows', () => {
  it('écrit un lot en une requête idempotente (ON CONFLICT) sans doublon de clé', async () => {
    const query = jest.fn().mockResolvedValue({ rowCount: 2, rows: [] });
    const n = await upsertRegistryRows({ query } as any, [
      { country: 'BE', source: 'KBO', registryId: '0100.000.001', name: 'A', altNames: ['B'] },
      { country: 'BE', source: 'KBO', registryId: '0100.000.001', name: 'A bis' },
      { country: 'CD', source: 'DGI-SFE', registryId: 'A0700125U', name: 'Marsavco SA' },
    ]);
    expect(n).toBe(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(country, source, registry_id\) DO UPDATE/);
    expect(params[3]).toEqual(['A bis', 'Marsavco SA']);
    expect(params[4]).toEqual(['a bis', 'marsavco sa']);
  });
});

describe('seed RDC (liste DGI)', () => {
  it('lit la liste versionnée : personnes morales avec NIF, sans contact', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { cdDgiSfeSource } = require('../src/services/company-registry/cd-seed');
    const rows: any[] = [];
    for await (const r of cdDgiSfeSource.rows()) rows.push(r);
    expect(rows.length).toBeGreaterThan(40);
    expect(new Set(rows.map((r) => r.registryId)).size).toBe(rows.length);
    for (const r of rows) {
      expect(r).toMatchObject({ country: 'CD', source: 'DGI-SFE', sourceUpdatedAt: '2026-10-22' });
      expect(r.registryId).toMatch(/^[AB][0-9A-Z]{8,10}$/);
      expect(r.name).not.toMatch(/@|\+243|^ETS\b|ETABLISSEMENT/i);
    }
    expect(rows.find((r) => r.registryId === 'A0700125U')).toMatchObject({ name: 'MARSAVCO SA', legalForm: 'SA', city: 'Kinshasa' });
  });
});
