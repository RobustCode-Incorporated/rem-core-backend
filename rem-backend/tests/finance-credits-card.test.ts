// REM Finance credit packs paid by card: signed events posted to the real app, the real
// migration on a real Postgres engine. By default PGlite (one connection); for true
// row-lock concurrency, a local server:
//   CREDITS_TEST_DATABASE_URL='postgres://user:pass@127.0.0.1:5432/postgres' npx jest finance-credits-card
import { readFileSync } from 'fs';
import path from 'path';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import Stripe from 'stripe';
import { startPg } from './helpers/pglite';

let mockDb: { query: (t: string, p?: any[]) => Promise<any>; connect: () => Promise<any> };
jest.mock('../src/config/db', () => ({
  db: { query: (t: string, p?: any[]) => mockDb.query(t, p), connect: () => mockDb.connect(), end: jest.fn() },
}));

const REAL = process.env.CREDITS_TEST_DATABASE_URL;
if (REAL && !['127.0.0.1', 'localhost'].includes(new URL(REAL).hostname)) throw new Error('Local PostgreSQL only.');

const WHSEC = 'whsec_credits_test';
const METER = 'meter-secret-for-tests-0123456789abcdef';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
// Test amounts only, unrelated to any real price.
const PRICES = { mini: 7.5, pro: 30 };

let app: express.Express;
let stop: () => Promise<unknown> | unknown;
let createSession: jest.SpyInstance;
let subscriptions: jest.SpyInstance;
let dispute: any;
let sessions: any[];
let events = 0;

const sql = (text: string, params?: any[]) => mockDb.query(text, params);

