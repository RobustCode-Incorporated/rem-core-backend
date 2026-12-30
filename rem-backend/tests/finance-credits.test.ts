// REM Finance credits: who is metered, internal metering API (auth, consume,
// refund, welcome, expiry), the billing page routes, the FlexPaie settlement of a
// credit pack and the 402 on the REM Finance handoff.
//
// The database is an in-memory fake that understands the service's tagged
// statements (/* fc:… */). Transactions take a global lock from BEGIN to
// COMMIT/ROLLBACK, like the row lock (SELECT … FOR UPDATE) taken in Postgres,
// and ROLLBACK restores the state as it was at BEGIN.
import { once } from 'events';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../src/config/db';
import { billingRouter } from '../src/routes/billing.routes';
import { authRouter } from '../src/routes/auth.routes';
import { internalFinanceCreditsRouter } from '../src/routes/internalFinanceCredits.routes';
import { verifyAndSettle } from '../src/controllers/flexpaie.controller';
import { FINANCE_CREDIT_PACKS, creditMarket, isDrcCompany } from '../src/services/financeCredits.service';

jest.mock('../src/config/db', () => ({
  db: { query: jest.fn(), connect: jest.fn(), end: jest.fn() },
}));
const mockedQuery = jest.mocked(db.query);
const mockedConnect = jest.mocked(db.connect);

const api = express();
api.use(express.json());
api.use('/api/internal/finance-credits', internalFinanceCreditsRouter);
api.use('/api/billing', billingRouter);
api.use('/api/auth', authRouter);
// One server on 127.0.0.1: see finance-credits-card.test.ts.
const app = api.listen(0, '127.0.0.1');
beforeAll(() => app.listening || once(app, 'listening'));
afterAll(() => void app.close());

const METER = 'meter-secret-for-tests-0123456789abcdef';
const SSO = 'erp-sso-test-secret-of-at-least-32-characters';
const DRC = '11111111-1111-4111-8111-111111111111';
const BE = '22222222-2222-4222-8222-222222222222';
const OTHER = '44444444-4444-4444-8444-444444444444';
const CDF_ONLY = '33333333-3333-4333-8333-333333333333';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

// ---------------------------------------------------------------------------
// In-memory database

interface Company {
  name: string;
  country: string | null;
  currency: string | null;
  legal_country?: string | null;
  finance_credits: number;
  finance_credits_expire_at: Date | null;
  paid_until: Date | null;
}
interface LedgerRow {
  company_id: string;
  delta: number;
  kind: string;
  reference: string;
  action: string | null;
  units: number | null;
  created_at: Date;
}
let companies: Map<string, Company>;
let ledger: Map<string, LedgerRow>;
let payments: Map<string, any>;
let lockChain: Promise<void>;
let seq = 0;
let handoffRole = 'ADMIN';

const clone = () => ({
  companies: new Map([...companies].map(([k, v]) => [k, { ...v }])),
  ledger: new Map([...ledger].map(([k, v]) => [k, { ...v }])),
  payments: new Map([...payments].map(([k, v]) => [k, { ...v }])),
});

function addLedger(row: Omit<LedgerRow, 'created_at'>): boolean {
  if (ledger.has(row.reference)) return false;
  ledger.set(row.reference, { ...row, created_at: new Date(Date.now() + seq++) });
  return true;
}

const ledgerSum = (companyId: string) =>
  [...ledger.values()].filter((r) => r.company_id === companyId).reduce((s, r) => s + r.delta, 0);

