// Company closing: real SQL on the structure of production with its migrations (PGlite), fake Stripe.
import { readFileSync } from 'fs';
import path from 'path';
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
const TABLES = ['companies', 'users', 'user_identities', 'resellers', 'clients', 'products', 'reseller_stocks', 'documents', 'document_items', 'credit_notes', 'credit_note_items', 'company_logos', 'subscription_payments'];
const LEGAL = {
  legal_country: 'CD', legal_name: 'Congo SARL', legal_address: '1 av. du Test', legal_city: 'Kinshasa',
  legal_nif: 'A0000000X', legal_rccm: 'CD/KNG/RCCM/00-B-00000', vat_liable: true, vat_rate: '16', prices_include_vat: true,
};
let app: any;
let cancel: jest.SpyInstance;
const users: Record<string, string> = {};
const read = (f: string) => readFileSync(path.join(__dirname, f), 'utf8');
const token = (id: string, companyId: string, role: string) => `Bearer ${jwt.sign({ id, companyId, role }, process.env.JWT_SECRET!)}`;
const admin = (c = A) => token(users[c], c, 'ADMIN');

beforeAll(async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
  mockPg = startPg();
  await mockPg.query(read('fixtures/base-schema.sql'));
  for (const m of ['004_legal_invoices', '005_credit_notes', '006_fiscal_records', '006b_fiscal_records_lock', '007_idempotency', '008_sale_seller', '009_stock_movements']) await mockPg.query(read(`../migrations/${m}.sql`));
  app = require('../src/app').default;
  cancel = jest.spyOn(require('../src/services/stripe.service').stripe.subscriptions, 'cancel');
}, 60_000);
afterAll(() => mockPg.stop());

/** Two companies, each with an invoice and its credit note, a sale without invoice, a quote and a draft. */
beforeEach(async () => {
  cancel.mockResolvedValue({});
  await mockPg.query(`SET session_replication_role = replica;
    TRUNCATE companies, fiscal_audit_log, fiscal_audit_heads, fiscal_closings CASCADE;
    SET session_replication_role = origin`);
  for (const id of [A, B]) {
    const n = id === A ? 'a' : 'b';
    const one = async (text: string, params: any[]) => (await mockPg.query(text, params)).rows[0]?.id;
    await mockPg.query("INSERT INTO companies (id, name, country, is_premium, plan_type, stripe_subscription_id) VALUES ($1, $2, 'RDC', true, 'pro', $3)", [id, n, id === A ? 'sub_a' : null]);
    const user = (role: string) => one("INSERT INTO users (company_id, first_name, last_name, email, role, password_hash) VALUES ($1, 'Jo', $2, $3, $2, 'x') RETURNING id", [id, role, `${role}.${n}@example.org`]);
    users[id] = await user('ADMIN');
    const staff = await user('STAFF');
    await mockPg.query("INSERT INTO user_identities (user_id, provider, subject, email) VALUES ($1, 'google', $2, 'x')", [users[id], n]);
    await mockPg.query("INSERT INTO resellers (id, company_id, name, email, password_hash, latitude) VALUES ($1, $2, 'Dépôt', $3, 'x', 4.3)", [staff, id, `d.${n}@example.org`]);
    const product = (name: string) => one("INSERT INTO products (company_id, name, purchase_price, selling_price, stock_quantity) VALUES ($1, $2, 1, 10, 100) RETURNING id", [id, name]);
    const [sold] = [await product('vendu'), await product('jamais vendu')];
    await mockPg.query('INSERT INTO reseller_stocks (reseller_id, product_id, quantity) VALUES ($1, $2, 50)', [staff, sold]);
    await mockPg.query("INSERT INTO subscription_payments (company_id, reference, plan, months, amount, currency, method, phone) VALUES ($1, $2, 'pro', 1, 10, 'USD', 'mobile', '243900000000')", [id, n]);
    const sell = () => request(app).post('/api/sales/retail-checkout').set('Authorization', token(staff, id, 'STAFF'))
      .send({ client: { name: 'Marie', phone: '243811111111' }, items: [{ product_id: sold, quantity: 2 }] });
    const document = (type: string, status: string) => request(app).post('/api/sales/documents').set('Authorization', admin(id)).send({ type, status, items: [{ product_id: sold, quantity: 1 }] });
    expect((await sell()).body.invoiceNumber).toBeNull();
    expect((await request(app).put('/api/company/legal').set('Authorization', admin(id)).send(LEGAL)).status).toBe(200);
    const sale = (await sell()).body;
    expect(sale.invoiceNumber).toBe('F-000001');
    await request(app).post(`/api/sales/documents/${sale.documentId}/credit-notes`).set('Authorization', admin(id)).set('X-Idempotency-Key', 'k').send({ mode: 'full', restock: false, reason: 'Retour' });
    for (const [type, status] of [['QUOTE', 'SENT'], ['SALE', 'DRAFT'], ['RESTOCK_REQUEST', 'PAID']]) expect((await document(type, status)).status).toBe(201);
  }
}, 30_000);