beforeAll(async () => {
  process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
  process.env.FINANCE_METER_SECRET = METER;
  process.env.FRONTEND_URL = 'https://erp.example';
  const read = (file: string) => readFileSync(path.join(__dirname, '..', file), 'utf8');
  const tables = `
    CREATE TABLE companies (
      id uuid PRIMARY KEY, name varchar NOT NULL DEFAULT 'Test', country varchar, currency varchar DEFAULT 'EUR', legal_country char(2),
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
      plan_type varchar DEFAULT 'entrée', chosen_plan varchar, is_premium boolean DEFAULT false,
      stripe_subscription_id varchar, trial_ends_at timestamp,
      billing_provider varchar(20), paid_until timestamptz, renewal_reminder_sent varchar(20));
    CREATE TABLE users (id uuid PRIMARY KEY);
    CREATE TABLE subscription_payments (company_id uuid, status varchar, months smallint NOT NULL);`;
  const migration = read('migrations/002_finance_credits.sql');

  if (REAL) {
    const schema = `credits_test_${process.pid}`;
    const pool = new Pool({ connectionString: REAL, max: 20, options: `-c search_path=${schema}` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    mockDb = pool as any;
    stop = async () => {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    };
  } else {
    const pg = startPg();
    let queue: Promise<unknown> = Promise.resolve();
    mockDb = {
      query: pg.query,
      connect: async () => {
        const previous = queue;
        let release!: () => void;
        queue = new Promise<void>((resolve) => (release = resolve));
        await previous;
        return { query: pg.query, release };
      },
    };
    stop = pg.stop;
  }
  await sql(tables);
  await sql(migration);
  await sql(migration); // re-runnable
  await sql(`INSERT INTO users VALUES ('${USER}')`);

  /* eslint-disable @typescript-eslint/no-var-requires */
  app = require('../src/app').default;
  const { stripe } = require('../src/config/stripe');
  createSession = jest.spyOn(stripe.checkout.sessions, 'create');
  subscriptions = jest.spyOn(stripe.subscriptions, 'retrieve');
  jest.spyOn(stripe.disputes, 'retrieve').mockImplementation(async () => structuredClone(dispute));
}, 60_000);
afterAll(() => stop());

beforeEach(async () => {
  process.env.FINANCE_PACK_PRICES_EUR_TTC = JSON.stringify(PRICES);
  sessions = [];
  const { stripe } = require('../src/config/stripe');
  jest.spyOn(stripe.disputes, 'retrieve').mockImplementation(async () => structuredClone(dispute));
  createSession.mockImplementation(async (params: any) => {
    const id = `cs_${sessions.length + 1}_${Date.now()}_${Math.random()}`;
    const amount = params.line_items[0].price_data.unit_amount * params.line_items[0].quantity;
    // What Stripe sends once the card is accepted.
    const session = {
      id,
      mode: params.mode,
      payment_status: 'paid',
      amount_total: amount,
      currency: params.line_items[0].price_data.currency,
      client_reference_id: params.client_reference_id,
      metadata: params.metadata,
      payment_intent: `pi_${id}`,
      subscription: null,
      url: 'https://checkout.stripe.test/pay',
    };
    sessions.push(session);
    return session;
  });
  await sql('DELETE FROM finance_credit_orders');
  await sql('DELETE FROM companies');
  await sql(`INSERT INTO companies (id, country, currency, plan_type, is_premium, stripe_subscription_id, billing_provider)
             VALUES ('${A}', 'Belgique', 'EUR', 'standard', true, 'sub_a', 'stripe'), ('${B}', 'België', 'USD', 'entrée', false, NULL, NULL)`);
});

const bearer = (companyId = A, role = 'ADMIN') => `Bearer ${jwt.sign({ id: USER, companyId, role }, process.env.JWT_SECRET as string)}`;
const overview = (companyId = A) => request(app).get('/api/billing/finance-credits').set('Authorization', bearer(companyId));
const checkout = (body: object, companyId = A, role = 'ADMIN') =>
  request(app).post('/api/billing/finance-credits/checkout').set('Authorization', bearer(companyId, role)).send(body);
const orderStatus = (id: string, companyId = A) =>
  request(app).get(`/api/billing/finance-credits/orders/${id}`).set('Authorization', bearer(companyId));
const consume = (units: number, key: string, companyId = A) =>
  request(app)
    .post('/api/internal/finance-credits/consume')
    .set('Authorization', `Bearer ${METER}`)
    .send({ erpCompanyId: companyId, units, action: 'report', idempotencyKey: key.padEnd(8, '-') });

function post(type: string, object: any, secret = WHSEC, id = `evt_${++events}`) {
  const payload = JSON.stringify({ id, object: 'event', type, data: { object } });
  return request(app)
    .post('/api/webhooks/stripe')
    .set('Content-Type', 'application/json')
    .set('Stripe-Signature', Stripe.webhooks.generateTestHeaderString({ payload, secret }))
    .send(payload);
}
const completed = (session: any) => post('checkout.session.completed', session);
const company = async (id = A) => (await sql('SELECT * FROM companies WHERE id = $1', [id])).rows[0];
const balance = async (id = A) => Number((await company(id)).finance_credits);
const order = async (id: string) => (await sql('SELECT * FROM finance_credit_orders WHERE id = $1', [id])).rows[0];
const kinds = async (id = A) =>
  (await sql('SELECT kind, delta FROM finance_credit_ledger WHERE company_id = $1 ORDER BY created_at, delta', [id])).rows.map((r: any) => [r.kind, Number(r.delta)]);

// Welcome credits, then a pack ordered; `pay` sends the paid event.
async function ordered(pack: string, companyId = A) {
  expect((await overview(companyId)).status).toBe(200);
  const res = await checkout({ pack }, companyId);
  expect(res.status).toBe(201);
  return { id: res.body.reference as string, session: sessions[sessions.length - 1] };
}
async function bought(pack: string, companyId = A) {
  const o = await ordered(pack, companyId);
  expect((await completed(o.session)).status).toBe(200);
  expect((await order(o.id)).status).toBe('paid');
  return o;
}
const refunded = (o: { session: any }, extra: any = {}) =>
  post('charge.refunded', {
    id: 'ch_1', refunded: true, amount: o.session.amount_total, amount_refunded: o.session.amount_total,
    payment_intent: o.session.payment_intent, metadata: o.session.metadata, ...extra,
  });
const disputed = (o: { session: any }, status: string) => {
  dispute = { id: 'dp_1', status, payment_intent: { id: o.session.payment_intent, metadata: o.session.metadata } };
  return post(status === 'won' || status === 'lost' ? 'charge.dispute.closed' : 'charge.dispute.created', { id: 'dp_1', status });
};

afterEach(async () => {
  // Whatever happened: the balance is the sum of the ledger.
  const bad = await sql(`SELECT c.id FROM companies c LEFT JOIN finance_credit_ledger l ON l.company_id = c.id
                          GROUP BY c.id HAVING c.finance_credits <> COALESCE(SUM(l.delta), 0)`);
  expect(bad.rows).toEqual([]);
  // And no credit event ever asks Stripe about a subscription.
  expect(subscriptions).not.toHaveBeenCalled();
});

describe('prix en euros', () => {
  it.each([
    ['absents', undefined],
    ['vides', ' '],
    ['JSON illisible', '{mini: 1}'],
    ['pack inconnu', '{"mini": 7.5, "giga": 3}'],
    ['prix nul', '{"mini": 0}'],
    ['prix en texte', '{"mini": "7.5"}'],
    ['trois décimales', '{"mini": 7.555}'],
  ])('%s : aucun prix envoyé, achat fermé', async (_name, value) => {
    if (value === undefined) delete process.env.FINANCE_PACK_PRICES_EUR_TTC;
    else process.env.FINANCE_PACK_PRICES_EUR_TTC = value;
    const res = await overview();
    expect(res.body).toMatchObject({ metered: true, balance: 20, paymentProvider: 'stripe', paymentEnabled: false, packs: [] });
    const buy = await checkout({ pack: 'mini' });
    expect([buy.status, buy.body.code]).toEqual([503, 'CARD_NOT_AVAILABLE']);
    expect(createSession).not.toHaveBeenCalled();
    expect((await sql('SELECT * FROM finance_credit_orders')).rows).toEqual([]);
  });

  it('achat fermé sans secret de webhook : un paiement ne pourrait pas être crédité', async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const res = await overview();
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    expect(res.body.paymentEnabled).toBe(false);
  });

  it('configurés : seuls les packs avec un prix, mêmes jetons qu’en RDC, aucun prix en dollars', async () => {
    const res = await overview();
    // 105 credits for 7.5, 575 for 30: 19.17 against 14 per euro.
    expect(res.body.packs).toEqual([
      { id: 'mini', credits: 105, eur: 7.5, bonusPercent: 0 },
      { id: 'pro', credits: 575, eur: 30, bonusPercent: 36 },
    ]);
    expect(res.body.paymentEnabled).toBe(true);
  });
});

describe('ouverture du paiement', () => {
  it('prix, jetons et entreprise viennent du serveur, jamais du navigateur', async () => {
    const res = await checkout({ pack: 'mini', amount: 0.01, credits: 99999, currency: 'USD', companyId: B });
    expect(res.body).toEqual({ reference: expect.any(String), method: 'card', url: 'https://checkout.stripe.test/pay' });
    const [params, options] = createSession.mock.calls[0];
    expect(params).toMatchObject({ mode: 'payment', client_reference_id: A, metadata: { orderId: res.body.reference, companyId: A, pack: 'mini' } });
    expect(params.payment_intent_data.metadata).toEqual(params.metadata);
    expect(params.line_items).toEqual([{ quantity: 1, price_data: expect.objectContaining({ currency: 'eur', unit_amount: 750 }) }]);
    expect(params.success_url).toBe(`https://erp.example/billing?tab=finance&card=success&order=${res.body.reference}`);
    expect(options.idempotencyKey).toContain(res.body.reference);
    expect(await order(res.body.reference)).toMatchObject({ company_id: A, credits: 105, amount_cents: 750, currency: 'EUR', status: 'pending' });
  });

  it('refusée à un employé, pour un pack inconnu ou sans prix ; Stripe en panne : 502', async () => {
    expect((await checkout({ pack: 'mini' }, A, 'STAFF')).status).toBe(403);
    expect((await checkout({ pack: 'giga' })).status).toBe(400);
    expect((await checkout({ pack: 'business' })).status).toBe(400);
    expect(createSession).not.toHaveBeenCalled();
    createSession.mockRejectedValueOnce(new Error('down'));
    expect((await checkout({ pack: 'mini' })).status).toBe(502);
    expect((await sql('SELECT status FROM finance_credit_orders')).rows).toEqual([{ status: 'failed' }]);
  });
});

describe('webhook : jetons accordés une seule fois', () => {
  it('payé : crédite, prolonge de 12 mois et ne touche pas à l’abonnement', async () => {
    const before = await company();
    const o = await ordered('mini');
    // Coming back from Stripe grants nothing by itself.
    expect((await orderStatus(o.id)).body).toEqual({ status: 'pending', credits: 105 });
    expect(await balance()).toBe(20);
    await completed(o.session);
    expect((await orderStatus(o.id)).body.status).toBe('paid');
    expect(await kinds()).toEqual([['welcome', 20], ['purchase', 105]]);
    const after = await company();
    expect(after.finance_credits_expire_at.getTime() - Date.now()).toBeGreaterThan(364 * 864e5);
    for (const field of ['plan_type', 'chosen_plan', 'is_premium', 'stripe_subscription_id', 'billing_provider', 'paid_until', 'trial_ends_at'])
      expect([field, after[field]]).toEqual([field, before[field]]);
  });

  it('signature fausse : rien', async () => {
    const o = await ordered('mini');
    expect((await post('checkout.session.completed', o.session, 'whsec_faux')).status).toBe(400);
    expect(await balance()).toBe(20);
  });

  it('même événement renvoyé, et autre événement pour la même session', async () => {
    const o = await ordered('mini');
    for (let i = 0; i < 3; i++) expect((await post('checkout.session.completed', o.session, WHSEC, 'evt_same')).status).toBe(200);
    expect((await post('checkout.session.async_payment_succeeded', o.session)).status).toBe(200);
    expect(await balance()).toBe(125);
  });

  it('dix événements simultanés, avec des débits en même temps', async () => {
    const o = await ordered('mini');
    const all = await Promise.all([
      ...Array.from({ length: 10 }, () => completed(o.session)),
      ...Array.from({ length: 4 }, (_, i) => consume(5, `parallel-${i}`)),
    ]);
    expect(all.map((r) => r.status)).toEqual(Array(14).fill(200));
    expect(await balance()).toBe(105);
    expect((await kinds()).filter(([k]: any) => k === 'purchase')).toHaveLength(1);
  });

  it('session terminée mais pas payée : rien, puis crédit à la confirmation différée', async () => {
    const o = await ordered('mini');
    await completed({ ...o.session, payment_status: 'unpaid' });
    expect([await balance(), (await order(o.id)).status]).toEqual([20, 'pending']);
    await completed({ ...o.session, payment_status: 'no_payment_required' });
    expect(await balance()).toBe(20);
    await post('checkout.session.async_payment_succeeded', o.session);
    expect(await balance()).toBe(125);
  });

  it('paiement différé refusé ou page expirée : commande close sans jetons', async () => {
    const failed = await ordered('mini');
    await post('checkout.session.async_payment_failed', { ...failed.session, payment_status: 'unpaid' });
    expect((await orderStatus(failed.id)).body.status).toBe('failed');
    const expired = await ordered('mini');
    await post('checkout.session.expired', { ...expired.session, payment_status: 'unpaid' });
    expect((await orderStatus(expired.id)).body.status).toBe('expired');
    expect(await balance()).toBe(20);
    // Never reopens or closes a paid order.
    const paid = await bought('mini');
    await post('checkout.session.expired', paid.session);
    expect((await order(paid.id)).status).toBe('paid');
  });

  it.each([
    ['montant', { amount_total: 1 }],
    ['devise', { currency: 'usd' }],
    ['entreprise', { client_reference_id: B }],
  ])('%s différent de la commande : aucun jeton, commande à vérifier', async (_name, change) => {
    const o = await ordered('mini');
    expect((await completed({ ...o.session, ...change })).status).toBe(200);
    expect([await balance(), (await order(o.id)).status]).toEqual([20, 'review']);
    expect(await sql('SELECT 1 FROM finance_credit_ledger WHERE company_id = $1', [B])).toMatchObject({ rows: [] });
  });

  it('pack ou entreprise changés dans les métadonnées : aucun jeton', async () => {
    for (const change of [{ pack: 'pro' }, { companyId: B }]) {
      const o = await ordered('mini');
      await completed({ ...o.session, metadata: { ...o.session.metadata, ...change } });
      expect((await order(o.id)).status).toBe('review');
    }
    expect([await balance(A), await balance(B)]).toEqual([20, 0]);
  });

  it('session d’une autre commande, commande inconnue, autre produit du compte Stripe : ignorés', async () => {
    const o = await ordered('mini');
    await completed({ ...o.session, id: 'cs_other' });
    await completed({ ...o.session, metadata: { ...o.session.metadata, orderId: USER } });
    await completed({ ...o.session, metadata: {} });
    await completed({ ...o.session, metadata: null });
    expect([await balance(), (await order(o.id)).status]).toEqual([20, 'pending']);
  });

  it('entreprise supprimée avant le paiement : la commande reste, à rembourser', async () => {
    const o = await ordered('mini', B);
    await sql('DELETE FROM companies WHERE id = $1', [B]);
    expect((await completed(o.session)).status).toBe(200);
    expect(await order(o.id)).toMatchObject({ status: 'review', company_id: null });
  });

  it('un événement d’abonnement ne donne jamais de jetons, même avec nos métadonnées', async () => {
    const o = await ordered('mini');
    const before = await company();
    // An unknown subscription: Stripe is asked in the subscription path only.
    await post('checkout.session.completed', { ...o.session, mode: 'subscription', subscription: null });
    await post('invoice.paid', { id: 'in_1', metadata: o.session.metadata, parent: null });
    await post('customer.subscription.updated', { id: 'sub_unknown', metadata: o.session.metadata });
    expect(await company()).toEqual(before);
    expect((await order(o.id)).status).toBe('pending');
  });
});

describe('cloisonnement et solde', () => {
  it('chaque entreprise ne voit et ne reçoit que ses jetons', async () => {
    const o = await bought('mini', A);
    expect((await orderStatus(o.id, B)).status).toBe(404);
    expect((await orderStatus('pas-un-uuid')).status).toBe(404);
    expect((await overview(B)).body).toMatchObject({ balance: 20, history: [expect.objectContaining({ kind: 'welcome' })] });
    expect([await balance(A), await balance(B)]).toEqual([125, 20]);
  });

  it('solde insuffisant : refus, lien vers la page des jetons, puis accepté après achat', async () => {
    const refused = await consume(30, 'needs-more');
    expect(refused.status).toBe(402);
    expect(refused.body).toMatchObject({
      balance: 20,
      billingUrl: 'https://erp.example/billing?tab=finance',
      exhaustedUrl: 'https://erp.example/billing?tab=finance&finance=credits_exhausted',
    });
    await bought('mini');
    expect((await consume(30, 'needs-more')).body).toMatchObject({ ok: true, charged: 30, balance: 95 });
  });
});

describe('remboursement et litige', () => {
  it('remboursement total : jetons du pack non utilisés retirés, une seule fois', async () => {
    const o = await bought('mini');
    await consume(50, 'used-some'); // 20 welcome first, then 30 of the pack
    const all = await Promise.all([refunded(o), refunded(o), refunded(o)]);
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await balance()).toBe(0);
    expect(await order(o.id)).toMatchObject({ status: 'refunded', reversed_credits: 75 });
    // The payment event sent again gives nothing back.
    await completed(o.session);
    expect(await balance()).toBe(0);
  });

  it('ne reprend jamais les jetons d’un autre pack', async () => {
    const first = await bought('mini');
    await consume(100, 'c1-of-100');
    await consume(25, 'c2-of-25'); // the first pack is fully spent
    const second = await bought('pro');
    await refunded(first);
    expect([await balance(), (await order(first.id)).reversed_credits]).toEqual([575, 0]);
    const third = await bought('mini');
    await refunded(second);
    expect(await balance()).toBe(105);
    await refunded(third);
    expect(await balance()).toBe(0);
  });

  it('remboursement du pack récent, puis de l’ancien', async () => {
    const first = await bought('mini');
    const second = await bought('pro');
    await consume(30, 'ten-of-first');
    await refunded(second);
    expect(await balance()).toBe(95);
    await refunded(first);
    expect(await balance()).toBe(0);
  });

  it('remboursement partiel : les jetons restent', async () => {
    const o = await bought('mini');
    await refunded(o, { refunded: false, amount_refunded: 100 });
    expect([await balance(), (await order(o.id)).status]).toEqual([125, 'paid']);
  });

  it('remboursement reçu avant le paiement : le paiement en retard ne donne rien', async () => {
    const o = await ordered('mini');
    await refunded(o);
    await completed(o.session);
    expect([await balance(), (await order(o.id)).status]).toEqual([20, 'refunded']);
  });

  it('remboursement d’un autre paiement ou d’un autre produit : ignoré', async () => {
    const o = await bought('mini');
    await refunded(o, { payment_intent: 'pi_other' });
    await refunded(o, { metadata: {} });
    expect(await balance()).toBe(125);
  });

  it('remboursement pendant des débits : jamais de solde négatif', async () => {
    const o = await bought('mini');
    await Promise.all([refunded(o), ...Array.from({ length: 12 }, (_, i) => consume(10, `race-${i}`))]);
    expect(await balance()).toBeGreaterThanOrEqual(0);
    expect(await balance()).toBeLessThanOrEqual(20);
  });

  it('litige ouvert : jetons retirés ; gagné : rendus ; chaque fois une seule fois', async () => {
    const o = await bought('mini');
    await disputed(o, 'needs_response');
    await disputed(o, 'needs_response');
    expect([await balance(), (await order(o.id)).status]).toEqual([20, 'disputed']);
    await disputed(o, 'won');
    await disputed(o, 'won');
    expect([await balance(), (await order(o.id)).status]).toEqual([125, 'paid']);
    // Refunded afterwards, as a gesture: taken back again.
    await refunded(o);
    expect(await balance()).toBe(20);
  });

  it('litige perdu, simple demande de renseignements, autre produit', async () => {
    const o = await bought('mini');
    await disputed(o, 'warning_needs_response');
    expect(await balance()).toBe(125);
    await disputed(o, 'lost');
    expect([await balance(), (await order(o.id)).status]).toEqual([20, 'disputed']);
    dispute = { id: 'dp_2', status: 'lost', payment_intent: { id: 'pi_other', metadata: {} } };
    expect((await post('charge.dispute.created', { id: 'dp_2' })).status).toBe(200);
    expect(await balance()).toBe(20);
  });

  it('litige reçu avant le paiement : Stripe doit le renvoyer', async () => {
    const o = await ordered('mini');
    expect((await disputed(o, 'needs_response')).status).toBe(500);
    await completed(o.session);
    expect((await disputed(o, 'needs_response')).status).toBe(200);
    expect(await balance()).toBe(20);
  });
});