async function fakeQuery(sql: string, p: any[] = []): Promise<any> {
  const one = (rows: any[]) => ({ rowCount: rows.length, rows });
  const tag = /\/\* fc:(\w+) \*\//.exec(sql)?.[1];
  const c = companies.get(p[0]);
  switch (tag) {
    case 'company':
      if (!c) return one([]);
      return one([{ id: p[0], ...c, welcomed: ledger.has(`welcome:${p[0]}`) }]);
    case 'welcome':
      if (c && addLedger({ company_id: p[0], delta: p[1], kind: 'welcome', reference: `welcome:${p[0]}`, action: null, units: null })) {
        c.finance_credits += p[1];
        if (!c.finance_credits_expire_at || c.finance_credits_expire_at < new Date()) {
          c.finance_credits_expire_at = new Date(Date.now() + 365 * 864e5);
        }
        return one([{}]);
      }
      return one([]);
    case 'expire':
      if (c && c.finance_credits > 0 && c.finance_credits_expire_at && c.finance_credits_expire_at < new Date()) {
        addLedger({ company_id: p[0], delta: -c.finance_credits, kind: 'expire', reference: `expire:${p[0]}:${seq++}`, action: null, units: null });
        c.finance_credits = 0;
        return one([{}]);
      }
      return one([]);
    case 'seen': {
      const r = ledger.get(p[0]);
      return one(r ? [{ company_id: r.company_id }] : []);
    }
    case 'debit':
      if (c && c.finance_credits >= p[1]) {
        c.finance_credits -= p[1];
        return one([{ finance_credits: c.finance_credits }]);
      }
      return one([]);
    case 'consume':
      return one(addLedger({ company_id: p[0], delta: p[1], kind: 'consume', reference: p[2], action: p[3], units: p[4] }) ? [{ id: 'x' }] : []);
    case 'original': {
      const r = ledger.get(p[0]);
      return one(r ? [{ company_id: r.company_id, delta: r.delta, action: r.action }] : []);
    }
    case 'refund':
      if (c && addLedger({ company_id: p[0], delta: p[1], kind: 'refund', reference: p[2], action: p[3], units: p[1] })) {
        c.finance_credits += p[1];
        return one([{ finance_credits: c.finance_credits }]);
      }
      return one([]);
    case 'purchase':
      if (c && addLedger({ company_id: p[0], delta: p[1], kind: 'purchase', reference: p[2], action: p[3], units: null })) {
        c.finance_credits += p[1];
        c.finance_credits_expire_at = new Date(Date.now() + p[4] * 30.5 * 864e5);
        return one([{ finance_credits: c.finance_credits }]);
      }
      return one([]);
    case 'history':
      return one(
        [...ledger.values()]
          .filter((r) => r.company_id === p[0])
          .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
          .slice(0, p[1]),
      );
  }

  // Statements outside the service.
  if (sql.startsWith('SELECT country, currency, legal_country')) return one(c ? [{ country: c.country, currency: c.currency }] : []);
  if (sql.includes('FROM users u JOIN companies c')) {
    const company = companies.get(p[1]);
    return one(company ? [{ id: p[0], email: 'a@b.cd', first_name: 'Awa', last_name: 'Diop', role: handoffRole, company_id: p[1], company_name: company.name, country: company.country, currency: company.currency, legal_country: company.legal_country ?? null }] : []);
  }
  if (sql.includes('INSERT INTO subscription_payments')) {
    const credits = sql.includes("'finance_credits'");
    payments.set(p[1], {
      company_id: p[0], reference: p[1], plan: p[2], status: 'pending',
      ...(credits
        ? { months: null, amount: p[3], currency: p[4], method: p[5], phone: p[6], product: 'finance_credits', credits: p[8] }
        : { months: p[3], amount: p[4], currency: p[5], method: p[6], phone: p[7], product: 'subscription', credits: null }),
    });
    return one([]);
  }
  if (sql.startsWith('UPDATE subscription_payments SET order_number')) {
    payments.get(p[0]).order_number = p[1];
    return one([]);
  }
  if (sql.startsWith('SELECT * FROM subscription_payments')) return one(payments.has(p[0]) ? [{ ...payments.get(p[0]) }] : []);
  if (sql.includes("WHERE reference = $1 AND status = 'pending'")) {
    const pay = payments.get(p[0]);
    if (!pay || pay.status !== 'pending') return one([]);
    pay.status = p[1];
    return one([{ company_id: pay.company_id, plan: pay.plan, months: pay.months }]);
  }
  if (sql.includes('UPDATE companies') && sql.includes('paid_until')) {
    companies.get(p[0])!.paid_until = new Date('2099-01-01');
    return one([]);
  }
  return one([]);
}

function fakeClient() {
  let snapshot: ReturnType<typeof clone> | null = null;
  let release: () => void = () => undefined;
  return {
    release: jest.fn(),
    query: async (sql: string, params?: any[]) => {
      if (sql === 'BEGIN') {
        const previous = lockChain;
        lockChain = new Promise<void>((resolve) => (release = resolve));
        await previous;
        snapshot = clone();
        return { rows: [] };
      }
      if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        if (sql === 'ROLLBACK' && snapshot) ({ companies, ledger, payments } = snapshot);
        snapshot = null;
        release();
        return { rows: [] };
      }
      // Yield between statements so parallel transactions really interleave.
      await new Promise((r) => setImmediate(r));
      return fakeQuery(sql, params);
    },
  };
}

function company(id: string, data: Partial<Company>) {
  companies.set(id, { name: 'Entreprise', country: null, currency: 'USD', finance_credits: 0, finance_credits_expire_at: null, paid_until: null, ...data });
}

