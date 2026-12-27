// Stripe subscription lifecycle: signed events posted to the real app, real SQL on a
// throwaway Postgres (PGlite). Stripe's API is a fake holding each subscription's state.
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import Stripe from 'stripe';
import { startPg } from './helpers/pglite';

let mockPg: ReturnType<typeof startPg>;
jest.mock('../src/config/db', () => {
  const run = (text: string, params?: any[]) => mockPg.query(text, params);
  // One connection only: transactions wait for each other, as with the row lock.
  let queue: Promise<unknown> = Promise.resolve();
  const connect = async () => {
    const previous = queue;
    let release!: () => void;
    queue = new Promise<void>((resolve) => (release = resolve));
    await previous;
    return { query: run, release };
  };
  return { db: { query: run, connect, end: jest.fn() } };
});

const WHSEC = 'whsec_lifecycle_test';
const PRICES = { STRIPE_PRICE_ENTREE: 'price_e', STRIPE_PRICE_STANDARD: 'price_s', STRIPE_PRICE_PRO: 'price_p' };
const COMPANY = '11111111-1111-4111-8111-111111111111';
const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);

let app: express.Express;
let retrieve: jest.SpyInstance;
let createSession: jest.SpyInstance;
let subs: Record<string, any>;
let eventCount = 0;

beforeAll(async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
  process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
  mockPg = startPg();
  // The columns of the production tables that billing uses.
  await mockPg.query(`
    CREATE TABLE companies (
      id uuid PRIMARY KEY, name varchar NOT NULL DEFAULT 'Test', country varchar DEFAULT 'BE', currency varchar DEFAULT 'USD',
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
      plan_type varchar DEFAULT 'entrée', chosen_plan varchar, is_premium boolean DEFAULT false,
      stripe_subscription_id varchar, trial_ends_at timestamp,
      billing_provider varchar(20), paid_until timestamptz, renewal_reminder_sent varchar(20));
    CREATE TABLE subscription_payments (company_id uuid, status varchar);
  `);
  /* eslint-disable @typescript-eslint/no-var-requires */
  app = require('../src/app').default;
  const { stripe } = require('../src/services/stripe.service');
  retrieve = jest.spyOn(stripe.subscriptions, 'retrieve');
  createSession = jest.spyOn(stripe.checkout.sessions, 'create');
}, 60_000);
afterAll(() => mockPg.stop());

beforeEach(async () => {
  Object.assign(process.env, PRICES);
  subs = {};
  retrieve.mockImplementation(async (id: string) => {
    if (!subs[id]) throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' });
    return structuredClone(subs[id]);
  });
  createSession.mockResolvedValue({ url: 'https://checkout.example' });
  await mockPg.query('DELETE FROM companies');
});

const setSub = (id: string, status: string, price = 'price_s', extra: any = {}) =>
  (subs[id] = {
    id,
    object: 'subscription',
    status,
    created: now(),
    trial_end: null,
    items: { data: [{ price: { id: price } }] },
    ...extra,
  });

