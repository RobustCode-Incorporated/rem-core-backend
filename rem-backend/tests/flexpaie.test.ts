import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../src/config/db';
import { billingRouter } from '../src/routes/billing.routes';
import { flexpaieWebhook, verifyAndSettle } from '../src/controllers/flexpaie.controller';
import { flexpaiePrices, normalizeCongoPhone } from '../src/services/flexpaie.service';

jest.mock('../src/config/db', () => ({
  db: { query: jest.fn(), connect: jest.fn(), end: jest.fn() },
}));
const mockedQuery = jest.mocked(db.query);
const mockedConnect = jest.mocked(db.connect);

const app = express();
app.use(express.json());
app.use('/api/billing', billingRouter);
app.post('/api/webhooks/flexpaie', flexpaieWebhook);

const SECRET = process.env.JWT_SECRET as string;
const bearer = (role = 'ADMIN') => `Bearer ${jwt.sign({ id: 'u1', companyId: 'c1', role }, SECRET)}`;
let fetchSpy: jest.SpyInstance;

function flexAnswer(body: object) {
  return { ok: true, status: 200, text: async () => JSON.stringify(body) } as any;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedQuery.mockReset();
  process.env.FLEXPAIE_API_URL = 'https://flex.example';
  process.env.FLEXPAIE_MERCHANT = 'ROBUST';
  process.env.FLEXPAIE_TOKEN = 'Bearer tok-123';
  process.env.FLEXPAIE_PRICES_USD = 'entree:100,standard:200,pro:300';
  delete process.env.FLEXPAIE_PRICES_CDF;
  delete process.env.FLEXPAIE_CALLBACK_TOKEN;
  process.env.API_PUBLIC_URL = 'https://api.example';
  process.env.FRONTEND_URL = 'https://erp.example';
  fetchSpy = jest.spyOn(global, 'fetch' as any);
});
afterEach(() => fetchSpy.mockRestore());

describe('helpers', () => {
  it('normalise les numéros congolais au format 243XXXXXXXXX', () => {
    expect(normalizeCongoPhone('+243 81 234 5678')).toBe('243812345678');
    expect(normalizeCongoPhone('0812345678')).toBe('243812345678');
    expect(normalizeCongoPhone('812345678')).toBe('243812345678');
    expect(normalizeCongoPhone('00243812345678')).toBe('243812345678');
    expect(normalizeCongoPhone('+32 470 12 34 56')).toBeNull();
  });

  it('lit la grille de prix ; une grille incomplète est ignorée', () => {
    process.env.FLEXPAIE_PRICES_CDF = 'entree:1000,pro:3000';
    expect(flexpaiePrices()).toEqual({ USD: { 'entrée': 100, standard: 200, pro: 300 } });
  });
});