let fetchSpy: jest.SpyInstance;
beforeEach(() => {
  companies = new Map();
  ledger = new Map();
  payments = new Map();
  lockChain = Promise.resolve();
  handoffRole = 'ADMIN';
  company(DRC, { name: 'Boutique Kin', country: 'RDC', currency: 'USD' });
  company(BE, { name: 'Atelier BXL', country: 'Belgique', currency: 'EUR' });
  company(OTHER, { name: 'Shop NYC', country: 'United States', currency: 'USD' });
  company(CDF_ONLY, { name: 'Dépôt', country: 'Kinshasa', currency: 'CDF' });
  mockedQuery.mockReset();
  mockedQuery.mockImplementation(fakeQuery as any);
  mockedConnect.mockReset();
  mockedConnect.mockImplementation((async () => fakeClient()) as any);
  process.env.FINANCE_METER_SECRET = METER;
  process.env.FRONTEND_URL = 'https://erp.example';
  process.env.FLEXPAIE_API_URL = 'https://flex.example';
  process.env.FLEXPAIE_MERCHANT = 'ROBUST';
  process.env.FLEXPAIE_TOKEN = 'tok-123';
  process.env.API_PUBLIC_URL = 'https://api.example';
  fetchSpy = jest.spyOn(global, 'fetch' as any);
});
afterEach(() => {
  fetchSpy.mockRestore();
  delete process.env.FINANCE_METER_SECRET;
  delete process.env.ERP_SSO_SECRET;
  delete process.env.FINANCE_DRC_METERING_PAUSED;
  delete process.env.FINANCE_PACK_PRICES_EUR_TTC;
  delete process.env.FINANCE_INVOICE_SELLER;
  delete process.env.STRIPE_WEBHOOK_SECRET;
});

// Opens the card sale for euro companies, with a fictional seller and price.
const openEuroSale = () => {
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
  process.env.FINANCE_PACK_PRICES_EUR_TTC = '{"mini": 7.5}';
  process.env.FINANCE_INVOICE_SELLER = JSON.stringify({
    name: 'Éditeur Test', address: 'Rue 1', city: 'Testville', country: 'CD', nif: 'A0000000T',
    taxRules: [{ regime: 'none', customerPays: 'listed_price', mention: 'Test' }],
  });
};
const internal = () => `Bearer ${METER}`;
const getStatus = (id: string) => request(app).get(`/api/internal/finance-credits/${id}`).set('Authorization', internal());
const consumeReq = (body: object) => request(app).post('/api/internal/finance-credits/consume').set('Authorization', internal()).send(body);
const refundReq = (body: object) => request(app).post('/api/internal/finance-credits/refund').set('Authorization', internal()).send(body);
const userToken = (companyId: string, role = 'ADMIN') =>
  `Bearer ${jwt.sign({ id: 'user-1', companyId, role }, process.env.JWT_SECRET as string)}`;
const flexAnswer = (body: object) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }) as any;

// ---------------------------------------------------------------------------

describe('isDrcCompany', () => {
  it.each([
    ['RDC', 'USD', true],
    ['R.D.C.', 'USD', true],
    ['rd congo', null, true],
    ['RD-Congo', null, true],
    ['DRC', 'USD', true],
    ['CD', 'USD', true],
    ['cod', 'USD', true],
    ['Congo-Kinshasa', 'USD', true],
    ['République Démocratique du Congo', 'USD', true],
    ['REPUBLIQUE DEMOCRATIQUE DU CONGO', 'USD', true],
    ['Democratic Republic of the Congo', 'USD', true],
    ['democratic republic of congo', 'USD', true],
    ['Belgique', 'CDF', true],
    [null, 'CDF', true],
    ['Congo', 'USD', false],
    ['Congo-Brazzaville', 'XAF', false],
    ['Belgique', 'EUR', false],
    ['France', 'USD', false],
    [null, null, false],
    ['', 'USD', false],
  ])('pays %p, devise %p → %p', (country, currency, expected) => {
    expect(isDrcCompany({ country, currency })).toBe(expected);
  });
});

describe('packs', () => {
  it('grille du propriétaire, bonus croissant de 0 à 25 %', () => {
    expect(FINANCE_CREDIT_PACKS.map((p) => [p.id, p.usd, p.cdf, p.credits, p.bonusPercent])).toEqual([
      ['decouverte', 1, 2500, 50, 0],
      ['mini', 2, 4500, 105, 5],
      ['essentiel', 5, 11500, 275, 10],
      ['pro', 10, 23000, 575, 15],
      ['business', 25, 57000, 1500, 20],
      ['entreprise', 50, 114000, 3125, 25],
    ]);
  });
});