const counts = async (company: string) => {
  const by: Record<string, string> = {
    companies: 'id = $1', user_identities: 'user_id IN (SELECT id FROM users WHERE company_id = $1)',
    reseller_stocks: 'product_id IN (SELECT id FROM products WHERE company_id = $1)', document_items: 'document_id IN (SELECT id FROM documents WHERE company_id = $1)',
    credit_note_items: 'credit_note_id IN (SELECT id FROM credit_notes WHERE company_id = $1)',
  };
  const all: Record<string, number> = {};
  for (const t of TABLES) all[t] = Number((await mockPg.query(`SELECT count(*) AS n FROM ${t} WHERE ${by[t] || 'company_id = $1'}`, [company])).rows[0].n);
  return all;
};
const FULL = {
  companies: 1, users: 2, user_identities: 1, resellers: 1, clients: 1, products: 2, reseller_stocks: 1, documents: 5, document_items: 5,
  credit_notes: 1, credit_note_items: 1, company_logos: 0, subscription_payments: 1,
};
const CLOSED = { ...FULL, users: 0, user_identities: 0, resellers: 0, clients: 0, products: 1, reseller_stocks: 0, documents: 2, document_items: 2 };
const remove = (auth = admin(), p = '/api/auth/companies/danger-delete') => request(app).delete(p).set('Authorization', auth);

