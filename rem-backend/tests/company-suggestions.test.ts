// GET /api/company-suggestions — validation, ranking, country filter, rate limit, REM flag.
import request from 'supertest';
import express from 'express';
import { db } from '../src/config/db';
import { companySuggestionsRouter, suggestionsRateLimit } from '../src/routes/company-suggestions.routes';
import { readRegistryRef } from '../src/services/company-registry/link';

jest.mock('../src/config/db', () => ({
  db: { query: jest.fn(), connect: jest.fn(), end: jest.fn() },
}));
const mockedQuery = jest.mocked(db.query);

const app = express();
app.set('trust proxy', 1);
app.use('/api/company-suggestions', companySuggestionsRouter);

const row = (o: object) => ({
  name: 'X', registry_id: '0100.000.001', legal_form: 'SRL', city: 'Bruxelles', postal_code: '1000',
  country: 'BE', source: 'KBO', source_updated_at: new Date('2026-12-02T00:00:00Z'), grp: 1, score: 1, ...o,
});

beforeEach(() => {
  mockedQuery.mockReset();
  suggestionsRateLimit.reset();
  delete process.env.COMPANY_SUGGESTIONS_FROM_REM;
  delete process.env.COMPANY_SUGGESTIONS_RATE_PER_MIN;
});