describe('POST /api/billing/flexpaie/checkout', () => {
  beforeEach(() => {
    mockedQuery.mockImplementation(async (sql: string) => {
      if (sql.startsWith('SELECT plan_type, billing_provider')) return { rowCount: 1, rows: [{ plan_type: 'entrée' }] } as any;
      if (sql.startsWith('INSERT INTO idempotency_requests')) return { rowCount: 1, rows: [{ key: 'open' }] } as any;
      return { rowCount: 1, rows: [] } as any;
    });
  });

  it('mobile money : envoie type 1, le téléphone et le montant remisé (3 mois −5 %)', async () => {
    fetchSpy.mockResolvedValue(flexAnswer({ code: '0', message: 'ok', orderNumber: 'ORD1' }));
    const res = await request(app)
      .post('/api/billing/flexpaie/checkout')
      .set('Authorization', bearer())
      .send({ plan: 'standard', months: 3, currency: 'USD', method: 'mobile', phone: '0812345678' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ method: 'mobile', amount: '570', currency: 'USD' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://flex.example/api/rest/v1/paymentService');
    expect(init.headers.Authorization).toBe('Bearer tok-123');
    expect(JSON.parse(init.body)).toMatchObject({
      merchant: 'ROBUST',
      type: '1',
      phone: '243812345678',
      amount: '570',
      currency: 'USD',
      callback_url: 'https://api.example/api/webhooks/flexpaie',
      reference: res.body.reference,
    });
    expect(mockedQuery.mock.calls.some(([sql, p]) => String(sql).startsWith('UPDATE subscription_payments SET order_number') && p?.[1] === 'ORD1')).toBe(true);
  });

  it('carte : renvoie l’URL de la page FlexPaie et les URL de retour vers /billing', async () => {
    fetchSpy.mockResolvedValue(flexAnswer({ code: '0', message: 'ok', orderNumber: 'ORD2', url: 'https://gwvisa.flexpay.cd/ORD2' }));
    const res = await request(app)
      .post('/api/billing/flexpaie/checkout')
      .set('Authorization', bearer())
      .send({ plan: 'pro', months: 1, currency: 'USD', method: 'card' });
    expect(res.status).toBe(201);
    expect(res.body.url).toBe('https://gwvisa.flexpay.cd/ORD2');
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(body.type).toBe('2');
    expect(body.approve_url).toBe(`https://erp.example/billing?flexpaie=approved&ref=${res.body.reference}`);
  });

  it('refus FlexPaie (code 1) : le paiement est marqué échoué', async () => {
    fetchSpy.mockResolvedValue(flexAnswer({ code: '1', message: 'Solde marchand indisponible' }));
    const res = await request(app)
      .post('/api/billing/flexpaie/checkout')
      .set('Authorization', bearer())
      .send({ plan: 'pro', months: 1, currency: 'USD', method: 'mobile', phone: '243812345678' });
    expect(res.status).toBe(502);
    expect(mockedQuery.mock.calls.some(([sql]) => String(sql).includes("status = 'failed'"))).toBe(true);
  });

  it('refuse un revendeur, une devise sans prix et un numéro hors RDC', async () => {
    const send = (auth: string, body: object) =>
      request(app).post('/api/billing/flexpaie/checkout').set('Authorization', auth).send(body);
    expect((await send(bearer('RESELLER'), { plan: 'pro', method: 'card' })).status).toBe(403);
    expect((await send(bearer(), { plan: 'pro', months: 1, currency: 'CDF', method: 'card' })).status).toBe(400);
    expect((await send(bearer(), { plan: 'pro', months: 1, currency: 'USD', method: 'mobile', phone: '+32470123456' })).status).toBe(400);
    expect((await send(bearer(), { plan: 'pro', months: 2, currency: 'USD', method: 'card' })).status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('remises de prépaiement (grille 19 / 49 / 99 $)', () => {
  const { periodAmount } = jest.requireActual('../src/services/flexpaie.service');
  it('USD : 3 mois −5 %, 6 mois −10 %, 12 mois = 10 payés, arrondi au dollar', () => {
    expect([1, 3, 6, 12].map((m) => periodAmount(19, m, 'USD'))).toEqual([19, 54, 103, 190]);
    expect([1, 3, 6, 12].map((m) => periodAmount(49, m, 'USD'))).toEqual([49, 140, 265, 490]);
    expect([1, 3, 6, 12].map((m) => periodAmount(99, m, 'USD'))).toEqual([99, 282, 535, 990]);
  });
  it('CDF : arrondi par pas de 500 FC', () => {
    expect([1, 3, 6, 12].map((m) => periodAmount(45000, m, 'CDF'))).toEqual([45000, 128500, 243000, 450000]);
  });
  it('le Pro 12 mois reste sous 1 000 $ (une seule transaction mobile money)', () => {
    expect(periodAmount(99, 12, 'USD')).toBeLessThan(1000);
  });
});

describe('verifyAndSettle', () => {
  const pending = { reference: 'REF1', status: 'pending', order_number: 'ORD1', amount: '600.00', currency: 'USD', company_id: 'c1' };
  let clientQuery: jest.Mock;

  beforeEach(() => {
    clientQuery = jest.fn(async (sql: string) => {
      if (sql.includes("WHERE reference = $1 AND status = 'pending'"))
        return { rowCount: 1, rows: [{ company_id: 'c1', plan: 'standard', months: 3 }] };
      return { rowCount: 1, rows: [] };
    });
    mockedConnect.mockResolvedValue({ query: clientQuery, release: jest.fn() } as any);
    mockedQuery.mockResolvedValue({ rowCount: 1, rows: [pending] } as any);
  });

  it('paiement confirmé par le check : prolonge l’accès de N mois', async () => {
    fetchSpy.mockResolvedValue(flexAnswer({ code: '0', transaction: { reference: 'REF1', status: '0', amount: '600.0', currency: 'USD', channel: 'mpesa' } }));
    expect(await verifyAndSettle('REF1')).toBe('paid');
    expect(fetchSpy.mock.calls[0][0]).toBe('https://flex.example/api/rest/v1/check/ORD1');
    const companyUpdate = clientQuery.mock.calls.find(([sql]) => String(sql).includes('UPDATE companies'));
    expect(companyUpdate?.[1]).toEqual(['c1', 'standard', 3]);
  });

  it('montant différent : rien n’est appliqué', async () => {
    fetchSpy.mockResolvedValue(flexAnswer({ code: '0', transaction: { reference: 'REF1', status: '0', amount: '6.0', currency: 'USD' } }));
    expect(await verifyAndSettle('REF1')).toBe('pending');
    expect(mockedConnect).not.toHaveBeenCalled();
  });

  it('en attente chez FlexPaie : rien n’est appliqué', async () => {
    fetchSpy.mockResolvedValue(flexAnswer({ code: '0', transaction: { reference: 'REF1', status: '2', amount: '600', currency: 'USD' } }));
    expect(await verifyAndSettle('REF1')).toBe('pending');
    expect(mockedConnect).not.toHaveBeenCalled();
  });

  it('déjà payé : aucun nouvel appel à FlexPaie (idempotent)', async () => {
    mockedQuery.mockResolvedValue({ rowCount: 1, rows: [{ ...pending, status: 'paid' }] } as any);
    expect(await verifyAndSettle('REF1')).toBe('paid');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('échec : marqué échoué, l’entreprise n’est pas touchée', async () => {
    fetchSpy.mockResolvedValue(flexAnswer({ code: '0', transaction: { reference: 'REF1', status: '1', amount: '600', currency: 'USD' } }));
    expect(await verifyAndSettle('REF1')).toBe('failed');
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('UPDATE companies'))).toBe(false);
  });
});

describe('POST /api/webhooks/flexpaie', () => {
  it('avec FLEXPAIE_CALLBACK_TOKEN : refuse un callback sans le bon jeton', async () => {
    process.env.FLEXPAIE_CALLBACK_TOKEN = 'cb-secret-123';
    const res = await request(app).post('/api/webhooks/flexpaie').set('Authorization', 'Bearer faux').send({ reference: 'REF1', code: '0' });
    expect(res.status).toBe(401);
    expect(mockedQuery).not.toHaveBeenCalled();
  });

  it('répond 200 tout de suite puis vérifie auprès de FlexPaie', async () => {
    process.env.FLEXPAIE_CALLBACK_TOKEN = 'cb-secret-123';
    mockedQuery.mockResolvedValue({ rowCount: 1, rows: [{ status: 'paid' }] } as any);
    const res = await request(app).post('/api/webhooks/flexpaie').set('Authorization', 'Bearer cb-secret-123').send({ reference: 'REF1', code: '0' });
    expect(res.status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(mockedQuery.mock.calls[0][1]).toEqual(['REF1']);
  });
});

describe('POST /api/billing/flexpaie/trial', () => {
  it('démarre 30 jours de Pro une seule fois', async () => {
    mockedQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('AS eligible')) return { rows: [{ eligible: true }] } as any;
      if (sql.startsWith('UPDATE companies')) return { rowCount: 1, rows: [{ plan_type: 'pro', chosen_plan: 'standard', is_premium: true }] } as any;
      return { rowCount: 0, rows: [] } as any;
    });
    const res = await request(app).post('/api/billing/flexpaie/trial').set('Authorization', bearer()).send({ plan: 'standard' });
    expect(res.status).toBe(200);
    expect(res.body.company).toMatchObject({ plan_type: 'pro', chosen_plan: 'standard' });

    mockedQuery.mockResolvedValue({ rows: [{ eligible: false }] } as any);
    const again = await request(app).post('/api/billing/flexpaie/trial').set('Authorization', bearer()).send({ plan: 'standard' });
    expect(again.status).toBe(409);
  });
});