describe('API interne : authentification', () => {
  it('503 sans secret ou avec un secret de moins de 32 caractères', async () => {
    delete process.env.FINANCE_METER_SECRET;
    expect((await getStatus(DRC)).status).toBe(503);
    process.env.FINANCE_METER_SECRET = 'short-secret';
    const res = await request(app).get(`/api/internal/finance-credits/${DRC}`).set('Authorization', 'Bearer short-secret');
    expect(res.status).toBe(503);
    expect(mockedQuery).not.toHaveBeenCalled();
  });

  it('401 sans en-tête ou avec un mauvais secret', async () => {
    expect((await request(app).get(`/api/internal/finance-credits/${DRC}`)).status).toBe(401);
    const wrong = await request(app).get(`/api/internal/finance-credits/${DRC}`).set('Authorization', `Bearer ${METER}x`);
    expect(wrong.status).toBe(401);
    const consume = await request(app).post('/api/internal/finance-credits/consume').set('Authorization', 'Bearer nope').send({});
    expect(consume.status).toBe(401);
    expect(mockedQuery).not.toHaveBeenCalled();
  });
});

describe('GET /api/internal/finance-credits/:erpCompanyId', () => {
  it('entreprise RDC : 20 jetons de bienvenue, une seule fois, valables 12 mois', async () => {
    const first = await getStatus(DRC);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      metered: true,
      balance: 20,
      expiresAt: expect.any(String),
      readableWhenExhausted: false,
      billingUrl: 'https://erp.example/billing?tab=finance',
      exhaustedUrl: 'https://erp.example/dashboard?finance=credits_exhausted',
    });
    const months = (new Date(first.body.expiresAt).getTime() - Date.now()) / (30.4 * 864e5);
    expect(months).toBeGreaterThan(11.5);
    const second = await getStatus(DRC);
    expect(second.body.balance).toBe(20);
    expect([...ledger.values()].filter((r) => r.kind === 'welcome')).toHaveLength(1);
  });

  it('devise CDF suffit pour être compté', async () => {
    expect((await getStatus(CDF_ONLY)).body).toMatchObject({ metered: true, balance: 20 });
  });

  it('entreprise belge : comptée comme en RDC, reste lisible à solde nul, lien direct vers les jetons', async () => {
    openEuroSale();
    expect((await getStatus(BE)).body).toMatchObject({
      metered: true,
      balance: 20,
      readableWhenExhausted: true,
      billingUrl: 'https://erp.example/billing?tab=finance',
      exhaustedUrl: 'https://erp.example/billing?tab=finance&finance=credits_exhausted',
    });
  });

  it('entreprise ni en RDC ni en euros : non comptée, aucun jeton offert', async () => {
    const res = await getStatus(OTHER);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ metered: false, balance: 0, expiresAt: null });
    expect(ledger.size).toBe(0);
  });

  it('404 pour une entreprise inconnue ou un identifiant invalide', async () => {
    expect((await getStatus(UNKNOWN)).body).toEqual({ error: 'UNKNOWN_COMPANY' });
    expect((await getStatus(UNKNOWN)).status).toBe(404);
    expect((await getStatus('pas-un-uuid')).status).toBe(404);
  });

  it('jetons expirés : une ligne expire de -solde, le solde tombe à 0', async () => {
    await getStatus(DRC);
    companies.get(DRC)!.finance_credits_expire_at = new Date(Date.now() - 1000);
    const res = await getStatus(DRC);
    expect(res.body.balance).toBe(0);
    const expire = [...ledger.values()].find((r) => r.kind === 'expire');
    expect(expire?.delta).toBe(-20);
    expect(ledgerSum(DRC)).toBe(companies.get(DRC)!.finance_credits);
  });
});

