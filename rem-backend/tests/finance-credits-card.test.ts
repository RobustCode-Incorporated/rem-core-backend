// REM Finance credit packs paid by card: signed events posted to the real app, the real
// migration on a real Postgres engine. By default PGlite (one connection); for true
// row-lock concurrency, a local server:
//   CREDITS_TEST_DATABASE_URL='postgres://user:pass@127.0.0.1:5432/postgres' npx jest finance-credits-card
import { once } from 'events';
import { readFileSync } from 'fs';
import path from 'path';
import request from 'supertest';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import Stripe from 'stripe';
import { startPg } from './helpers/pglite';
import { LEGAL_COLUMNS } from '../src/services/companyLegal.service';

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

// A fictional seller: the real one, and its VAT regime, only exist in the configuration.
const SELLER = { name: 'Éditeur Test SARL', address: 'Rue Test 1', city: 'Testville', country: 'CD', rccm: 'CD/TST/RCCM/00-0', nif: 'A0000000T', vatNumber: 'BE0123456749', timeZone: 'Europe/Brussels' };
const VAT21 = { regime: 'vat', rate: 21 };
const seller = (taxRules: any[] = [VAT21], extra: object = {}) => (process.env.FINANCE_INVOICE_SELLER = JSON.stringify({ ...SELLER, ...extra, taxRules }));

let app: Server;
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
      closed_at timestamptz, billing_provider varchar(20), paid_until timestamptz, renewal_reminder_sent varchar(20));
    ${LEGAL_COLUMNS.filter((c) => c !== 'legal_country')
      .map((c) => `ALTER TABLE companies ADD COLUMN ${c} ${c === 'vat_liable' ? 'boolean' : c === 'prices_include_vat' ? 'boolean NOT NULL DEFAULT true' : c === 'vat_rate' ? 'numeric(5, 2)' : 'varchar(250)'};`)
      .join('\n')}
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
  // One server on 127.0.0.1: by default supertest opens one per request on every address, and
  // another program already listening on 127.0.0.1 at that port would get the request.
  app = require('../src/app').default.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const { stripe } = require('../src/config/stripe');
  createSession = jest.spyOn(stripe.checkout.sessions, 'create');
  subscriptions = jest.spyOn(stripe.subscriptions, 'retrieve');
  jest.spyOn(stripe.disputes, 'retrieve').mockImplementation(async () => structuredClone(dispute));
}, 60_000);
afterAll(async () => {
  app.close();
  await stop();
});

beforeEach(async () => {
  process.env.FINANCE_PACK_PRICES_EUR_TTC = JSON.stringify(PRICES);
  seller();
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
  await sql('DELETE FROM finance_invoices WHERE invoice_id IS NOT NULL');
  await sql('DELETE FROM finance_invoices');
  await sql('DELETE FROM finance_invoice_counters');
  await sql('DELETE FROM finance_credit_orders');
  await sql('DELETE FROM companies');
  await sql(`INSERT INTO companies (id, country, currency, plan_type, is_premium, stripe_subscription_id, billing_provider)
             VALUES ('${A}', 'Belgique', 'EUR', 'standard', true, 'sub_a', 'stripe'), ('${B}', 'België', 'USD', 'entrée', false, NULL, NULL)`);
  await identity(A, { legal_name: 'Client A SRL', legal_bce: '0417.497.106', legal_vat_number: 'BE0417497106', vat_liable: true });
  await identity(B, { legal_name: 'Client B', legal_bce: '0123.456.749', vat_liable: false });
});

