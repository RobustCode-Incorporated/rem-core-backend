// Hosting on Vercel: the app is exported (no app.listen), Vercel Cron's Bearer form,
// the FlexPaie callback kept alive with waitUntil, Stripe's raw body still intact.
import request from 'supertest';
import express from 'express';
import Stripe from 'stripe';
import { waitUntil } from '@vercel/functions';
import { db } from '../src/config/db';

jest.mock('../src/config/db', () => ({
  db: { query: jest.fn(), connect: jest.fn(), end: jest.fn() },
}));
jest.mock('@vercel/functions', () => ({
  waitUntil: jest.fn(),
  attachDatabasePool: jest.fn(),
}));

const mockedQuery = jest.mocked(db.query);
const mockedConnect = jest.mocked(db.connect);
const mockedWaitUntil = jest.mocked(waitUntil);

const CRON = 'cron-secret-0123456789abcdef';
const STRIPE_WHSEC = 'whsec_test_secret_for_raw_body';

let app: express.Express;
let listenSpy: jest.SpyInstance;
let fetchSpy: jest.SpyInstance;

beforeAll(() => {
  // The Stripe controller reads these when the module loads.
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
  process.env.STRIPE_WEBHOOK_SECRET = STRIPE_WHSEC;
  listenSpy = jest.spyOn(express.application, 'listen');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  app = require('../src/app').default;
});

beforeEach(() => {
  mockedQuery.mockReset();
  mockedConnect.mockReset();
  mockedWaitUntil.mockReset();
  process.env.CRON_SECRET = CRON;
  process.env.FLEXPAIE_API_URL = 'https://flex.example';
  process.env.FLEXPAIE_MERCHANT = 'ROBUST';
  process.env.FLEXPAIE_TOKEN = 'tok-123';
  delete process.env.FLEXPAIE_CALLBACK_TOKEN;
  fetchSpy = jest.spyOn(global, 'fetch' as any);
});
afterEach(() => fetchSpy.mockRestore());

describe('export de l’app (point d’entrée Vercel)', () => {
  it('exporte l’app Express par défaut sans ouvrir de port', async () => {
    expect(typeof app).toBe('function');
    expect(typeof app.use).toBe('function');
    expect(listenSpy).not.toHaveBeenCalled();
    mockedQuery.mockResolvedValue({ rowCount: 1, rows: [{ now: new Date() }] } as any);
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'UP', database: 'CONNECTED' });
  });
});