async function company(fields: Record<string, any> = {}, id = COMPANY) {
  const all: Record<string, any> = { id, ...fields };
  const names = Object.keys(all);
  await mockPg.query(
    `INSERT INTO companies (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(all),
  );
}
async function row(id = COMPANY): Promise<any> {
  return (await mockPg.query('SELECT * FROM companies WHERE id = $1', [id])).rows[0];
}

function post(type: string, object: any, secret = WHSEC) {
  const payload = JSON.stringify({ id: `evt_${++eventCount}`, object: 'event', type, data: { object } });
  return request(app)
    .post('/api/webhooks/stripe')
    .set('Content-Type', 'application/json')
    .set('Stripe-Signature', Stripe.webhooks.generateTestHeaderString({ payload, secret }))
    .send(payload);
}
const checkout = (subscription: string | null, extra: any = {}) =>
  post('checkout.session.completed', {
    id: 'cs_1',
    mode: 'subscription',
    client_reference_id: COMPANY,
    subscription,
    ...extra,
  });
const invoice = (type: string, subscription: any) =>
  post(type, { id: 'in_1', parent: { type: 'subscription_details', subscription_details: { subscription } } });
const deleted = (id: string) => post('customer.subscription.deleted', { ...subs[id], id, status: 'canceled' });

const STRIPE_ACTIVE = {
  stripe_subscription_id: 'sub_1',
  is_premium: true,
  plan_type: 'standard',
  chosen_plan: 'standard',
};

async function expectUntouched(send: () => Promise<any> | request.Test, id = COMPANY) {
  const before = await row(id);
  const res = await send();
  expect(res.status).toBe(200);
  expect(await row(id)).toEqual(before);
}

describe('checkout.session.completed', () => {
  it('paiement immédiat : ouvre le plan acheté', async () => {
    await company();
    setSub('sub_1', 'active', 'price_p');
    expect((await checkout('sub_1')).status).toBe(200);
    expect(await row()).toMatchObject({
      is_premium: true, plan_type: 'pro', chosen_plan: 'pro',
      stripe_subscription_id: 'sub_1', billing_provider: 'stripe', trial_ends_at: null,
    });
  });

  it('essai : Pro pendant l’essai, plan choisi gardé, date de fin en UTC', async () => {
    await company();
    const end = now() + 30 * DAY;
    setSub('sub_1', 'trialing', 'price_e', { trial_end: end });
    await checkout('sub_1');
    expect(await row()).toMatchObject({ is_premium: true, plan_type: 'pro', chosen_plan: 'entrée' });
    const utc: any = await mockPg.query(`SELECT extract(epoch FROM trial_ends_at AT TIME ZONE 'UTC')::int AS e FROM companies`);
    expect(utc.rows[0].e).toBe(end);
  });

  it('prix inconnu : aucun plan « entrée » offert', async () => {
    await company();
    setSub('sub_1', 'active', 'price_other_product');
    await expectUntouched(() => checkout('sub_1'));
  });

  it('variables de prix manquantes : 500 pour que Stripe renvoie l’événement', async () => {
    await company();
    delete process.env.STRIPE_PRICE_PRO;
    setSub('sub_1', 'active', 'price_p');
    expect((await checkout('sub_1')).status).toBe(500);
    process.env.STRIPE_PRICE_PRO = 'price_p';
    expect((await checkout('sub_1')).status).toBe(200);
    expect((await row()).plan_type).toBe('pro');
  });

  it('Stripe injoignable : 500, rien n’est écrit, puis la nouvelle livraison réussit', async () => {
    await company();
    setSub('sub_1', 'active');
    retrieve.mockRejectedValueOnce(new Error('timeout'));
    const before = await row();
    expect((await checkout('sub_1')).status).toBe(500);
    expect(await row()).toEqual(before);
    expect((await checkout('sub_1')).status).toBe(200);
    expect((await row()).is_premium).toBe(true);
  });
});

describe('événements des autres produits du même compte Stripe', () => {
  it('200, aucune écriture, aucun appel à Stripe', async () => {
    await company(STRIPE_ACTIVE);
    const foreign = [
      () => checkout(null, { mode: 'payment', client_reference_id: null }),
      () => checkout('sub_x', { client_reference_id: null }),
      () => checkout('sub_x', { client_reference_id: 'booking-42' }),
      () => checkout('sub_x', { client_reference_id: '99999999-9999-4999-8999-999999999999' }),
      () => invoice('invoice.paid', 'sub_x'),
      () => invoice('invoice.payment_failed', 'sub_x'),
      () => post('invoice.paid', { id: 'in_2', parent: null }),
      () => deleted('sub_x'),
      () => post('customer.subscription.updated', { id: 'sub_x' }),
      () => post('payment_intent.succeeded', { id: 'pi_1' }),
    ];
    for (const send of foreign) await expectUntouched(send);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('signature fausse : 400, rien ne change', async () => {
    await company(STRIPE_ACTIVE);
    const before = await row();
    expect((await post('customer.subscription.deleted', { id: 'sub_1' }, 'whsec_autre')).status).toBe(400);
    expect(await row()).toEqual(before);
  });
});

describe('factures', () => {
  it('invoice.paid après l’essai : passe du Pro offert au plan choisi', async () => {
    await company({ ...STRIPE_ACTIVE, plan_type: 'pro' });
    setSub('sub_1', 'active', 'price_s', { trial_end: now() - 60 });
    await invoice('invoice.paid', 'sub_1');
    expect(await row()).toMatchObject({ is_premium: true, plan_type: 'standard', chosen_plan: 'standard' });
  });

  it('échec de paiement : accès gardé tant que Stripe réessaie, fermé en « unpaid », rouvert au paiement', async () => {
    await company(STRIPE_ACTIVE);
    setSub('sub_1', 'past_due');
    await invoice('invoice.payment_failed', 'sub_1');
    expect(await row()).toMatchObject({ is_premium: true, plan_type: 'standard' });

    subs.sub_1.status = 'unpaid';
    await invoice('invoice.payment_failed', 'sub_1');
    expect(await row()).toMatchObject({
      is_premium: false, plan_type: 'entrée', chosen_plan: 'standard', stripe_subscription_id: 'sub_1',
    });

    subs.sub_1.status = 'active';
    await invoice('invoice.paid', 'sub_1');
    expect(await row()).toMatchObject({ is_premium: true, plan_type: 'standard' });
  });

  it.each([
    ['actuelle, identifiant', { parent: { subscription_details: { subscription: 'sub_1' } } }],
    ['actuelle, objet', { parent: { subscription_details: { subscription: { id: 'sub_1' } } } }],
    ['ancienne, identifiant', { subscription: 'sub_1' }],
    ['ancienne, objet', { subscription: { id: 'sub_1' } }],
  ])('forme de facture %s', async (_name, shape) => {
    await company({ ...STRIPE_ACTIVE, is_premium: false });
    setSub('sub_1', 'active');
    await post('invoice.paid', { id: 'in_1', ...shape });
    expect((await row()).is_premium).toBe(true);
  });

  it('abonnement REM connu mais prix ancien : le plan ne bouge pas', async () => {
    await company(STRIPE_ACTIVE);
    setSub('sub_1', 'active', 'price_ancien');
    await invoice('invoice.paid', 'sub_1');
    expect(await row()).toMatchObject({ is_premium: true, plan_type: 'standard', chosen_plan: 'standard' });
  });

  it('customer.subscription.updated : changement de plan', async () => {
    await company(STRIPE_ACTIVE);
    setSub('sub_1', 'active', 'price_p');
    await post('customer.subscription.updated', { id: 'sub_1' });
    expect(await row()).toMatchObject({ plan_type: 'pro', chosen_plan: 'pro' });
  });
});

describe('customer.subscription.deleted', () => {
  it('ferme l’accès et libère l’entreprise', async () => {
    await company(STRIPE_ACTIVE);
    expect((await deleted('sub_1')).status).toBe(200);
    expect(await row()).toMatchObject({
      is_premium: false, plan_type: 'entrée', chosen_plan: 'standard', stripe_subscription_id: null,
    });
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('n’ouvre pas droit à un nouvel essai FlexPaie', async () => {
    await company();
    setSub('sub_1', 'active');
    await checkout('sub_1');
    await deleted('sub_1');
    const token = jwt.sign({ id: 'u1', companyId: COMPANY, role: 'ADMIN' }, process.env.JWT_SECRET!);
    const res = await request(app)
      .post('/api/billing/flexpaie/trial').set('Authorization', `Bearer ${token}`).send({ plan: 'pro' });
    expect(res.status).toBe(409);
  });
});

describe('doublons et désordre', () => {
  it('le même événement deux fois, ou deux à la fois, donne le même état', async () => {
    await company();
    setSub('sub_1', 'active');
    await Promise.all([checkout('sub_1'), invoice('invoice.paid', 'sub_1'), checkout('sub_1')]);
    const { updated_at: _a, ...first } = await row();
    await checkout('sub_1');
    const { updated_at: _b, ...second } = await row();
    expect(second).toEqual(first);
    expect(first.is_premium).toBe(true);
    await deleted('sub_1');
    await expectUntouched(() => deleted('sub_1'));
  });

  it('facture avant le checkout : ignorée, puis le checkout donne l’état réel', async () => {
    await company();
    setSub('sub_1', 'active');
    await expectUntouched(() => invoice('invoice.paid', 'sub_1'));
    await checkout('sub_1');
    expect((await row()).is_premium).toBe(true);
  });

  it('après la résiliation : checkout, facture payée ou modification en retard ne rouvrent rien', async () => {
    await company(STRIPE_ACTIVE);
    setSub('sub_1', 'canceled');
    await deleted('sub_1');
    await expectUntouched(() => checkout('sub_1'));
    await expectUntouched(() => invoice('invoice.paid', 'sub_1'));
    await expectUntouched(() => post('customer.subscription.updated', { id: 'sub_1', status: 'active' }));
  });

  it('un invoice.payment_failed en retard ne ferme pas un abonnement redevenu actif', async () => {
    await company(STRIPE_ACTIVE);
    setSub('sub_1', 'active');
    await invoice('invoice.payment_failed', 'sub_1');
    expect((await row()).is_premium).toBe(true);
  });

  it('un ancien abonnement remplacé ne touche plus l’entreprise', async () => {
    await company(STRIPE_ACTIVE);
    setSub('sub_1', 'active', 'price_s', { created: now() - 90 * DAY });
    setSub('sub_2', 'active', 'price_p');
    await checkout('sub_2');
    expect(await row()).toMatchObject({ stripe_subscription_id: 'sub_2', plan_type: 'pro' });
    await expectUntouched(() => checkout('sub_1')); // livraison tardive de l'ancien checkout
    await expectUntouched(() => invoice('invoice.payment_failed', 'sub_1'));
    await expectUntouched(() => deleted('sub_1'));
  });

  it('un nouvel abonnement remplace un ancien terminé ou introuvable', async () => {
    await company({ ...STRIPE_ACTIVE, stripe_subscription_id: 'sub_absent' });
    setSub('sub_2', 'active', 'price_p');
    await checkout('sub_2');
    expect(await row()).toMatchObject({ stripe_subscription_id: 'sub_2', plan_type: 'pro' });
  });
});

describe('entreprises que Stripe ne doit jamais couper', () => {
  const later = new Date(Date.now() + 40 * DAY * 1000);

  it('premium manuel sans abonnement Stripe', async () => {
    await company({ is_premium: true, plan_type: 'pro' });
    setSub('sub_1', 'canceled');
    await expectUntouched(() => deleted('sub_1'));
    await expectUntouched(() => invoice('invoice.payment_failed', 'sub_1'));
    await expectUntouched(() => checkout('sub_1'));
    await expectUntouched(() => post('customer.subscription.deleted', {}));
  });

  it('compte illimité', async () => {
    await company({ is_premium: true, plan_type: 'unlimited', stripe_subscription_id: 'sub_1' });
    setSub('sub_1', 'active');
    await expectUntouched(() => invoice('invoice.paid', 'sub_1'));
    await deleted('sub_1');
    expect(await row()).toMatchObject({ is_premium: true, plan_type: 'unlimited' });
  });

  it('période FlexPaie en cours : ni la fin ni le paiement Stripe ne la changent', async () => {
    await company({ ...STRIPE_ACTIVE, plan_type: 'pro', chosen_plan: 'pro', billing_provider: 'flexpaie', paid_until: later });
    setSub('sub_1', 'active');
    await expectUntouched(() => invoice('invoice.paid', 'sub_1'));
    await deleted('sub_1');
    expect(await row()).toMatchObject({
      is_premium: true, plan_type: 'pro', billing_provider: 'flexpaie', paid_until: later, stripe_subscription_id: null,
    });
  });

  it('Stripe résilié alors que des mois FlexPaie restent payés : FlexPaie reprend', async () => {
    await company({ ...STRIPE_ACTIVE, billing_provider: 'stripe', paid_until: later });
    await deleted('sub_1');
    expect(await row()).toMatchObject({ is_premium: true, plan_type: 'standard', billing_provider: 'flexpaie' });
  });

  it('FlexPaie expiré puis carte Stripe : la lecture de l’entreprise ne ferme plus l’accès', async () => {
    await company({ billing_provider: 'flexpaie', paid_until: new Date(Date.now() - DAY * 1000), chosen_plan: 'standard' });
    setSub('sub_1', 'active');
    await checkout('sub_1');
    const token = jwt.sign({ id: 'u1', companyId: COMPANY, role: 'ADMIN' }, process.env.JWT_SECRET!);
    const res = await request(app).get(`/api/auth/companies/${COMPANY}`).set('Authorization', `Bearer ${token}`);
    expect(res.body).toMatchObject({ is_premium: true, plan_type: 'standard', billing_provider: 'stripe' });
  });
});

describe('POST /api/stripe/checkout', () => {
  const buy = (planPriceId: any) =>
    request(app)
      .post('/api/stripe/checkout')
      .set('Authorization', `Bearer ${jwt.sign({ id: 'u1', companyId: COMPANY, role: 'ADMIN' }, process.env.JWT_SECRET!)}`)
      .send({ planPriceId });

  it('refuse un prix inconnu, absent ou « undefined »', async () => {
    await company();
    delete process.env.STRIPE_PRICE_PRO;
    for (const price of ['price_other_product', undefined, 'undefined']) expect((await buy(price)).status).toBe(400);
    expect(createSession).not.toHaveBeenCalled();
  });

  it('accepte un prix REM', async () => {
    await company();
    const res = await buy('price_s');
    expect(res.body).toEqual({ url: 'https://checkout.example' });
    expect(createSession.mock.calls[0][0]).toMatchObject({
      client_reference_id: COMPANY,
      success_url: expect.stringContaining('chosen_plan=standard'),
    });
  });
});