describe.each(['/api/auth/companies/danger-delete', '/api/stripe/cancel-account'])('DELETE %s', (p) => {
  it.each(['STAFF', 'RESELLER', ''])('refuse le rôle « %s »', async (role) => {
    expect((await remove(token(users[A], A, role), p)).status).toBe(403);
    expect(await counts(A)).toEqual(FULL);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('administrateur : arrête Stripe, efface les personnes, garde les pièces de sa seule entreprise', async () => {
    const invoice = async () => (await mockPg.query("SELECT rem_invoice_digest(id) AS d, customer_snapshot->>'name' AS c FROM documents WHERE company_id = $1 AND invoice_number IS NOT NULL", [A])).rows;
    const before = await invoice();
    const r = await remove(admin(), p);
    expect(r.status).toBe(200);
    expect(r.body.message).toContain('conservés');
    expect(cancel).toHaveBeenCalledWith('sub_a');
    expect(await counts(A)).toEqual(CLOSED);
    expect(await counts(B)).toEqual(FULL);
    expect(await invoice()).toEqual(before);
    expect(before[0].c).toBe('Marie');
    expect((await mockPg.query('SELECT client_id, reseller_id FROM documents WHERE company_id = $1', [A])).rows).toEqual([{ client_id: null, reseller_id: null }, { client_id: null, reseller_id: null }]);
    expect((await mockPg.query('SELECT phone, amount FROM subscription_payments WHERE company_id = $1', [A])).rows[0].phone).toBeNull();
    // The day, the month and the year are closed, then the log ends with the closing of the company, by name.
    const closings = (await mockPg.query('SELECT kind, final, invoice_count, credit_note_count FROM fiscal_closings WHERE company_id = $1 ORDER BY sequence', [A])).rows;
    expect(closings).toEqual(['DAY', 'MONTH', 'YEAR'].map((kind) => ({ kind, final: true, invoice_count: 1, credit_note_count: 1 })));
    const last = (await mockPg.query('SELECT event, actor_id, actor_name, after FROM fiscal_audit_log WHERE company_id = $1 ORDER BY sequence DESC LIMIT 1', [A])).rows[0];
    expect(last).toEqual({ event: 'COMPANY_CLOSED', actor_id: users[A], actor_name: 'Jo ADMIN', after: { invoices: 1, credit_notes: 1, closings: 3 } });
    for (const c of [A, B]) expect((await mockPg.query('SELECT * FROM rem_verify_fiscal_records($1)', [c])).rows).toEqual([]);
  });
});

it('fermée pour de bon : anciens jetons refusés partout, aucune réouverture', async () => {
  const old = admin();
  expect((await remove()).status).toBe(200);
  const status = async (method: 'get' | 'post' | 'put', p: string) => (await (request(app) as any)[method](p).set('Authorization', old).send({ ...LEGAL, plan: 'pro' })).status;
  expect(await status('get', '/api/sales/documents')).toBe(402);
  expect(await status('get', '/api/fiscal/closings')).toBe(402);
  expect(await status('get', '/api/products')).toBe(402);
  for (const [m, p] of [['get', `/api/auth/companies/${A}`], ['get', '/api/company/legal'], ['put', '/api/company/legal'], ['get', '/api/billing/overview'],
    ['post', '/api/billing/flexpaie/trial'], ['post', '/api/billing/flexpaie/checkout'], ['post', '/api/stripe/checkout'], ['post', '/api/auth/finance-handoff']] as const) {
    const s = await status(m, p);
    expect([p, p.endsWith('handoff') ? [401, 503].includes(s) : s]).toEqual([p, p.endsWith('handoff') ? true : 401]);
  }
  expect((await remove(old)).status).toBe(404);
  await expect(mockPg.query('UPDATE companies SET closed_at = NULL WHERE id = $1', [A])).rejects.toThrow(/cannot be reopened/);
  await expect(mockPg.query("UPDATE companies SET legal_name = 'Autre' WHERE id = $1", [A])).rejects.toThrow(/is closed/);
  await expect(mockPg.query('DELETE FROM companies WHERE id = $1', [A])).rejects.toThrow(/not allowed/);
  // A payment confirmed late changes nothing to the access.
  await mockPg.query("UPDATE companies SET is_premium = true, plan_type = 'unlimited' WHERE id = $1", [A]);
  expect(await status('get', '/api/sales/documents')).toBe(402);
});

it('même adresse e-mail : nouvelle inscription, sans rien voir de l’ancienne entreprise', async () => {
  await remove();
  const r = await request(app).post('/api/auth/register').send({
    companyName: 'a', country: 'RDC', firstName: 'Jo', lastName: 'ADMIN', email: 'ADMIN.a@example.org', password: 'secret-123', acceptedConfidentialityAgreement: true,
  });
  expect(r.status).toBe(201);
  const { companyId } = jwt.decode(r.body.token) as any;
  expect(companyId).not.toBe(A);
  await mockPg.query('UPDATE companies SET is_premium = true WHERE id = $1', [companyId]);
  const get = async (p: string) => (await request(app).get(p).set('Authorization', `Bearer ${r.body.token}`)).body;
  for (const p of ['/api/sales/documents', '/api/sales/credit-notes', '/api/fiscal/closings', '/api/fiscal/audit']) expect((await get(p)).data).toEqual([]);
  expect(await get('/api/products')).toEqual([]);
  expect((await get('/api/fiscal/verify')).data).toMatchObject({ ok: true, checked: { log: 0, invoices: 0 } });
});

it('Stripe refuse : rien ne change', async () => {
  cancel.mockRejectedValue(new Error('timeout'));
  expect((await remove()).status).toBe(500);
  expect(await counts(A)).toEqual(FULL);
  expect((await mockPg.query('SELECT closed_at FROM companies WHERE id = $1', [A])).rows[0].closed_at).toBeNull();
  expect((await mockPg.query('SELECT count(*)::int AS n FROM fiscal_closings')).rows[0].n).toBe(0);
});

it('abonnement déjà terminé chez Stripe : la fermeture continue', async () => {
  cancel.mockRejectedValue(Object.assign(new Error('No such subscription'), { code: 'resource_missing' }));
  expect((await remove()).status).toBe(200);
  expect(await counts(A)).toEqual(CLOSED);
});

it('échec de la base : rien ne change et Stripe n’est pas touché', async () => {
  await mockPg.query('CREATE TABLE extra (user_id uuid REFERENCES users)');
  await mockPg.query('INSERT INTO extra SELECT id FROM users');
  expect((await remove()).status).toBe(500);
  expect(await counts(A)).toEqual(FULL);
  expect(cancel).not.toHaveBeenCalled();
  await mockPg.query('DROP TABLE extra');
});

it('compte illimité : refusé', async () => {
  await mockPg.query("UPDATE companies SET plan_type = 'unlimited' WHERE id = $1", [A]);
  expect((await remove()).status).toBe(403);
  expect(await counts(A)).toEqual(FULL);
});
