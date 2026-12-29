// Company deletion: real SQL with the production foreign keys (PGlite), fake Stripe.
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { startPg } from './helpers/pglite';

let mockPg: ReturnType<typeof startPg>;
jest.mock('../src/config/db', () => {
  const run = (text: string, params?: any[]) => mockPg.query(text, params);
  return { db: { query: run, connect: async () => ({ query: run, release: () => undefined }), end: jest.fn() } };
});

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const TABLES = ['companies', 'users', 'resellers', 'clients', 'products', 'documents', 'document_items', 'credit_notes', 'reseller_stocks'];
let app: any;
let cancel: jest.SpyInstance;

beforeAll(async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
  mockPg = startPg();
  await mockPg.query(`
    CREATE TABLE companies (id uuid PRIMARY KEY, plan_type varchar, stripe_subscription_id varchar);
    CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid REFERENCES companies ON DELETE CASCADE);
    CREATE TABLE resellers (id uuid PRIMARY KEY, company_id uuid REFERENCES companies ON DELETE CASCADE);
    CREATE TABLE clients (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid REFERENCES companies ON DELETE CASCADE);
    CREATE TABLE products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid REFERENCES companies ON DELETE CASCADE);
    CREATE TABLE documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid REFERENCES companies ON DELETE CASCADE,
      client_id uuid REFERENCES clients ON DELETE RESTRICT, reseller_id uuid REFERENCES resellers ON DELETE SET NULL);
    CREATE TABLE document_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), document_id uuid REFERENCES documents ON DELETE CASCADE,
      product_id uuid REFERENCES products ON DELETE RESTRICT);
    CREATE TABLE credit_notes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid REFERENCES companies ON DELETE CASCADE,
      document_id uuid REFERENCES documents ON DELETE RESTRICT);
    CREATE TABLE reseller_stocks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), reseller_id uuid REFERENCES users, product_id uuid REFERENCES products);
  `);
  app = require('../src/app').default;
  cancel = jest.spyOn(require('../src/services/stripe.service').stripe.subscriptions, 'cancel');
}, 60_000);
afterAll(() => mockPg.stop());

beforeEach(async () => {
  cancel.mockResolvedValue({});
  await mockPg.query('TRUNCATE companies CASCADE');
  for (const id of [A, B]) {
    await mockPg.query("INSERT INTO companies VALUES ($1, 'pro', $2)", [id, id === A ? 'sub_a' : null]);
    const user = (await mockPg.query('INSERT INTO users (company_id) VALUES ($1) RETURNING id', [id])).rows[0].id;
    await mockPg.query('INSERT INTO resellers VALUES ($1, $2)', [user, id]);
    const client = (await mockPg.query('INSERT INTO clients (company_id) VALUES ($1) RETURNING id', [id])).rows[0].id;
    const product = (await mockPg.query('INSERT INTO products (company_id) VALUES ($1) RETURNING id', [id])).rows[0].id;
    const doc = (await mockPg.query('INSERT INTO documents (company_id, client_id, reseller_id) VALUES ($1, $2, $3) RETURNING id', [id, client, user])).rows[0].id;
    await mockPg.query('INSERT INTO document_items (document_id, product_id) VALUES ($1, $2)', [doc, product]);
    await mockPg.query('INSERT INTO credit_notes (company_id, document_id) VALUES ($1, $2)', [id, doc]);
    await mockPg.query('INSERT INTO reseller_stocks (reseller_id, product_id) VALUES ($1, $2)', [user, product]);
  }
});

const counts = async () => {
  const all: number[] = [];
  for (const t of TABLES) all.push(Number((await mockPg.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n));
  return all;
};
const both = TABLES.map(() => 2);
const onlyB = TABLES.map(() => 1);
const remove = (role: string, path = '/api/auth/companies/danger-delete') =>
  request(app).delete(path).set('Authorization', `Bearer ${jwt.sign({ id: 'u1', companyId: A, role }, process.env.JWT_SECRET!)}`);

describe.each(['/api/auth/companies/danger-delete', '/api/stripe/cancel-account'])('DELETE %s', (path) => {
  it.each(['STAFF', 'RESELLER', ''])('refuse le rôle « %s »', async (role) => {
    expect((await remove(role, path)).status).toBe(403);
    expect(await counts()).toEqual(both);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('administrateur : arrête Stripe et efface sa seule entreprise', async () => {
    expect((await remove('ADMIN', path)).status).toBe(200);
    expect(cancel).toHaveBeenCalledWith('sub_a');
    expect(await counts()).toEqual(onlyB);
  });
});

it('Stripe refuse : rien n’est effacé', async () => {
  cancel.mockRejectedValue(new Error('timeout'));
  expect((await remove('ADMIN')).status).toBe(500);
  expect(await counts()).toEqual(both);
});

it('abonnement déjà terminé chez Stripe : la suppression continue', async () => {
  cancel.mockRejectedValue(Object.assign(new Error('No such subscription'), { code: 'resource_missing' }));
  expect((await remove('ADMIN')).status).toBe(200);
  expect(await counts()).toEqual(onlyB);
});

it('échec de la base : rien n’est effacé et Stripe n’est pas touché', async () => {
  await mockPg.query('CREATE TABLE extra (user_id uuid REFERENCES users)');
  await mockPg.query('INSERT INTO extra SELECT id FROM users');
  expect((await remove('ADMIN')).status).toBe(500);
  expect(await counts()).toEqual(both);
  expect(cancel).not.toHaveBeenCalled();
  await mockPg.query('DROP TABLE extra');
});

it('compte illimité : refusé', async () => {
  await mockPg.query("UPDATE companies SET plan_type = 'unlimited' WHERE id = $1", [A]);
  expect((await remove('ADMIN')).status).toBe(403);
  expect(await counts()).toEqual(both);
});