const identity = async (id: string, values: Record<string, unknown>) => {
  const all: Record<string, unknown> = { legal_country: 'BE', legal_address: 'Rue du Client 2', legal_postal_code: '1000', legal_city: 'Bruxelles', ...values };
  const keys = Object.keys(all);
  await sql(`UPDATE companies SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...Object.values(all)]);
};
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
  // Numbers follow one another without a gap, and every credited order has its invoice.
  for (const kind of ['invoice', 'credit_note']) {
    const numbers = (await sql('SELECT sequence FROM finance_invoices WHERE kind = $1 ORDER BY sequence', [kind])).rows.map((r: any) => Number(r.sequence));
    expect(numbers).toEqual(numbers.map((_: number, i: number) => i + 1));
  }
  const without = await sql(`SELECT o.id FROM finance_credit_orders o LEFT JOIN finance_invoices f ON f.order_id = o.id AND f.kind = 'invoice'
                              WHERE o.status IN ('paid', 'disputed') AND f.id IS NULL`);
  expect(without.rows).toEqual([]);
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
    expect(res.body).toMatchObject({ metered: false, paused: true, balance: 0, paymentProvider: 'stripe', paymentEnabled: false, packs: [] });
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

const documents = async (orderId?: string) =>
  (await sql(`SELECT * FROM finance_invoices WHERE $1::uuid IS NULL OR order_id = $1::uuid ORDER BY kind DESC, sequence`, [orderId ?? null])).rows;
const cents = (d: any) => [d.net_cents, d.vat_cents, d.gross_cents].map(Number);
const invoices = (companyId = A, role = 'ADMIN', id = '') =>
  request(app).get(`/api/billing/finance-credits/invoices${id && `/${id}`}`).set('Authorization', bearer(companyId, role));

describe('facture : configuration du vendeur', () => {
  const REVERSE = { customerHasVatNumber: true, regime: 'reverse_charge', customerPays: 'listed_price_without_vat', listedPriceVatRate: 21, mention: 'Autoliquidation (test)' };
  const NONE = { regime: 'none', customerPays: 'listed_price', mention: 'Sans TVA (test)' };

  it.each([
    ['absente', () => { delete process.env.FINANCE_INVOICE_SELLER; }],
    ['JSON illisible', () => { process.env.FINANCE_INVOICE_SELLER = '{'; }],
    ['nom manquant', () => seller([VAT21], { name: '' })],
    ['exemple de la documentation non rempli', () => seller([VAT21], { name: '<dénomination>' })],
    ['champ inconnu', () => seller([VAT21], { vat: 'x' })],
    ['aucun numéro d’identification', () => seller([NONE], { rccm: '', nif: '', vatNumber: '' })],
    ['TVA sans numéro de TVA du vendeur', () => seller([VAT21], { vatNumber: '' })],
    ['numéro de TVA belge faux', () => seller([VAT21], { vatNumber: 'BE0123456789' })],
    ['TVA sans taux', () => seller([{ regime: 'vat' }])],
    ['TVA à 0 %', () => seller([{ regime: 'vat', rate: 0 }])],
    ['sans règle', () => seller([])],
    ['régime inconnu', () => seller([{ regime: 'exempt' }])],
    ['sans TVA, sans mention', () => seller([{ ...NONE, mention: '' }])],
    ['sans TVA, sans dire ce que paie le client', () => seller([{ regime: 'none', mention: 'x' }])],
    ['prix sans TVA, sans le taux à retirer', () => seller([{ ...NONE, customerPays: 'listed_price_without_vat' }])],
    ['autoliquidation pour un client sans numéro de TVA', () => seller([{ ...REVERSE, customerHasVatNumber: undefined }])],
    ['fuseau inconnu', () => seller([VAT21], { timeZone: 'Mars/Base' })],
    ['aucune règle pour ce client', () => seller([{ ...VAT21, customerCountry: 'ZZ' }])],
  ])('%s : achat fermé, aucun prix', async (_name, configure) => {
    configure();
    expect((await overview()).body).toMatchObject({ metered: false, paused: true, balance: 0, paymentEnabled: false, packs: [], tax: null, missingIdentity: [] });
    const buy = await checkout({ pack: 'mini' });
    expect([buy.status, buy.body.code]).toEqual([503, 'CARD_NOT_AVAILABLE']);
    expect(createSession).not.toHaveBeenCalled();
  });

  it('TVA : le client paie le prix de la grille, la TVA en est extraite', async () => {
    expect((await overview()).body.tax).toEqual({ regime: 'vat', rate: '21.00', mention: '' });
    const o = await bought('mini');
    const [doc] = await documents(o.id);
    expect(doc).toMatchObject({ number: 'RF-000001', regime: 'vat', vat_rate: '21.00' });
    expect(cents(doc)).toEqual([620, 130, 750]);
  });

  it('autoliquidation : assujetti sans TVA et prix diminué, l’autre client selon sa règle', async () => {
    seller([REVERSE, NONE], { vatNumber: '' });
    const a = await overview(A);
    expect(a.body.packs.map((p: any) => p.eur)).toEqual([6.2, 24.79]);
    expect(a.body.tax).toMatchObject({ regime: 'reverse_charge', rate: null });
    expect((await overview(B)).body.packs.map((p: any) => p.eur)).toEqual([7.5, 30]);
    const oa = await bought('mini', A);
    expect(oa.session.amount_total).toBe(620);
    const ob = await bought('mini', B);
    expect(ob.session.amount_total).toBe(750);
    const [da] = await documents(oa.id), [db] = await documents(ob.id);
    expect([da.regime, da.mention, da.vat_rate, ...cents(da)]).toEqual(['reverse_charge', 'Autoliquidation (test)', null, 620, 0, 620]);
    expect([db.regime, db.mention, db.vat_rate, ...cents(db)]).toEqual(['none', 'Sans TVA (test)', null, 750, 0, 750]);
    const shown = (await invoices(A, 'ADMIN', da.id)).body.data;
    expect(shown).toMatchObject({ vat_liable: false, vat_mention: 'Autoliquidation (test)', totals: { vat: '0.00', gross: '6.20', breakdown: [] } });
  });

  // Net and VAT worked out by hand from the gross: net = round(gross / 1.21).
  it.each([
    ['decouverte', 9.9, 818, 172], ['mini', 19.9, 1645, 345], ['essentiel', 49, 4050, 850],
    ['pro', 99, 8182, 1718], ['business', 249, 20579, 4321], ['entreprise', 495, 40909, 8591],
  ])('montants au centime : %s', async (pack, price, net, vat) => {
    process.env.FINANCE_PACK_PRICES_EUR_TTC = JSON.stringify({ [pack]: price });
    const o = await bought(pack);
    expect(o.session.amount_total).toBe(net + vat);
    expect(cents((await documents(o.id))[0])).toEqual([net, vat, net + vat]);
  });

  it('la base refuse une TVA sans numéro du vendeur', async () => {
    const o = await bought('mini');
    await expect(sql(`UPDATE finance_invoices SET seller = seller - 'vat_number' WHERE order_id = $1`, [o.id])).rejects.toThrow(/check/i);
  });
});

describe('facture : identité du client', () => {
  it('incomplète : demandée avant le paiement, champs manquants indiqués', async () => {
    await identity(A, { legal_address: null, legal_vat_number: null });
    const o = await overview();
    expect(o.body).toMatchObject({ paymentEnabled: true, missingIdentity: ['legal_address', 'legal_vat_number'], tax: null });
    expect(o.body.packs[0].eur).toBe(7.5);
    const buy = await checkout({ pack: 'mini' });
    expect([buy.status, buy.body.code, buy.body.missing]).toEqual([409, 'IDENTITY_INCOMPLETE', ['legal_address', 'legal_vat_number']]);
    expect(createSession).not.toHaveBeenCalled();
    expect((await sql('SELECT 1 FROM finance_credit_orders')).rows).toEqual([]);
  });

  it('incomplète, et le prix en dépend : aucun prix affiché', async () => {
    seller([{ customerHasVatNumber: true, regime: 'reverse_charge', customerPays: 'listed_price_without_vat', listedPriceVatRate: 21, mention: 'x' }, VAT21]);
    await identity(A, { legal_vat_number: null });
    expect((await overview()).body).toMatchObject({ paymentEnabled: true, packs: [], missingIdentity: ['legal_vat_number'] });
  });

  it('ce qui ne sert qu’à ses propres factures n’est pas exigé', async () => {
    await identity(A, { vat_rate: null });
    expect((await overview()).body.missingIdentity).toEqual([]);
  });

  it('figée à la commande : ni le client ni la configuration ne changent la facture ensuite', async () => {
    const o = await ordered('mini');
    await identity(A, { legal_name: 'Autre nom' });
    delete process.env.FINANCE_INVOICE_SELLER;
    delete process.env.FINANCE_PACK_PRICES_EUR_TTC;
    await completed(o.session);
    const [doc] = await documents(o.id);
    expect(doc.customer).toMatchObject({ name: 'Client A SRL', vat_number: 'BE0417497106', bce: '0417.497.106', city: 'Bruxelles' });
    expect(doc.seller).toMatchObject({ name: 'Éditeur Test SARL', vat_number: 'BE0123456749' });
    expect(cents(doc)).toEqual([620, 130, 750]);
  });
});

describe('facture : numérotation', () => {
  it('même paiement reçu dix fois en même temps : une facture, un numéro', async () => {
    const o = await ordered('mini');
    await Promise.all(Array.from({ length: 10 }, () => completed(o.session)));
    expect((await documents()).map((d: any) => d.number)).toEqual(['RF-000001']);
    expect((await sql('SELECT last_number FROM finance_invoice_counters')).rows).toEqual([{ last_number: 1 }]);
  });

  it('douze paiements simultanés de deux entreprises : douze numéros qui se suivent', async () => {
    const orders = [];
    for (let i = 0; i < 12; i++) orders.push(await ordered('mini', i % 2 ? A : B));
    const all = await Promise.all(orders.map((o) => completed(o.session)));
    expect(all.map((r) => r.status)).toEqual(Array(12).fill(200));
    expect(await documents()).toHaveLength(12); // sequence without gap: checked after each test
  });

  it('échec pendant l’émission : ni jetons, ni numéro perdu ; Stripe renvoie et tout passe', async () => {
    const o = await ordered('mini');
    await sql(`ALTER TABLE finance_invoices ADD CONSTRAINT test_break CHECK (gross_cents <> 750)`);
    try {
      expect((await completed(o.session)).status).toBe(500);
    } finally {
      await sql('ALTER TABLE finance_invoices DROP CONSTRAINT test_break');
    }
    expect([await balance(), (await order(o.id)).status]).toEqual([20, 'pending']);
    expect((await sql('SELECT * FROM finance_invoice_counters')).rows).toEqual([]);
    await completed(o.session);
    expect((await documents()).map((d: any) => d.number)).toEqual(['RF-000001']);
    expect(await balance()).toBe(125);
  });

  it('pas de facture sans jetons : refusé, à vérifier, remboursé avant le paiement', async () => {
    const review = await ordered('mini');
    await completed({ ...review.session, amount_total: 1 });
    const early = await ordered('mini');
    await refunded(early);
    await completed(early.session);
    const failed = await ordered('mini');
    await post('checkout.session.async_payment_failed', { ...failed.session, payment_status: 'unpaid' });
    expect(await documents()).toEqual([]);
  });
});

describe('avoir', () => {
  it('remboursement total : un seul avoir, du montant exact', async () => {
    const o = await bought('mini');
    await Promise.all([refunded(o), refunded(o), refunded(o)]);
    const [invoice, note, ...rest] = await documents(o.id);
    expect(rest).toEqual([]);
    expect(note).toMatchObject({ kind: 'credit_note', number: 'RFA-000001', invoice_id: invoice.id, reason: 'Remboursement total', seller: invoice.seller, customer: invoice.customer });
    expect(cents(note)).toEqual(cents(invoice));
  });

  it('remboursements partiels : cumul de Stripe, doublons et désordre ; la somme fait la facture', async () => {
    const o = await bought('mini');
    for (const total of [100, 100, 333, 200]) await refunded(o, { refunded: false, amount_refunded: total });
    expect([await balance(), (await order(o.id)).status]).toEqual([125, 'paid']);
    await refunded(o);
    const [invoice, ...notes] = await documents(o.id);
    expect(notes.map((n: any) => n.gross_cents)).toEqual([100, 233, 417]);
    expect(notes.map((n: any) => n.reason)).toEqual(Array(3).fill('Remboursement partiel'));
    expect([0, 1, 2].map((i) => notes.reduce((t: number, n: any) => t + cents(n)[i], 0))).toEqual(cents(invoice));
    expect(await balance()).toBe(20);
  });

  it('remboursement partiel avant le paiement : à renvoyer, puis avoir', async () => {
    const o = await ordered('mini');
    const partial = { refunded: false, amount_refunded: 100 };
    expect((await refunded(o, partial)).status).toBe(500);
    await completed(o.session);
    expect((await refunded(o, partial)).status).toBe(200);
    expect((await documents(o.id)).map((d: any) => d.gross_cents)).toEqual([750, 100]);
  });

  it('un litige seul n’émet pas d’avoir ; un remboursement ensuite, oui', async () => {
    const o = await bought('mini');
    await disputed(o, 'needs_response');
    await disputed(o, 'lost');
    expect(await documents(o.id)).toHaveLength(1);
    await refunded(o);
    expect((await documents(o.id)).map((d: any) => d.kind)).toEqual(['invoice', 'credit_note']);
  });
});

describe('consultation des factures', () => {
  it('administrateur seulement, et seulement ses factures', async () => {
    const a = await bought('mini', A);
    await bought('pro', B);
    await refunded(a);
    const list = (await invoices(A)).body.data;
    expect(list).toEqual([{
      id: expect.any(String), number: 'RF-000001', date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), currency: 'EUR', gross: '7.50', credits: 105,
      creditNotes: [expect.objectContaining({ number: 'RFA-000001', gross: '7.50' })],
    }]);
    const doc = await invoices(A, 'ADMIN', list[0].id);
    expect(doc.body.data).toMatchObject({
      invoice_number: 'RF-000001', issued: true, vat_liable: true, reference: a.id, credit_note: null,
      totals: { net: '6.20', vat: '1.30', gross: '7.50', breakdown: [{ rate: '21.00', net: '6.20', vat: '1.30', gross: '7.50' }] },
      lines: [expect.objectContaining({ description: 'REM Finance : pack de 105 jetons', quantity: 1 })],
    });
    expect(doc.body.data.issuer.time_zone).toBeUndefined();
    const note = await invoices(A, 'ADMIN', list[0].creditNotes[0].id);
    expect(note.body.data.credit_note).toMatchObject({ invoice_number: 'RF-000001', reason: 'Remboursement total' });

    expect((await invoices(B, 'ADMIN', list[0].id)).status).toBe(404);
    expect((await invoices(A, 'ADMIN', 'pas-un-uuid')).status).toBe(404);
    for (const id of ['', list[0].id]) expect((await invoices(A, 'STAFF', id)).status).toBe(403);
    expect((await request(app).get('/api/billing/finance-credits/invoices')).status).toBe(401);
  });

  it('entreprise supprimée : facture gardée et complète, avoir encore possible', async () => {
    const o = await bought('mini');
    await sql('DELETE FROM companies WHERE id = $1', [A]);
    await refunded(o);
    const docs = await documents(o.id);
    expect(docs.map((d: any) => [d.kind, d.company_id, d.customer.name])).toEqual([['invoice', null, 'Client A SRL'], ['credit_note', null, 'Client A SRL']]);
    await expect(sql('DELETE FROM finance_credit_orders WHERE id = $1', [o.id])).rejects.toThrow();
  });
});

describe('comptage des entreprises en euros : seulement quand la vente est ouverte', () => {
  const closings: [string, () => void][] = [
    ['prix', () => { delete process.env.FINANCE_PACK_PRICES_EUR_TTC; }],
    ['vendeur', () => { delete process.env.FINANCE_INVOICE_SELLER; }],
    ['règle pour ce client', () => { seller([{ ...VAT21, customerCountry: 'ZZ' }]); }],
    ['webhook Stripe', () => { delete process.env.STRIPE_WEBHOOK_SECRET; }],
  ];
  const internalStatus = (id = A) => request(app).get(`/api/internal/finance-credits/${id}`).set('Authorization', `Bearer ${METER}`);
  afterEach(() => { process.env.STRIPE_WEBHOOK_SECRET = WHSEC; });

  it.each(closings)('sans %s : usage libre, ni jetons de bienvenue ni écriture ; puis comptage dès l’ouverture', async (_name, close) => {
    close();
    expect((await internalStatus()).body).toMatchObject({ metered: false, balance: 0 });
    for (let i = 0; i < 3; i++) expect((await consume(100, `free-${i}`)).body).toEqual({ ok: true, charged: 0, balance: 0, metered: false });
    expect(await kinds()).toEqual([]);
    expect((await company()).finance_credits_expire_at).toBeNull();
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    process.env.FINANCE_PACK_PRICES_EUR_TTC = JSON.stringify(PRICES);
    seller();
    expect((await consume(5, 'first-paid')).body).toMatchObject({ charged: 5, balance: 15, metered: true });
    expect([...(await kinds())].sort()).toEqual([['consume', -5], ['welcome', 20]]);
  });

  it('identité incomplète mais vente ouverte : comptée, elle peut acheter en la complétant', async () => {
    await identity(A, { legal_address: null });
    expect((await internalStatus()).body).toMatchObject({ metered: true, balance: 20 });
  });

  it('vente refermée puis rouverte, plusieurs fois : aucun jeton perdu ni offert deux fois, jamais de blocage', async () => {
    await bought('mini');
    await consume(5, 'before-close');
    for (let i = 0; i < 3; i++) {
      delete process.env.FINANCE_PACK_PRICES_EUR_TTC;
      expect((await consume(100, `closed-${i}`)).body).toEqual({ ok: true, charged: 0, balance: 120, metered: false });
      expect((await overview()).body).toMatchObject({ metered: false, paused: true, balance: 120 });
      expect((await overview()).body.history).toHaveLength(3);
      process.env.FINANCE_PACK_PRICES_EUR_TTC = JSON.stringify(PRICES);
      expect((await internalStatus()).body).toMatchObject({ metered: true, balance: 120 });
    }
    expect(await kinds()).toHaveLength(3);
  });

  it('pendant la fermeture : une action échouée est rendue, un paiement en cours est crédité, les factures restent lisibles', async () => {
    const o = await ordered('mini');
    await consume(5, 'will-fail');
    delete process.env.FINANCE_PACK_PRICES_EUR_TTC;
    const back = await request(app).post('/api/internal/finance-credits/refund').set('Authorization', `Bearer ${METER}`).send({ erpCompanyId: A, idempotencyKey: 'will-fail' });
    expect(back.body).toMatchObject({ ok: true, refunded: 5, balance: 20 });
    await completed(o.session);
    expect(await balance()).toBe(125);
    expect((await invoices()).body.data).toHaveLength(1);
  });
});
