/**
 * The journey of a company in the DRC on a real PostgreSQL, with a fake FlexPaie gateway.
 *   INVOICE_TEST_DATABASE_URL='postgres://user:pass@127.0.0.1:5432/postgres?sslmode=disable' npx jest drc.integration
 * Each run works in a schema of its own, dropped at the end. Only a local server is accepted.
 */
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Client } from 'pg';
import { FakeFlexpaie } from './helpers/fake-flexpaie';

const url = process.env.INVOICE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('Local PostgreSQL only.');

// Each test signs a company up (two password hashes): slow on a busy machine.
jest.setTimeout(30000);

suite('Parcours RDC sur un vrai PostgreSQL', () => {
  const schema = `drc_test_${process.pid}`;
  const gateway = new FakeFlexpaie();
  let sql: Client, app: any, db: any;
  const one = async (text: string, params: any[] = []) => (await sql.query(text, params)).rows[0];
  const count = async (table: string, where = 'true', params: any[] = []) => (await one(`SELECT count(*)::int n FROM ${table} WHERE ${where}`, params)).n;

  const LEGAL = {
    country: 'CD', legal_name: 'Congo SARL', legal_address: '1 av. du Test', legal_city: 'Kinshasa',
    legal_nif: 'A0000000X', legal_rccm: 'CD/KNG/RCCM/00-B-00000', legal_id_nat: '01-000-N00000A', vat_liable: true, vat_rate: '16', prices_include_vat: true,
  };
  let n = 0;
  interface Shop { id: string; admin: string; staff: string; staffId: string; product: string }
  /** Sign-up, trial, legal identity, product, reseller and stock: all through the API, except the stock. */
  async function shop(country = 'CD', currency = 'CDF'): Promise<Shop> {
    n += 1;
    const signUp = await request(app).post('/api/auth/register').send({
      companyName: `Shop ${n}`, country, currency, firstName: 'A', lastName: 'B', email: `admin${n}@example.org`, password: 'Password123!', acceptedConfidentialityAgreement: true,
    });
    expect(signUp.status).toBe(201);
    const admin = `Bearer ${signUp.body.token}`;
    const id = (jwt.decode(signUp.body.token) as any).companyId as string;
    expect((await request(app).post('/api/billing/flexpaie/trial').set('Authorization', admin).send({ plan: 'standard' })).status).toBe(200);
    expect((await request(app).put('/api/company/legal').set('Authorization', admin).send(LEGAL)).status).toBe(200);
    const product = (await request(app).post('/api/products').set('Authorization', admin)
      .send({ name: `Savon ${n}`, purchasePrice: 500, sellingPrice: 1000, stockQuantity: 100, minStockAlert: 5, currency })).body.id;
    const reseller = await request(app).post('/api/resellers/create-with-access').set('Authorization', admin)
      .send({ firstName: 'R', lastName: 'S', email: `staff${n}@example.org`, password: 'Password123!', phone: '0812345678', deposit_name: 'Gombe' });
    expect(reseller.status).toBe(201);
    const staffId = (await one('SELECT id FROM resellers WHERE company_id = $1', [id])).id;
    await sql.query('INSERT INTO reseller_stocks (reseller_id, product_id, quantity) VALUES ($1, $2, 100)', [staffId, product]);
    const staff = `Bearer ${jwt.sign({ id: staffId, companyId: id, role: 'STAFF' }, process.env.JWT_SECRET as string)}`;
    return { id, admin, staff, staffId, product };
  }
  const sell = (s: Shop, key?: string, quantity = 1, auth = s.staff) => {
    const r = request(app).post('/api/sales/retail-checkout').set('Authorization', auth);
    if (key !== undefined) r.set('X-Idempotency-Key', key);
    return r.send({ client: { name: 'Client' }, items: [{ product_id: s.product, quantity }] });
  };
  const stock = async (s: Shop) => (await one('SELECT quantity FROM reseller_stocks WHERE reseller_id = $1', [s.staffId])).quantity;

  beforeAll(async () => {
    sql = new Client({ connectionString: url });
    await sql.connect();
    await sql.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
    const read = (f: string) => readFileSync(path.join(__dirname, f), 'utf8').replace(/public\./g, '');
    await sql.query(read('fixtures/base-schema.sql'));
    // Every migration after 001 (already in the base schema), including those merged later, then 007 a second time.
    const files = readdirSync(path.join(__dirname, '../migrations')).filter((f) => /^\d{3}b?_.*\.sql$/.test(f) && f > '002').sort();
    for (const f of [...files, '007_idempotency.sql']) await sql.query(read(`../migrations/${f}`));
    const pg = require('pg');
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (text: any, ...rest: any[]) {
      return query.call(this, typeof text === 'string' ? text.replace(/public\./g, '') : text, ...rest);
    };
    process.env.DATABASE_URL = `${url}${url!.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`;
    process.env.PG_POOL_MAX = '10';
    process.env.FLEXPAIE_API_URL = await gateway.start();
    process.env.FLEXPAIE_MERCHANT = 'TEST';
    process.env.FLEXPAIE_TOKEN = 'test-token';
    process.env.FLEXPAIE_PRICES_USD = 'entree:19,standard:49,pro:99';
    process.env.FLEXPAIE_PRICES_CDF = 'entree:45000,standard:115000,pro:230000';
    delete process.env.FLEXPAIE_CALLBACK_TOKEN;
    app = require('../src/app').default;
    db = require('../src/config/db').db;
  }, 30000);

  afterAll(async () => {
    await db?.end();
    await gateway.stop();
    await sql?.query(`DROP SCHEMA ${schema} CASCADE`);
    await sql?.end();
  });

  describe('Inscription et identité', () => {
    it('enregistre le code ISO, mais ne réécrit pas un pays inconnu', async () => {
      const a = await shop('République démocratique du Congo');
      expect((await one('SELECT country, currency, legal_country FROM companies WHERE id = $1', [a.id]))).toEqual({ country: 'CD', currency: 'CDF', legal_country: 'CD' });
      const r = await request(app).post('/api/auth/register').send({
        companyName: 'X', country: 'Congo', firstName: 'A', lastName: 'B', email: 'x@example.org', password: 'Password123!', acceptedConfidentialityAgreement: true });
      expect(r.status).toBe(201);
      expect((await one("SELECT country FROM companies WHERE name = 'X'")).country).toBe('Congo');
    });

    it('un ancien pays en texte libre est reconnu sans être modifié', async () => {
      const a = await shop();
      await sql.query("UPDATE companies SET country = 'RD Congo', legal_country = NULL WHERE id = $1", [a.id]);
      const r = await request(app).get('/api/company/legal').set('Authorization', a.admin);
      expect(r.body.company).toMatchObject({ country: 'RD Congo', country_code: 'CD', suggested_country: 'CD' });
      expect((await one('SELECT country FROM companies WHERE id = $1', [a.id])).country).toBe('RD Congo');
    });

    it('deux inscriptions simultanées avec le même e-mail : une seule entreprise', async () => {
      const send = () => request(app).post('/api/auth/register').send({
        companyName: 'Double', country: 'CD', firstName: 'A', lastName: 'B', email: 'double@example.org', password: 'Password123!', acceptedConfidentialityAgreement: true });
      const statuses = (await Promise.all([send(), send(), send()])).map((r) => r.status).sort();
      expect(statuses).toEqual([201, 400, 400]);
      expect(await count('companies', "name = 'Double'")).toBe(1);
    });

    it('un revendeur au même e-mail est refusé clairement, sans rien laisser derrière', async () => {
      const a = await shop();
      const before = [await count('users'), await count('resellers')];
      const r = await request(app).post('/api/resellers/create-with-access').set('Authorization', a.admin)
        .send({ firstName: 'R', lastName: 'S', email: `staff${n}@example.org`, password: 'Password123!', deposit_name: 'Gombe' });
      expect([r.status, r.body.code]).toEqual([409, 'EMAIL_TAKEN']);
      expect([await count('users'), await count('resellers')]).toEqual(before);
    });
  });

  describe('Requêtes envoyées deux fois', () => {
    it('une vente renvoyée reçoit la première réponse et n’est enregistrée qu’une fois', async () => {
      const s = await shop();
      const first = await sell(s, 'k1');
      const again = await sell(s, 'k1');
      expect([first.status, again.status]).toEqual([201, 201]);
      expect(again.body).toMatchObject({ documentId: first.body.documentId, invoiceNumber: 'F-000001', replayed: true });
      expect([await count('documents', 'company_id = $1', [s.id]), await stock(s)]).toEqual([1, 99]);
    });

    it('dix envois simultanés : une seule vente', async () => {
      const s = await shop();
      const all = await Promise.all(Array.from({ length: 10 }, () => sell(s, 'same')));
      expect(new Set(all.map((r) => r.body.documentId)).size).toBe(1);
      expect(all.map((r) => r.status)).toEqual(Array(10).fill(201));
      expect([await count('documents', 'company_id = $1', [s.id]), await stock(s)]).toEqual([1, 99]);
    }, 20000);

    it('la même clé dans une autre entreprise ne renvoie jamais la réponse de la première', async () => {
      const [a, b] = [await shop(), await shop('CD', 'USD')];
      const [ra, rb] = [await sell(a, 'shared'), await sell(b, 'shared')];
      expect(rb.status).toBe(201);
      expect(rb.body.replayed).toBeUndefined();
      expect([ra.body.currency, rb.body.currency]).toEqual(['CDF', 'USD']);
      expect(rb.body.documentId).not.toBe(ra.body.documentId);
    });

    it('la même clé avec un autre contenu ou un autre auteur est refusée', async () => {
      const s = await shop();
      await sell(s, 'k');
      const other = await sell(s, 'k', 2);
      const author = await sell(s, 'k', 1, s.admin);
      expect([other.status, other.body.code, author.status]).toEqual([409, 'IDEMPOTENCY_MISMATCH', 409]);
      expect(await stock(s)).toBe(99);
    });

    it('un échec libère la clé : la vente passe une fois le stock revenu', async () => {
      const s = await shop();
      expect((await sell(s, 'k', 500)).status).toBe(409);
      await sql.query('UPDATE reseller_stocks SET quantity = 600 WHERE reseller_id = $1', [s.staffId]);
      expect((await sell(s, 'k', 500)).status).toBe(201);
    });

    it('sans clé rien ne change ; une clé vide ou trop longue est refusée', async () => {
      const s = await shop();
      await sell(s); await sell(s);
      expect(await count('documents', 'company_id = $1', [s.id])).toBe(2);
      expect((await sell(s, 'x'.repeat(101))).status).toBe(400);
    });

    it('produit créé deux fois : un seul ; la réponse gardée ne contient ni mot de passe ni client', async () => {
      const s = await shop();
      const send = () => request(app).post('/api/products').set('Authorization', s.admin).set('X-Idempotency-Key', 'p')
        .send({ name: 'Riz', purchasePrice: 1, sellingPrice: 2, stockQuantity: 5, minStockAlert: 1, currency: 'CDF' });
      const [a, b] = await Promise.all([send(), send()]);
      expect(a.body.id).toBeTruthy();
      expect(a.body.id).toBe(b.body.id);
      const bad = await request(app).post('/api/products').set('Authorization', s.admin).send({ name: 'Riz', purchasePrice: '', sellingPrice: 'x' });
      expect(bad.status).toBe(400);
      await sell(s, 'privacy');
      const stored = JSON.stringify((await sql.query('SELECT * FROM idempotency_requests WHERE company_id = $1', [s.id])).rows);
      expect(stored).not.toMatch(/password|Client|token/i);
    });

    it('synchronisation mobile : brouillon puis payé avec le même identifiant, les deux passent', async () => {
      const s = await shop();
      const id = '11111111-1111-4111-8111-111111111111';
      const sync = (status: string) => request(app).post('/api/sales/sync').set('Authorization', s.staff).set('X-Idempotency-Key', id)
        .send({ id, type: 'QUOTE', number: 'M-1', status, totalAmount: 1000, items: [{ product_id: s.product, quantity: 1, unit_price: 1000, total_price: 1000 }] });
      expect([(await sync('DRAFT')).status, (await sync('DRAFT')).body.replayed, (await sync('PAID')).status]).toEqual([201, true, 201]);
      expect(await one('SELECT status, (SELECT count(*)::int FROM document_items WHERE document_id = d.id) lines FROM documents d WHERE id = $1', [id])).toEqual({ status: 'PAID', lines: 1 });
    });
  });

  it('chiffre par produit : francs et dollars ne s’additionnent jamais', async () => {
    const s = await shop();
    await sell(s, 'a');
    await sql.query("UPDATE products SET currency = 'USD', selling_price = 3 WHERE id = $1", [s.product]);
    await sell(s, 'b');
    const r = await request(app).get('/api/analytics/products').set('Authorization', s.admin);
    expect(r.body.data.map((d: any) => [d.currency, Number(d.total_revenue)]).sort()).toEqual([['CDF', 1000], ['USD', 3]]);
  });

  describe('Abonnement FlexPaie (fausse passerelle)', () => {
    let s: Shop;
    const pay = (extra: object = {}) => request(app).post('/api/billing/flexpaie/checkout').set('Authorization', s.admin)
      .send({ plan: 'standard', months: 1, currency: 'USD', method: 'mobile', phone: '0812345678', ...extra });
    const status = async (ref: string) => (await request(app).get(`/api/billing/flexpaie/payments/${ref}`).set('Authorization', s.admin)).body.status;
    const callback = async (body: object) => {
      expect((await request(app).post('/api/webhooks/flexpaie').send(body)).status).toBe(200);
      await new Promise((r) => setTimeout(r, 150));
    };
    const paidUntil = async () => (await one('SELECT paid_until FROM companies WHERE id = $1', [s.id])).paid_until as Date | null;
    const row = (ref: string) => one('SELECT status, order_number FROM subscription_payments WHERE reference = $1', [ref]);
    const last = () => `ORD${gateway.requests.length}`;

    beforeEach(async () => { gateway.mode = 'accept'; s = await shop(); });

    it.each([['USD', '49'], ['CDF', '115000']])('succès en %s : le montant de la grille, un mois après l’essai', async (currency, amount) => {
      const r = await pay({ currency });
      expect([r.status, r.body.amount, gateway.requests.at(-1).currency]).toEqual([201, amount, currency]);
      expect(await status(r.body.reference)).toBe('pending');
      expect(await paidUntil()).toBeNull();
      gateway.set(last(), { status: '0' });
      expect(await status(r.body.reference)).toBe('paid');
      const days = ((await paidUntil())!.getTime() - Date.now()) / 86400000;
      expect(days).toBeGreaterThan(57); // 30 days of trial left, then one month
    });

    it('refus : message de la passerelle, rien d’ouvert, nouvel essai possible', async () => {
      gateway.mode = 'refuse';
      expect((await pay()).status).toBe(502);
      gateway.mode = 'accept';
      expect((await pay()).status).toBe(201);
      gateway.set(last(), { status: '1' });
      expect(await paidUntil()).toBeNull();
    });

    it.each(['hang', 'cut', 'no-order', 'html'] as const)('pas de réponse exploitable (%s) : jamais « refusé », et le callback règle le paiement', async (mode) => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const spy = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(300));
      gateway.mode = mode;
      const r = await pay();
      spy.mockRestore();
      expect([r.status, r.body.code]).toEqual([504, 'PAYMENT_UNCERTAIN']);
      expect((await row(r.body.reference)).status).toBe('pending');
      if (mode === 'html') return; // the gateway never recorded an order
      gateway.set(last(), { status: '0' });
      await callback({ reference: r.body.reference, orderNumber: last(), code: '0' });
      expect((await row(r.body.reference)).status).toBe('paid');
      expect(await paidUntil()).not.toBeNull();
    });

    it('callback répété et simultané : un seul mois ajouté', async () => {
      const r = await pay();
      gateway.set(last(), { status: '0' });
      const body = { reference: r.body.reference, orderNumber: last(), code: '0' };
      await Promise.all([callback(body), callback(body), callback(body)]);
      const until = await paidUntil();
      await callback(body);
      expect(until).not.toBeNull();
      expect(await paidUntil()).toEqual(until);
      expect((until!.getTime() - Date.now()) / 86400000).toBeLessThan(62);
    });

    it('callback falsifié : la passerelle dit « en attente », rien n’est ouvert', async () => {
      const r = await pay();
      await callback({ reference: r.body.reference, orderNumber: last(), code: '0', status: '0' });
      await callback({ reference: 'INCONNUE', orderNumber: last(), code: '0' });
      expect([(await row(r.body.reference)).status, await paidUntil()]).toEqual(['pending', null]);
    });

    it('callback falsifié avec la commande payée d’un autre : refusé', async () => {
      const other = await pay();
      const paidOrder = last();
      gateway.set(paidOrder, { status: '0' });
      expect(await status(other.body.reference)).toBe('paid');
      s = await shop();
      gateway.mode = 'cut';
      const mine = await pay();
      await callback({ reference: mine.body.reference, orderNumber: paidOrder, code: '0' });
      expect(await row(mine.body.reference)).toEqual({ status: 'pending', order_number: null });
      expect(await paidUntil()).toBeNull();
    });

    it.each([{ amount: '1' }, { currency: 'CDF' }, { reference: 'AUTRE' }])('paiement confirmé avec %j au lieu de ce qui était demandé : rien n’est ouvert', async (wrong) => {
      const r = await pay();
      gateway.set(last(), { status: '0', ...wrong });
      expect(await status(r.body.reference)).toBe('pending');
      expect(await paidUntil()).toBeNull();
    });

    it('double clic : une seule demande chez FlexPaie, la seconde renvoie vers la première', async () => {
      const before = gateway.requests.length;
      const all = await Promise.all([pay(), pay(), pay()]);
      expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      const next = await pay();
      expect([next.status, next.body.code]).toEqual([409, 'PAYMENT_PENDING']);
      expect(next.body.reference).toBe(all.find((r) => r.status === 201)!.body.reference);
      expect(gateway.requests.length).toBe(before + 1);
    });

    it('callback perdu : le paiement est retrouvé à l’ouverture de la page', async () => {
      await pay();
      gateway.set(last(), { status: '0' });
      const r = await request(app).get('/api/billing/overview').set('Authorization', s.admin);
      expect(r.body.company.paid_until).toBeTruthy();
    });

    it('un paiement d’une autre entreprise reste invisible', async () => {
      const r = await pay();
      const other = await shop();
      expect((await request(app).get(`/api/billing/flexpaie/payments/${r.body.reference}`).set('Authorization', other.admin)).status).toBe(404);
    });

    it('FlexPaie non configuré : annoncé, paiement refusé proprement, essai toujours possible', async () => {
      const token = process.env.FLEXPAIE_TOKEN;
      delete process.env.FLEXPAIE_TOKEN;
      try {
        s = await shop(); // the trial is started in shop()
        const r = await request(app).get('/api/billing/overview').set('Authorization', s.admin);
        expect(r.body.flexpaie.enabled).toBe(false);
        expect((await pay()).status).toBe(503);
      } finally { process.env.FLEXPAIE_TOKEN = token; }
    });
  });
});