describe('validation', () => {
  it.each([
    ['country manquant', '?q=boul'],
    ['pays non pris en charge', '?country=FR&q=boul'],
    ['moins de 2 caractères', '?country=BE&q=b'],
    ['recherche trop longue', `?country=BE&q=${'a'.repeat(81)}`],
  ])('refuse : %s', async (_label, qs) => {
    const res = await request(app).get(`/api/company-suggestions${qs}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(mockedQuery).not.toHaveBeenCalled();
  });

  it('ne cherche rien si la saisie normalisée est trop courte (ponctuation)', async () => {
    const res = await request(app).get('/api/company-suggestions?country=BE&q=..');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(mockedQuery).not.toHaveBeenCalled();
  });
});

describe('recherche', () => {
  it('normalise la saisie, filtre par pays et renvoie les champs publics avec un cache court', async () => {
    mockedQuery.mockResolvedValueOnce({ rows: [row({ name: 'Boulangerie Ançienne' })] } as any);
    const res = await request(app).get('/api/company-suggestions?country=be&q=Boulangerie%20%C3%80n');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=60, s-maxage=300');
    expect(res.body).toEqual([
      { name: 'Boulangerie Ançienne', registryId: '0100.000.001', legalForm: 'SRL', city: 'Bruxelles', postalCode: '1000', country: 'BE', source: 'KBO', sourceUpdatedAt: '2026-12-02' },
    ]);
    const [sql, params] = mockedQuery.mock.calls[0];
    expect(params).toEqual(['BE', 'boulangerie an%', 8, 'boulangerie an']);
    expect(sql).toMatch(/country = \$1 AND name_norm LIKE \$2/);
    expect(sql).toMatch(/\$4 <% name_norm AND country = \$1/);
    // Trigrammes seulement si moins de 8 noms commencent par la saisie (coût borné).
    expect(sql).toMatch(/\(SELECT count\(\*\) FROM prefix\) < \$3/);
    expect(sql).toMatch(/ORDER BY name_norm\s+LIMIT 64/);
    // "Commence par" avant "ressemble à".
    expect(sql).toMatch(/ORDER BY grp, score DESC/);
  });

  it('avec 2 caractères : seulement « commence par » (pas de trigrammes)', async () => {
    mockedQuery.mockResolvedValueOnce({ rows: [] } as any);
    await request(app).get('/api/company-suggestions?country=CD&q=ma');
    const [sql, params] = mockedQuery.mock.calls[0];
    expect(params).toEqual(['CD', 'ma%', 8]);
    expect(sql).not.toMatch(/<%/);
  });

  it('garde l’ordre de la base, retire les doublons et plafonne à 8', async () => {
    const rows = [
      row({ name: 'Boul A', registry_id: '1', grp: 1 }),
      row({ name: 'Boul B', registry_id: '2', grp: 1 }),
      ...Array.from({ length: 9 }, (_, i) => row({ name: `Fuzzy ${i}`, registry_id: String(i + 1), grp: 2, score: 0.9 - i / 100 })),
    ];
    mockedQuery.mockResolvedValueOnce({ rows } as any);
    const res = await request(app).get('/api/company-suggestions?country=BE&q=boul');
    expect(res.body).toHaveLength(8);
    expect(res.body.slice(0, 2).map((s: any) => s.name)).toEqual(['Boul A', 'Boul B']);
    // Les numéros 1 et 2 déjà vus en « commence par » ne reviennent pas.
    expect(res.body.map((s: any) => s.registryId)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
  });

  it('erreur base → 500 sans détail', async () => {
    mockedQuery.mockRejectedValueOnce(new Error('connection refused'));
    const res = await request(app).get('/api/company-suggestions?country=BE&q=boul');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/connection/);
  });
});

describe('entreprises déjà créées dans REM (drapeau)', () => {
  it('désactivé par défaut : la table companies n’est jamais lue', async () => {
    mockedQuery.mockResolvedValueOnce({ rows: [] } as any);
    await request(app).get('/api/company-suggestions?country=CD&q=kin');
    expect(mockedQuery).toHaveBeenCalledTimes(1);
    expect(mockedQuery.mock.calls[0][0]).not.toMatch(/FROM companies/);
  });

  it('activé : complète avec les noms seuls, du même pays, sans doublon', async () => {
    process.env.COMPANY_SUGGESTIONS_FROM_REM = 'true';
    mockedQuery
      .mockResolvedValueOnce({ rows: [row({ name: 'Kin Trading SARL', registry_id: 'A1', country: 'CD', source: 'DGI-SFE' })] } as any)
      .mockResolvedValueOnce({ rows: [{ name: 'KIN TRADING SARL' }, { name: 'Kin Boutique' }] } as any);
    const res = await request(app).get('/api/company-suggestions?country=CD&q=kin');
    expect(res.body.map((s: any) => [s.name, s.source])).toEqual([
      ['Kin Trading SARL', 'DGI-SFE'],
      ['Kin Boutique', 'REM'],
    ]);
    expect(res.body[1]).toMatchObject({ registryId: null, city: null, legalForm: null });
    const [sql, params] = mockedQuery.mock.calls[1];
    expect(sql).toMatch(/SELECT DISTINCT name FROM companies/);
    expect(params[0]).toContain('République Démocratique du Congo');
  });
});

describe('limite par IP', () => {
  it('répond 429 avec Retry-After au-delà du plafond', async () => {
    process.env.COMPANY_SUGGESTIONS_RATE_PER_MIN = '3';
    mockedQuery.mockResolvedValue({ rows: [] } as any);
    for (let i = 0; i < 3; i++) {
      const ok = await request(app).get('/api/company-suggestions?country=BE&q=boul').set('X-Forwarded-For', '203.0.113.7');
      expect(ok.status).toBe(200);
    }
    const res = await request(app).get('/api/company-suggestions?country=BE&q=boul').set('X-Forwarded-For', '203.0.113.7');
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    // Une autre IP n'est pas concernée.
    const other = await request(app).get('/api/company-suggestions?country=BE&q=boul').set('X-Forwarded-For', '203.0.113.8');
    expect(other.status).toBe(200);
  });
});

describe('n° de registre envoyé à l’inscription', () => {
  it('accepte un n° BCE ou un NIF, refuse le reste', () => {
    expect(readRegistryRef({ registryId: '0100.000.001', registrySource: 'kbo' })).toEqual({ registryId: '0100.000.001', registrySource: 'KBO' });
    expect(readRegistryRef({ registryId: 'A0700125U', registrySource: 'DGI-SFE' })).toEqual({ registryId: 'A0700125U', registrySource: 'DGI-SFE' });
    expect(readRegistryRef({ registryId: "1'; DROP", registrySource: 'KBO' })).toBeNull();
    expect(readRegistryRef({ registryId: 'x', registrySource: 'REM' })).toBeNull();
    expect(readRegistryRef({})).toBeNull();
  });
});