describe('POST /api/internal/finance-credits/consume', () => {
  const body = (over: object = {}) => ({ erpCompanyId: DRC, units: 5, action: 'releve.import', idempotencyKey: 'key-000001', ...over });

  it('débite, et la même clé ne débite jamais deux fois', async () => {
    const res = await consumeReq(body());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, charged: 5, balance: 15, metered: true });
    const again = await consumeReq(body());
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ok: true, charged: 0, balance: 15, metered: true });
    expect([...ledger.values()].filter((r) => r.kind === 'consume')).toHaveLength(1);
    expect(ledger.get('consume:key-000001')).toMatchObject({ delta: -5, units: 5, action: 'releve.import' });
    expect(ledgerSum(DRC)).toBe(15);
  });

  it('402 quand le solde ne suffit pas, avec les liens de recharge', async () => {
    const res = await consumeReq(body({ units: 21 }));
    expect(res.status).toBe(402);
    expect(res.body).toEqual({
      ok: false,
      error: 'FINANCE_CREDITS_EXHAUSTED',
      balance: 20,
      billingUrl: 'https://erp.example/billing?tab=finance',
      exhaustedUrl: 'https://erp.example/dashboard?finance=credits_exhausted',
    });
    expect(companies.get(DRC)!.finance_credits).toBe(20);
    expect([...ledger.values()].some((r) => r.kind === 'consume')).toBe(false);
  });

  it('entreprise non comptée : ok, rien débité, rien écrit', async () => {
    const res = await consumeReq(body({ erpCompanyId: OTHER, units: 100 }));
    expect(res.body).toEqual({ ok: true, charged: 0, balance: 0, metered: false });
    expect(ledger.size).toBe(0);
  });

  it('appels parallèles : jamais de solde négatif, chaque débit est journalisé', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => consumeReq(body({ units: 3, idempotencyKey: `parallel-${i}` }))),
    );
    const ok = results.filter((r) => r.status === 200);
    const refused = results.filter((r) => r.status === 402);
    expect(ok).toHaveLength(6);
    expect(refused).toHaveLength(4);
    expect(companies.get(DRC)!.finance_credits).toBe(2);
    expect(ledgerSum(DRC)).toBe(2);
  });

  it('même clé envoyée en parallèle : un seul débit', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => consumeReq(body({ idempotencyKey: 'same-key-42' }))));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.map((r) => r.body.charged).sort()).toEqual([0, 0, 0, 0, 5]);
    expect(companies.get(DRC)!.finance_credits).toBe(15);
  });

  it('la clé d’une autre entreprise est refusée sans débit', async () => {
    await consumeReq(body({ erpCompanyId: CDF_ONLY, idempotencyKey: 'shared-key-1' }));
    const res = await consumeReq(body({ idempotencyKey: 'shared-key-1' }));
    expect(res.status).toBe(400);
    expect(companies.get(DRC)!.finance_credits).toBe(20);
  });

  it('le relevé de l’entreprise est verrouillé et le débit est conditionnel', async () => {
    const statements: string[] = [];
    mockedConnect.mockImplementation((async () => {
      const client = fakeClient();
      const query = client.query;
      client.query = async (sql: string, params?: any[]) => {
        statements.push(sql);
        return query(sql, params);
      };
      return client;
    }) as any);
    await consumeReq(body());
    expect(statements.find((s) => s.includes('fc:company'))).toMatch(/FOR UPDATE/);
    expect(statements.find((s) => s.includes('fc:debit'))).toMatch(/finance_credits >= \$2/);
  });

  it.each([
    [{ units: 0 }],
    [{ units: 101 }],
    [{ units: 1.5 }],
    [{ units: '5' }],
    [{ action: 'Releve' }],
    [{ action: '' }],
    [{ action: 'a'.repeat(41) }],
    [{ idempotencyKey: 'short' }],
    [{ idempotencyKey: 'k'.repeat(101) }],
    [{ erpCompanyId: 'pas-un-uuid' }],
  ])('400 pour %p', async (over) => {
    const res = await consumeReq(body(over));
    expect(res.status).toBe(400);
  });

  it('404 pour une entreprise inconnue', async () => {
    const res = await consumeReq(body({ erpCompanyId: UNKNOWN }));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'UNKNOWN_COMPANY' });
  });
});

describe('POST /api/internal/finance-credits/refund', () => {
  it('rend les jetons une seule fois', async () => {
    await consumeReq({ erpCompanyId: DRC, units: 7, action: 'rapport', idempotencyKey: 'to-refund-1' });
    const first = await refundReq({ erpCompanyId: DRC, idempotencyKey: 'to-refund-1' });
    expect(first.body).toEqual({ ok: true, refunded: 7, balance: 20 });
    const second = await refundReq({ erpCompanyId: DRC, idempotencyKey: 'to-refund-1' });
    expect(second.body).toEqual({ ok: true, refunded: 0, balance: 20 });
    expect(ledger.get('refund:to-refund-1')).toMatchObject({ delta: 7, kind: 'refund', action: 'rapport' });
    expect(ledgerSum(DRC)).toBe(20);
  });

  it('clé inconnue ou d’une autre entreprise : 0 rendu', async () => {
    await getStatus(DRC);
    expect((await refundReq({ erpCompanyId: DRC, idempotencyKey: 'never-used' })).body).toEqual({ ok: true, refunded: 0, balance: 20 });
    await consumeReq({ erpCompanyId: CDF_ONLY, units: 2, action: 'document', idempotencyKey: 'other-co-key' });
    expect((await refundReq({ erpCompanyId: DRC, idempotencyKey: 'other-co-key' })).body.refunded).toBe(0);
  });

  it('400 si la requête est invalide', async () => {
    expect((await refundReq({ erpCompanyId: DRC })).status).toBe(400);
  });
});