describe('GET /api/billing/flexpaie/reminders (Vercel Cron)', () => {
  beforeEach(() => mockedQuery.mockResolvedValue({ rowCount: 0, rows: [] } as any));

  it('accepte Authorization: Bearer <CRON_SECRET>', async () => {
    const res = await request(app).get('/api/billing/flexpaie/reminders').set('Authorization', `Bearer ${CRON}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ companiesReminded: 0 });
    // The cleaning of old idempotency rows, then the search for companies to remind.
    expect(mockedQuery).toHaveBeenCalledTimes(2);
  });

  it('refuse un mauvais secret, un secret absent ou l’en-tête X-Cron-Secret', async () => {
    const wrong = await request(app).get('/api/billing/flexpaie/reminders').set('Authorization', `Bearer ${CRON}x`);
    const none = await request(app).get('/api/billing/flexpaie/reminders');
    const header = await request(app).get('/api/billing/flexpaie/reminders').set('X-Cron-Secret', CRON);
    expect([wrong.status, none.status, header.status]).toEqual([401, 401, 401]);
    expect(mockedQuery).not.toHaveBeenCalled();
  });

  it('refuse tout si CRON_SECRET est trop court (< 16 caractères)', async () => {
    process.env.CRON_SECRET = 'court';
    const res = await request(app).get('/api/billing/flexpaie/reminders').set('Authorization', 'Bearer court');
    expect(res.status).toBe(401);
    expect(mockedQuery).not.toHaveBeenCalled();
  });

  it('le POST avec X-Cron-Secret fonctionne toujours, mais pas avec Bearer', async () => {
    const ok = await request(app).post('/api/billing/flexpaie/reminders').set('X-Cron-Secret', CRON);
    expect(ok.status).toBe(200);
    const bearer = await request(app).post('/api/billing/flexpaie/reminders').set('Authorization', `Bearer ${CRON}`);
    expect(bearer.status).toBe(401);
  });
});

describe('Rappels de renouvellement : marqués seulement après un envoi réel', () => {
  const due = { id: 'c1', name: 'Acme', access_end: '2027-01-10T00:00:00.000Z', renewal_reminder_sent: null, days_left: 7 };
  const mockDue = () =>
    mockedQuery.mockImplementation(async (sql: any) => {
      if (String(sql).includes('WITH ends')) return { rowCount: 1, rows: [due] } as any;
      if (String(sql).includes('FROM users')) return { rowCount: 1, rows: [{ email: 'a@acme.cd', first_name: 'Ana' }] } as any;
      return { rowCount: 1, rows: [] } as any;
    });
  const marked = () => mockedQuery.mock.calls.some(([sql]) => String(sql).includes('SET renewal_reminder_sent'));
  afterEach(() => {
    delete process.env.RESEND_API_KEY;
    delete process.env.BILLING_FROM_EMAIL;
  });

  it('sans clé Resend : rien n’est marqué, le rappel sera retenté', async () => {
    mockDue();
    const res = await request(app).get('/api/billing/flexpaie/reminders').set('Authorization', `Bearer ${CRON}`);
    expect(res.body).toEqual({ companiesReminded: 0 });
    expect(marked()).toBe(false);
  });

  it('envoi refusé par Resend : rien n’est marqué', async () => {
    process.env.RESEND_API_KEY = 're_test';
    process.env.BILLING_FROM_EMAIL = 'REM <billing@robust-code.com>';
    mockDue();
    fetchSpy.mockResolvedValue({ ok: false, status: 500 } as any);
    const res = await request(app).get('/api/billing/flexpaie/reminders').set('Authorization', `Bearer ${CRON}`);
    expect(res.body).toEqual({ companiesReminded: 0 });
    expect(marked()).toBe(false);
  });

  it('envoi accepté : le rappel est marqué une seule fois', async () => {
    process.env.RESEND_API_KEY = 're_test';
    process.env.BILLING_FROM_EMAIL = 'REM <billing@robust-code.com>';
    mockDue();
    fetchSpy.mockResolvedValue({ ok: true, status: 200 } as any);
    const res = await request(app).get('/api/billing/flexpaie/reminders').set('Authorization', `Bearer ${CRON}`);
    expect(res.body).toEqual({ companiesReminded: 1 });
    expect(marked()).toBe(true);
  });
});

describe('POST /api/webhooks/flexpaie avec waitUntil', () => {
  it('répond 200 et confie la vérification à waitUntil, qui applique le paiement', async () => {
    const pending = { reference: 'REF1', status: 'pending', order_number: 'ORD1', amount: '600.00', currency: 'USD', company_id: 'c1' };
    mockedQuery.mockResolvedValue({ rowCount: 1, rows: [pending] } as any);
    const clientQuery = jest.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes("WHERE reference = $1 AND status = 'pending'"))
        return { rowCount: 1, rows: [{ company_id: 'c1', plan: 'standard', months: 3 }] };
      return { rowCount: 1, rows: [] };
    });
    mockedConnect.mockResolvedValue({ query: clientQuery, release: jest.fn() } as any);
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ code: '0', transaction: { reference: 'REF1', status: '0', amount: '600.0', currency: 'USD' } }),
    } as any);

    const res = await request(app).post('/api/webhooks/flexpaie').send({ reference: 'REF1', code: '0' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    expect(mockedWaitUntil).toHaveBeenCalledTimes(1);

    // The promise handed to waitUntil is the one that settles the payment.
    await mockedWaitUntil.mock.calls[0][0];
    const companyUpdate = clientQuery.mock.calls.find(([sql]) => String(sql).includes('UPDATE companies'));
    expect(companyUpdate?.[1]).toEqual(['c1', 'standard', 3]);
    expect(clientQuery.mock.calls.some(([sql]) => sql === 'COMMIT')).toBe(true);
  });

  it('sans référence : 200, rien à garder en vie', async () => {
    const res = await request(app).post('/api/webhooks/flexpaie').send({});
    expect(res.status).toBe(200);
    expect(mockedWaitUntil).not.toHaveBeenCalled();
  });
});

describe('POST /api/webhooks/stripe (corps brut)', () => {
  const payload = JSON.stringify({ id: 'evt_test', object: 'event', type: 'customer.created', data: { object: {} } });

  it('la signature est vérifiée sur le corps brut reçu par l’app', async () => {
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: STRIPE_WHSEC });
    const res = await request(app)
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', signature)
      .send(payload);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
  });

  it('une signature fausse est refusée', async () => {
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_autre' });
    const res = await request(app)
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', signature)
      .send(payload);
    expect(res.status).toBe(400);
  });
});