describe('page facturation : jetons REM Finance', () => {
  it('GET renvoie solde, packs et historique', async () => {
    await consumeReq({ erpCompanyId: DRC, units: 2, action: 'document', idempotencyKey: 'hist-key-1' });
    const res = await request(app).get('/api/billing/finance-credits').set('Authorization', userToken(DRC));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ metered: true, balance: 18, welcomeCredits: 20, validityMonths: 12, canPurchase: true, paymentEnabled: true });
    expect(res.body.packs).toHaveLength(6);
    expect(res.body.history.map((h: any) => [h.kind, h.delta])).toEqual([['consume', -2], ['welcome', 20]]);
  });

  it('checkout : refusé aux non-administrateurs, aux packs/devises invalides et aux entreprises non comptées', async () => {
    const send = (companyId: string, b: object, role = 'ADMIN') =>
      request(app).post('/api/billing/finance-credits/checkout').set('Authorization', userToken(companyId, role)).send(b);
    expect((await send(DRC, { pack: 'pro', currency: 'USD', method: 'card' }, 'STAFF')).status).toBe(403);
    expect((await send(DRC, { pack: 'giga', currency: 'USD', method: 'card' })).status).toBe(400);
    expect((await send(DRC, { pack: 'pro', currency: 'EUR', method: 'card' })).status).toBe(400);
    expect((await send(DRC, { pack: 'pro', currency: 'USD', method: 'cash' })).status).toBe(400);
    expect((await send(DRC, { pack: 'pro', currency: 'USD', method: 'mobile', phone: '+32470123456' })).status).toBe(400);
    const other = await send(OTHER, { pack: 'pro', currency: 'USD', method: 'card' });
    expect(other.status).toBe(400);
    expect(other.body.error).toMatch(/inclus/);
    // A euro company never reaches FlexPaie, even with prices missing.
    expect((await send(BE, { pack: 'pro', currency: 'USD', method: 'card' })).status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(payments.size).toBe(0);
  });

  it('checkout carte en CDF : ligne finance_credits sans mois, retour vers l’onglet jetons', async () => {
    fetchSpy.mockResolvedValue(flexAnswer({ code: '0', message: 'ok', orderNumber: 'ORD9', url: 'https://gw.flexpay.cd/ORD9' }));
    const res = await request(app)
      .post('/api/billing/finance-credits/checkout')
      .set('Authorization', userToken(DRC))
      .send({ pack: 'essentiel', currency: 'CDF', method: 'card' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ method: 'card', amount: '11500', currency: 'CDF', url: 'https://gw.flexpay.cd/ORD9' });
    const sent = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sent).toMatchObject({ type: '2', amount: '11500', currency: 'CDF', reference: res.body.reference });
    expect(sent.approve_url).toBe(`https://erp.example/billing?tab=finance&flexpaie=approved&ref=${res.body.reference}`);
    expect(payments.get(res.body.reference)).toMatchObject({ product: 'finance_credits', plan: 'essentiel', credits: 275, months: null, order_number: 'ORD9' });
  });

  it('checkout mobile money en USD', async () => {
    fetchSpy.mockResolvedValue(flexAnswer({ code: '0', message: 'ok', orderNumber: 'ORD10' }));
    const res = await request(app)
      .post('/api/billing/finance-credits/checkout')
      .set('Authorization', userToken(DRC))
      .send({ pack: 'decouverte', currency: 'USD', method: 'mobile', phone: '0812345678' });
    expect(res.status).toBe(201);
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({ type: '1', amount: '1', phone: '243812345678' });
  });
});

describe('règlement FlexPaie d’un pack de jetons', () => {
  beforeEach(() => {
    payments.set('REFC1', {
      reference: 'REFC1', company_id: DRC, plan: 'pro', months: null, amount: '10.00', currency: 'USD',
      status: 'pending', order_number: 'ORDC1', product: 'finance_credits', credits: 575,
    });
  });

  it('crédite les jetons, repousse l’expiration à +12 mois, ne touche pas à l’abonnement', async () => {
    await getStatus(DRC); // 20 welcome credits
    companies.get(DRC)!.finance_credits_expire_at = new Date(Date.now() + 864e5);
    fetchSpy.mockResolvedValue(flexAnswer({ code: '0', transaction: { reference: 'REFC1', status: '0', amount: '10', currency: 'USD' } }));
    expect(await verifyAndSettle('REFC1')).toBe('paid');
    const c = companies.get(DRC)!;
    expect(c.finance_credits).toBe(595);
    expect(c.paid_until).toBeNull();
    expect((c.finance_credits_expire_at!.getTime() - Date.now()) / 864e5).toBeGreaterThan(360);
    expect(ledger.get('pay:REFC1')).toMatchObject({ kind: 'purchase', delta: 575, action: 'pack:pro' });

    // A second check (callback + polling) changes nothing.
    expect(await verifyAndSettle('REFC1')).toBe('paid');
    expect(companies.get(DRC)!.finance_credits).toBe(595);
    expect(ledgerSum(DRC)).toBe(595);
  });

  it('les jetons déjà expirés ne sont pas ressuscités par un achat', async () => {
    await getStatus(DRC);
    companies.get(DRC)!.finance_credits_expire_at = new Date(Date.now() - 1000);
    fetchSpy.mockResolvedValue(flexAnswer({ code: '0', transaction: { reference: 'REFC1', status: '0', amount: '10', currency: 'USD' } }));
    await verifyAndSettle('REFC1');
    expect(companies.get(DRC)!.finance_credits).toBe(575);
    expect(ledgerSum(DRC)).toBe(575);
  });
});

describe('lien vers REM Finance (handoff)', () => {
  const handoff = (companyId: string) =>
    request(app).post('/api/auth/finance-handoff').set('Authorization', userToken(companyId));

  it('402 quand une entreprise RDC n’a plus de jetons', async () => {
    process.env.ERP_SSO_SECRET = SSO;
    await getStatus(DRC);
    await consumeReq({ erpCompanyId: DRC, units: 20, action: 'rapport', idempotencyKey: 'drain-all-1' });
    const res = await handoff(DRC);
    expect(res.status).toBe(402);
    expect(res.body).toEqual({
      error: 'FINANCE_CREDITS_EXHAUSTED',
      message: 'Vos jetons REM Finance sont épuisés.',
      billingUrl: 'https://erp.example/billing?tab=finance',
    });
  });

  it('jeton signé avec metered: true (RDC, euros en vente) ou metered: false (ailleurs)', async () => {
    process.env.ERP_SSO_SECRET = SSO;
    openEuroSale();
    const drc = await handoff(DRC);
    expect(drc.status).toBe(200);
    const claims = jwt.verify(String(drc.body.url).split('#token=')[1], SSO, { audience: 'rem-finance', issuer: 'rem-erp' }) as any;
    expect(claims.metered).toBe(true);
    const claimsOf = async (id: string) =>
      jwt.verify(String((await handoff(id)).body.url).split('#token=')[1], SSO, { audience: 'rem-finance', issuer: 'rem-erp' }) as any;
    expect((await claimsOf(BE)).metered).toBe(true);
    expect((await claimsOf(OTHER)).metered).toBe(false);
    delete process.env.FINANCE_PACK_PRICES_EUR_TTC;
    expect((await claimsOf(BE)).metered).toBe(false);
  });

  it('pays et devise de l’entreprise, tels que dans l’ERP ; absents quand ils sont vides', async () => {
    process.env.ERP_SSO_SECRET = SSO;
    const companyOf = async (id: string) => (jwt.decode(String((await handoff(id)).body.url).split('#token=')[1]) as any).company;
    expect(await companyOf(DRC)).toEqual({ id: DRC, name: 'Boutique Kin', country: 'RDC', currency: 'USD' });
    companies.get(BE)!.legal_country = 'BE';
    expect(await companyOf(BE)).toEqual({ id: BE, name: 'Atelier BXL', country: 'Belgique', currency: 'EUR', legal_country: 'BE' });
    Object.assign(companies.get(OTHER)!, { country: null, currency: '' });
    expect(await companyOf(OTHER)).toEqual({ id: OTHER, name: 'Shop NYC' });
  });

  it('une entreprise belge sans jetons entre quand même : elle garde la lecture', async () => {
    openEuroSale();
    process.env.ERP_SSO_SECRET = SSO;
    await consumeReq({ erpCompanyId: BE, units: 20, action: 'rapport', idempotencyKey: 'drain-be-1' });
    expect((await handoff(BE)).status).toBe(200);
  });

  it('liaison demandée par REM Finance : état rendu dans le jeton, administrateur uniquement', async () => {
    process.env.ERP_SSO_SECRET = SSO;
    const link = (linkState: unknown) => handoff(BE).send({ linkState } as object);
    const res = await link('etat-signe');
    expect(res.status).toBe(200);
    const [address, token] = String(res.body.url).split('#token=');
    expect(address).toMatch(/\/sso\/erp\/link$/);
    expect((jwt.verify(token, SSO, { audience: 'rem-finance' }) as any).link_state).toBe('etat-signe');
    expect((await link(42)).status).toBe(400);
    expect((await link('x'.repeat(501))).status).toBe(400);
    handoffRole = 'STAFF';
    expect((await link('etat-signe')).status).toBe(403);
  });
});

describe('pause du comptage en RDC (FINANCE_DRC_METERING_PAUSED)', () => {
  const free = { ok: true, charged: 0, balance: 0, metered: false };
  const use = (key: string, units = 5) => consumeReq({ erpCompanyId: DRC, units, action: 'document', idempotencyKey: key });

  it('en pause : usage libre, rien d’accordé ni de débité ; à la reprise, 20 jetons de bienvenue', async () => {
    process.env.ERP_SSO_SECRET = SSO;
    process.env.FINANCE_DRC_METERING_PAUSED = ' True ';
    expect((await getStatus(DRC)).body).toMatchObject({ metered: false, balance: 0, expiresAt: null });
    for (let i = 0; i < 5; i++) expect((await use(`free-use-${i}`, 100)).body).toEqual(free);
    const link = await request(app).post('/api/auth/finance-handoff').set('Authorization', userToken(DRC));
    expect(link.status).toBe(200);
    expect((jwt.decode(String(link.body.url).split('#token=')[1]) as any).metered).toBe(false);
    expect(ledger.size).toBe(0);

    delete process.env.FINANCE_DRC_METERING_PAUSED;
    expect((await use('after-resume')).body).toEqual({ ok: true, charged: 5, balance: 15, metered: true });
    expect([...ledger.values()].map((r) => r.kind)).toEqual(['welcome', 'consume']);
  });

  it('solde à zéro puis pause : plus de blocage, et le solde existant n’est pas touché', async () => {
    process.env.ERP_SSO_SECRET = SSO;
    await use('drain-20-credits', 20);
    const link = () => request(app).post('/api/auth/finance-handoff').set('Authorization', userToken(DRC));
    expect([(await link()).status, (await use('refused-1')).status]).toEqual([402, 402]);
    process.env.FINANCE_DRC_METERING_PAUSED = 'true';
    expect([(await link()).status, (await use('allowed-1')).status]).toEqual([200, 200]);
    expect((await refundReq({ erpCompanyId: DRC, idempotencyKey: 'drain-20-credits' })).body).toMatchObject({ refunded: 20, balance: 20 });
    expect(ledgerSum(DRC)).toBe(20);
  });

  it('en pause, rien à acheter : aucun paiement FlexPaie n’est lancé', async () => {
    process.env.FINANCE_DRC_METERING_PAUSED = 'true';
    const page = await request(app).get('/api/billing/finance-credits').set('Authorization', userToken(DRC));
    expect(page.body).toMatchObject({ metered: false, paused: true, paymentEnabled: false, balance: 0 });
    const buy = await request(app).post('/api/billing/finance-credits/checkout').set('Authorization', userToken(DRC)).send({ pack: 'pro', currency: 'USD', method: 'card' });
    expect([buy.status, buy.body.code]).toEqual([409, 'METERING_PAUSED']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'false', '0', '1', 'oui'])('valeur %p : la RDC reste comptée', async (value) => {
    if (value !== undefined) process.env.FINANCE_DRC_METERING_PAUSED = value;
    expect((await getStatus(DRC)).body).toMatchObject({ metered: true, balance: 20 });
  });

  it('la RDC et l’euro ne dépendent pas l’un de l’autre', async () => {
    // DRC counted while the euro sale is closed, then the reverse.
    expect([(await getStatus(DRC)).body.metered, (await getStatus(BE)).body.metered]).toEqual([true, false]);
    openEuroSale();
    process.env.FINANCE_DRC_METERING_PAUSED = 'true';
    expect([(await getStatus(DRC)).body.metered, (await getStatus(BE)).body.metered]).toEqual([false, true]);
  });
});

describe('creditMarket', () => {
  it.each([
    [{ country: 'RDC', currency: 'USD' }, 'CD'],
    [{ country: 'Belgique', currency: 'CDF' }, 'CD'],
    [{ country: 'Belgique', currency: 'USD' }, 'EUR'],
    [{ country: 'België', currency: null }, 'EUR'],
    [{ country: 'BE', currency: 'USD' }, 'EUR'],
    [{ country: 'France', currency: 'EUR' }, 'EUR'],
    // Sign-up keeps "RDC" prefilled for some accounts: the legal settings decide.
    [{ country: 'République Démocratique du Congo', currency: 'USD', legal_country: 'BE' }, 'EUR'],
    [{ country: 'France', currency: 'USD' }, null],
    [{ country: 'Belize', currency: 'USD' }, null],
    [null, null],
  ])('%j → %p', (row, expected) => expect(creditMarket(row as any)).toBe(expected));
});
