/**
 * The administrator's till (central depot) on a real PostgreSQL.
 *   INVOICE_TEST_DATABASE_URL='postgres://user:pass@127.0.0.1:5432/postgres?sslmode=disable' npx jest central-till
 * Each run works in a schema of its own, dropped at the end. Only a local server is accepted.
 */
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Client } from 'pg';

const url = process.env.INVOICE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('Local PostgreSQL only.');
jest.setTimeout(30000);

suite('Caisse centrale sur un vrai PostgreSQL', () => {
  const schema = `till_test_${process.pid}`;
  // app: one server on 127.0.0.1. supertest otherwise opens a port per request, on every address: on a busy machine,
  // a request to 127.0.0.1 can then reach another program that listens there on the same port.
  let sql: Client, app: any, db: any, n = 0;
  const one = async (text: string, params: any[] = []) => (await sql.query(text, params)).rows[0];
  const LEGAL = {
    country: 'CD', legal_name: 'Congo SARL', legal_address: '1 av. du Test', legal_city: 'Kinshasa',
    legal_nif: 'A0000000X', legal_rccm: 'CD/KNG/RCCM/00-B-00000', legal_id_nat: '01-000-N00000A', vat_liable: true, vat_rate: '16', prices_include_vat: true,
  };
  interface Shop { id: string; adminId: string; staffId: string; admin: string; staff: string; p: string; q: string }

  /** p: 10 in the central depot and 10 at the reseller's; q: 10 in the central depot only. */
  async function shop(currency = 'CDF', open = true): Promise<Shop> {
    n += 1;
    const id = (await one("INSERT INTO companies (name, country, currency, is_premium) VALUES ($1, 'CD', $2, $3) RETURNING id", [`Shop ${n}`, currency, open])).id;
    const user = async (role: string) => (await one(
      'INSERT INTO users (company_id, first_name, last_name, email, role) VALUES ($1, $2, $3, $4, $2) RETURNING id', [id, role, `N${n}`, `${role}${n}@example.org`])).id;
    const adminId = await user('ADMIN'), staffId = await user('STAFF');
    const token = (userId: string, role: string) => `Bearer ${jwt.sign({ id: userId, companyId: id, role }, process.env.JWT_SECRET as string)}`;
    await sql.query("INSERT INTO resellers (id, company_id, name, email, password_hash, deposit_name) VALUES ($1, $2, 'Revendeur', $3, 'x', 'Gombe')", [staffId, id, `r${n}@example.org`]);
    const product = async (name: string) => (await one(
      'INSERT INTO products (company_id, name, purchase_price, selling_price, stock_quantity, currency) VALUES ($1, $2, 500, 1160, 10, $3) RETURNING id', [id, name, currency])).id;
    const s = { id, adminId, staffId, admin: token(adminId, 'ADMIN'), staff: token(staffId, 'STAFF'), p: await product('Savon'), q: await product('Riz') };
    await sql.query('INSERT INTO reseller_stocks (reseller_id, product_id, quantity) VALUES ($1, $2, 10)', [staffId, s.p]);
    if (open) expect((await request(app).put('/api/company/legal').set('Authorization', s.admin).send(LEGAL)).status).toBe(200);
    return s;
  }
  const post = (auth: string, url: string, body: any, key?: string) => {
    const r = request(app).post(`/api${url}`).set('Authorization', auth);
    return (key ? r.set('X-Idempotency-Key', key) : r).send(body);
  };
  const get = async (auth: string, url: string) => (await request(app).get(`/api${url}`).set('Authorization', auth)).body;
  const sell = (s: Shop, quantity = 1, o: { auth?: string; key?: string; product?: string } = {}) =>
    post(o.auth ?? s.admin, '/sales/retail-checkout', { client: { name: 'Client' }, items: [{ product_id: o.product ?? s.p, quantity }] }, o.key);
  const put = (s: Shop, id: string, status: string) => request(app).put(`/api/sales/documents/${id}`).set('Authorization', s.admin).send({ status });
  const credit = (s: Shop, id: string, body: any, key: string) =>
    post(s.admin, `/sales/documents/${id}/credit-notes`, { mode: 'full', restock: true, reason: 'Retour', ...body }, key);
  /** [central, reseller] */
  const stock = async (s: Shop, product = s.p) => {
    const r = await one(`SELECT p.stock_quantity c, (SELECT quantity FROM reseller_stocks WHERE product_id = p.id) r FROM products p WHERE id = $1`, [product]);
    return [r.c, r.r];
  };
  const document = (id: string) => one('SELECT * FROM documents WHERE id = $1', [id]);

  beforeAll(async () => {
    sql = new Client({ connectionString: url });
    await sql.connect();
    await sql.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
    const read = (f: string) => readFileSync(path.join(__dirname, f), 'utf8').replace(/public\./g, '');
    await sql.query(read('fixtures/base-schema.sql'));
    const files = readdirSync(path.join(__dirname, '../migrations')).filter((f) => /^\d{3}b?_.*\.sql$/.test(f) && f > '002').sort();
    for (const f of [...files, '008_sale_seller.sql', '009_stock_movements.sql']) await sql.query(read(`../migrations/${f}`)); // re-runnable
    const pg = require('pg');
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (text: any, ...rest: any[]) {
      return query.call(this, typeof text === 'string' ? text.replace(/public\./g, '') : text, ...rest);
    };
    process.env.DATABASE_URL = `${url}${url!.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`;
    process.env.PG_POOL_MAX = '10';
    app = await new Promise((resolve) => { const s = require('../src/app').default.listen(0, '127.0.0.1', () => resolve(s)); });
    db = require('../src/config/db').db;
  }, 30000);

  afterAll(async () => {
    app?.close();
    await db?.end();
    await sql?.query(`DROP SCHEMA ${schema} CASCADE`);
    await sql?.end();
  });

  describe('Vente', () => {
    it('l’administrateur vend depuis le dépôt central, facture numérotée, vendeur enregistré', async () => {
      const s = await shop();
      const list = await get(s.admin, '/resellers/me/stock');
      expect(list.map((i: any) => [i.products.name, i.quantity, i.currency])).toEqual([['Riz', 10, 'CDF'], ['Savon', 10, 'CDF']]);
      const r = await sell(s, 3);
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ invoiceNumber: 'F-000001', currency: 'CDF' });
      expect(await stock(s)).toEqual([7, 10]);
      expect(await document(r.body.documentId)).toMatchObject({ reseller_id: null, seller_id: s.adminId, type: 'SALE', status: 'PAID', total_amount: '3480.00', vat_amount: '480.00' });
      // Same prices, VAT and sequence of numbers as at a reseller's till.
      const other = await sell(s, 3, { auth: s.staff });
      expect(other.body).toMatchObject({ invoiceNumber: 'F-000002', totalAmount: r.body.totalAmount });
      expect(await document(other.body.documentId)).toMatchObject({ reseller_id: s.staffId, seller_id: s.staffId, vat_amount: '480.00' });
      expect(await stock(s)).toEqual([7, 7]);
    });

    it('en dollars, et sans identité légale : la vente passe, la facture attend', async () => {
      const s = await shop('USD');
      expect((await sell(s, 2)).body).toMatchObject({ currency: 'USD', invoiceNumber: 'F-000001' });
      const t = await shop('USD');
      await sql.query('UPDATE companies SET legal_name = NULL WHERE id = $1', [t.id]);
      const r = await sell(t);
      expect([r.status, r.body.invoiceNumber, await stock(t)]).toEqual([201, null, [9, 10]]);
    });

    it('le revendeur ne vend jamais le stock central, l’administrateur jamais celui du revendeur', async () => {
      const s = await shop();
      const r = await sell(s, 1, { auth: s.staff, product: s.q });
      expect([r.status, r.body.code, (await stock(s, s.q))[0]]).toEqual([409, 'OUT_OF_STOCK', 10]);
      expect((await sell(s, 11)).status).toBe(409);
      expect(await stock(s)).toEqual([10, 10]);
      expect((await one('SELECT count(*)::int n FROM documents WHERE company_id = $1', [s.id])).n).toBe(0);
    });

    it('un article en deux lignes ou un second article en rupture : tout ou rien', async () => {
      const s = await shop();
      const items = (a: number, b: number) => post(s.admin, '/sales/retail-checkout', { client: { name: 'C' }, items: [{ product_id: s.p, quantity: a }, { product_id: s.q, quantity: b }, { product_id: s.p, quantity: a }] });
      expect((await items(6, 1)).status).toBe(409);
      expect((await items(1, 11)).status).toBe(409);
      expect([await stock(s), (await stock(s, s.q))[0]]).toEqual([[10, 10], 10]);
      expect((await items(5, 10)).status).toBe(201);
      expect([await stock(s), (await stock(s, s.q))[0]]).toEqual([[0, 10], 0]);
    });
  });

  describe('Simultané et renvoyé', () => {
    it('quinze ventes en même temps pour dix articles : dix passent, jamais sous zéro', async () => {
      const s = await shop();
      const statuses = (await Promise.all(Array.from({ length: 15 }, () => sell(s)))).map((r) => r.status);
      expect([statuses.filter((x) => x === 201).length, statuses.filter((x) => x === 409).length]).toEqual([10, 5]);
      expect(await stock(s)).toEqual([0, 10]);
      const numbers = (await sql.query('SELECT invoice_number FROM documents WHERE company_id = $1 ORDER BY 1', [s.id])).rows.map((r) => r.invoice_number);
      expect(numbers).toEqual(Array.from({ length: 10 }, (_, i) => `F-${String(i + 1).padStart(6, '0')}`));
    });

    it('ventes, validations de réapprovisionnement et avoirs en même temps : aucun article créé ni perdu', async () => {
      const s = await shop();
      const back = (await sell(s, 2)).body.documentId;
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push((await post(s.staff, '/resellers/restock-request', { items: [{ product_id: s.p, quantity: 3 }, { product_id: s.q, quantity: 3 }] })).body.docId);
      const results = await Promise.all([
        ...Array.from({ length: 6 }, () => sell(s)),
        put(s, ids[0], 'PAID'), put(s, ids[1], 'PAID'),
        request(app).put(`/api/sales/restock/validate/${ids[2]}`).set('Authorization', s.admin),
        credit(s, back, {}, 'back'),
      ]);
      expect(results.every((r) => [200, 201, 400, 409].includes(r.status))).toBe(true);
      const sold = results.slice(0, 6).filter((r) => r.status === 201).length;
      const moved = results.slice(6, 9).filter((r) => r.status === 200).length;
      expect(results[9].status).toBe(201);
      const [central, reseller] = await stock(s);
      expect(central).toBeGreaterThanOrEqual(0);
      expect([central, reseller]).toEqual([10 - sold - 3 * moved, 10 + 3 * moved]);
    });

    it('un réapprovisionnement plus grand que le stock central est refusé par les deux routes', async () => {
      const s = await shop();
      const { docId } = (await post(s.staff, '/resellers/restock-request', { items: [{ product_id: s.p, quantity: 8 }] })).body;
      expect((await sell(s, 3)).status).toBe(201);
      expect((await put(s, docId, 'PAID')).status).toBe(409);
      expect((await request(app).put(`/api/sales/restock/validate/${docId}`).set('Authorization', s.admin)).status).toBe(409);
      expect(await stock(s)).toEqual([7, 10]);
      expect((await document(docId)).status).toBe('DRAFT');
    });

    it('renvoyée après une coupure, ou dix fois en même temps : une seule vente', async () => {
      const s = await shop();
      const answers = await Promise.all(Array.from({ length: 10 }, () => sell(s, 2, { key: 'k' })));
      expect(new Set(answers.map((r) => r.body.documentId)).size).toBe(1);
      expect((await sell(s, 2, { key: 'k' })).body).toMatchObject({ replayed: true, invoiceNumber: 'F-000001' });
      expect(await stock(s)).toEqual([8, 10]);
    });

    it('la vente en attente de l’administrateur ne peut pas être reprise par le revendeur', async () => {
      const s = await shop();
      expect((await sell(s, 1, { key: 'k' })).status).toBe(201);
      const r = await sell(s, 1, { key: 'k', auth: s.staff });
      expect([r.status, r.body.code, await stock(s)]).toEqual([409, 'IDEMPOTENCY_MISMATCH', [9, 10]]);
    });
  });

  describe('Annulation et avoirs', () => {
    it('avoirs partiels puis total : chaque article revient une fois au dépôt central', async () => {
      const s = await shop();
      const { documentId } = (await sell(s, 5)).body;
      const line = (await one('SELECT id FROM document_items WHERE document_id = $1', [documentId])).id;
      expect((await credit(s, documentId, { mode: 'quantity', lines: [{ id: line, quantity: 2 }] }, 'a')).status).toBe(201);
      expect((await credit(s, documentId, { mode: 'quantity', lines: [{ id: line, quantity: 2 }] }, 'a')).status).toBeLessThan(300); // repeated
      expect(await stock(s)).toEqual([7, 10]);
      expect((await credit(s, documentId, { mode: 'discount', restock: false, lines: [{ id: line, amount: '100' }] }, 'b')).status).toBe(201);
      expect(await stock(s)).toEqual([7, 10]);
      expect((await put(s, documentId, 'CANCELLED')).status).toBe(200); // a full credit note for the rest
      expect(await stock(s)).toEqual([10, 10]);
      expect((await put(s, documentId, 'CANCELLED')).status).toBe(409);
      expect(await stock(s)).toEqual([10, 10]);
    });

    it('vente sans facture annulée, même deux fois en même temps : un seul retour', async () => {
      const s = await shop();
      await sql.query('UPDATE companies SET legal_name = NULL WHERE id = $1', [s.id]);
      const { documentId } = (await sell(s, 4)).body;
      const statuses = (await Promise.all([put(s, documentId, 'CANCELLED'), put(s, documentId, 'CANCELLED')])).map((r) => r.status).sort();
      expect([statuses, await stock(s)]).toEqual([[200, 400], [10, 10]]);
    });

    it('brouillon, envoyé, payé, annulé : pris une fois, rendu une fois', async () => {
      const s = await shop();
      await sql.query('UPDATE companies SET legal_name = NULL WHERE id = $1', [s.id]);
      const { documentId } = (await post(s.admin, '/sales/documents', { type: 'SALE', status: 'DRAFT', items: [{ product_id: s.p, quantity: 4 }] })).body;
      const seen = [];
      for (const status of ['SENT', 'PAID', 'DRAFT', 'PAID', 'CANCELLED']) {
        expect((await put(s, documentId, status)).status).toBe(200);
        seen.push((await stock(s))[0]);
      }
      expect(seen).toEqual([10, 6, 10, 6, 10]);
    });
  });

  describe('Vente attribuée à un revendeur', () => {
    const assigned = (s: Shop, status: string, quantity = 4, product = s.p) =>
      post(s.admin, '/sales/documents', { type: 'SALE', status, reseller_id: s.staffId, items: [{ product_id: product, quantity }] });

    it('prise au dépôt du revendeur et rendue au même endroit : annulation, avoir, brouillon payé', async () => {
      const s = await shop();
      const direct = (await assigned(s, 'PAID')).body;
      expect(await stock(s)).toEqual([10, 6]);
      expect(await document(direct.documentId)).toMatchObject({ reseller_id: s.staffId, seller_id: s.adminId });
      expect((await put(s, direct.documentId, 'CANCELLED')).status).toBe(200);
      expect(await stock(s)).toEqual([10, 10]);
      const draft = (await assigned(s, 'DRAFT')).body.documentId;
      expect(await stock(s)).toEqual([10, 10]);
      expect((await put(s, draft, 'PAID')).status).toBe(200);
      expect(await stock(s)).toEqual([10, 6]);
      expect((await credit(s, draft, {}, 'c')).status).toBe(201);
      expect(await stock(s)).toEqual([10, 10]);
    });

    it('refusée si le dépôt du revendeur ne suffit pas, même si le central suffit', async () => {
      const s = await shop();
      expect((await assigned(s, 'PAID', 1, s.q)).status).toBe(409);
      expect((await stock(s, s.q))[0]).toBe(10);
    });

    it('une vente d’avant la migration garde son comportement et son affichage', async () => {
      const s = await shop();
      const old = async (reseller: string | null) => {
        const id = (await one("INSERT INTO documents (company_id, reseller_id, type, number, status, total_amount) VALUES ($1, $2, 'SALE', $3, 'PAID', 1160) RETURNING id", [s.id, reseller, `OLD-${reseller}`])).id;
        await sql.query('INSERT INTO document_items (document_id, product_id, quantity, unit_price, total_price) VALUES ($1, $2, 1, 1160, 1160)', [id, s.p]);
        return id;
      };
      const ids = [await old(s.staffId), await old(null)];
      expect((await get(s.admin, '/sales/documents')).data.map((d: any) => [d.central_till, d.seller_name])).toEqual([[false, null], [false, null]]);
      for (const id of ids) expect((await put(s, id, 'CANCELLED')).status).toBe(200);
      expect(await stock(s)).toEqual([11, 11]);
    });
  });

  describe('Droits, isolation et statistiques', () => {
    it('le revendeur ne voit rien de la caisse centrale', async () => {
      const s = await shop();
      const { documentId } = (await sell(s, 2)).body;
      await credit(s, documentId, { mode: 'full' }, 'x');
      await sell(s, 1);
      await sell(s, 1, { auth: s.staff });
      const seen = (await get(s.staff, '/sales/documents?all=true')).data;
      expect(seen.map((d: any) => [d.reseller_name, d.central_till])).toEqual([['Revendeur', false]]);
      expect((await get(s.staff, `/sales/documents/${documentId}/items`)).data).toEqual([]);
      expect((await request(app).get(`/api/sales/documents/${documentId}/invoice`).set('Authorization', s.staff)).status).toBe(404);
      expect((await get(s.staff, '/sales/credit-notes')).data).toEqual([]);
      expect((await get(s.staff, '/analytics/products')).data.map((p: any) => Number(p.total_revenue))).toEqual([1160]);
      expect((await get(s.staff, '/resellers/me/stock')).map((i: any) => i.quantity)).toEqual([9]);
    });

    it('chiffres : la caisse centrale est à part, comptée une fois, jamais chez le revendeur', async () => {
      const s = await shop();
      await sell(s, 2);
      await sell(s, 1, { auth: s.staff });
      const docs = (await get(s.admin, '/sales/documents?all=true')).data;
      expect(docs.map((d: any) => [d.central_till, d.reseller_name, d.seller_name, Number(d.total_amount)])).toEqual([
        [false, 'Revendeur', `STAFF N${n}`, 1160], [true, null, `ADMIN N${n}`, 2320]]);
      const perf = (await get(s.admin, `/resellers/${s.staffId}/performance`)).analytics;
      expect(perf.financials.map((f: any) => f.total_revenue)).toEqual([1160]);
      expect(perf.topProducts).toEqual([{ product_name: 'Savon', units_sold: 1 }]);
      expect((await get(s.admin, '/analytics/products')).data.map((p: any) => Number(p.total_revenue))).toEqual([3480]);
      // A restock request is never a sale of the central till.
      await post(s.staff, '/resellers/restock-request', { items: [{ product_id: s.p, quantity: 1 }] });
      expect((await get(s.admin, '/sales/documents')).data[0]).toMatchObject({ type: 'RESTOCK_REQUEST', central_till: false });
    });

    it('une autre entreprise : ni ses articles, ni ses ventes', async () => {
      const a = await shop(), b = await shop();
      expect((await sell(a, 1, { product: b.p })).status).toBe(404);
      const { documentId } = (await sell(a)).body;
      expect((await request(app).get(`/api/sales/documents/${documentId}/invoice`).set('Authorization', b.admin)).status).toBe(404);
      expect((await put(b, documentId, 'CANCELLED')).status).toBe(404);
      expect([await stock(a), await stock(b)]).toEqual([[9, 10], [10, 10]]);
    });

    it('le corps de la requête ne choisit ni vendeur, ni dépôt, ni entreprise', async () => {
      const a = await shop(), b = await shop();
      const r = await post(a.admin, '/sales/retail-checkout', {
        client: { name: 'C', company_id: b.id }, company_id: b.id, reseller_id: a.staffId, seller_id: b.adminId, role: 'STAFF', items: [{ product_id: a.p, quantity: 1, unit_price: 1 }] });
      expect(await document(r.body.documentId)).toMatchObject({ company_id: a.id, reseller_id: null, seller_id: a.adminId, total_amount: '1160.00' });
    });

    it('rôle inconnu : 403 ; accès non payé : 402 ; un revendeur ne valide pas sa propre demande', async () => {
      const s = await shop();
      const other = `Bearer ${jwt.sign({ id: s.adminId, companyId: s.id, role: 'VIEWER' }, process.env.JWT_SECRET as string)}`;
      expect((await sell(s, 1, { auth: other })).status).toBe(403);
      const { docId } = (await post(s.staff, '/resellers/restock-request', { items: [{ product_id: s.p, quantity: 5 }] })).body;
      expect((await request(app).put(`/api/sales/restock/validate/${docId}`).set('Authorization', s.staff)).status).toBe(403);
      const closed = await shop('CDF', false);
      expect((await sell(closed)).status).toBe(402);
      expect([await stock(s), await stock(closed)]).toEqual([[10, 10], [10, 10]]);
    });
  });

  describe('Entrées, corrections et historique', () => {
    let keys = 0;
    const receive = (s: Shop, body: any, o: { key?: string | null; auth?: string; product?: string } = {}) =>
      post(o.auth ?? s.admin, `/products/${o.product ?? s.p}/stock-receipts`, body, o.key === null ? undefined : o.key ?? `r${++keys}`);
    const correct = (s: Shop, body: any, o: { key?: string; auth?: string; product?: string } = {}) =>
      post(o.auth ?? s.admin, `/products/${o.product ?? s.p}/stock-corrections`, { reason: 'LOSS', ...body }, o.key ?? `c${++keys}`);
    const history = (s: Shop, auth = s.admin, product = s.p, query = '') => get(auth, `/products/${product}/stock-movements${query}`);
    const lines = async (s: Shop) => (await history(s)).movements.map((m: any) => [m.kind, m.quantity_before, m.change, m.quantity_after]);
    /** Every line starts where the previous one ended, and the last one ends with the stock. */
    const chained = async (s: Shop, start = 10) => {
      const rows = (await sql.query('SELECT * FROM stock_movements WHERE product_id = $1 ORDER BY id', [s.p])).rows;
      let at = start;
      for (const r of rows) { expect(r.quantity_before).toBe(at); at = r.quantity_after; }
      expect(at).toBe((await stock(s))[0]);
      return rows.length;
    };

    it('tout vendre, recevoir, vendre encore : la réception s’ajoute, qui et pourquoi sont gardés', async () => {
      const s = await shop();
      const sale = (await sell(s, 10)).body;
      expect((await sell(s)).body.code).toBe('OUT_OF_STOCK');
      const r = await receive(s, { quantity: 6, note: ' BL-42 ' });
      expect([r.status, r.body.before, r.body.stock]).toEqual([201, 0, 6]);
      expect((await sell(s, 2)).status).toBe(201);
      const h = await history(s);
      expect(h.product).toMatchObject({ stock: 4, name: 'Savon', currency: 'CDF' });
      expect(await lines(s)).toEqual([['SALE', 6, -2, 4], ['RECEIPT', 0, 6, 6], ['SALE', 10, -10, 0]]);
      expect(h.movements[1]).toMatchObject({ note: 'BL-42', actor: `ADMIN N${n}`, new_purchase_price: null });
      expect(h.movements[2]).toMatchObject({ document: sale.invoiceNumber });
    });

    it('nouveau prix d’achat : gardé dans l’historique, ni ventes ni demandes passées recalculées', async () => {
      const s = await shop();
      const { documentId } = (await sell(s, 1)).body;
      const old = (await post(s.staff, '/resellers/restock-request', { items: [{ product_id: s.p, quantity: 2 }] })).body.docId;
      const content = async () => (await sql.query('SELECT * FROM document_items WHERE document_id = ANY($1) ORDER BY id', [[documentId, old]])).rows;
      const before = await content();
      expect((await receive(s, { quantity: 1, purchasePrice: '650,50' })).status).toBe(201);
      expect((await receive(s, { quantity: 1, purchasePrice: '650.5' })).status).toBe(201); // same price: nothing to note
      const h = await history(s);
      expect(h.product.purchase_price).toBe('650.50');
      expect(h.movements.slice(0, 2).map((m: any) => [m.old_purchase_price, m.new_purchase_price])).toEqual([[null, null], ['500', '650.50']]);
      expect([await content(), (await document(old)).total_amount]).toEqual([before, '1000']);
    });

    it('correction : quantité comptée, motif obligatoire, zéro possible, jamais négatif', async () => {
      const s = await shop();
      expect((await correct(s, { counted: 7, expected: 10, reason: 'BREAKAGE', note: 'Carton tombé' })).body).toMatchObject({ change: -3, stock: 7 });
      expect((await correct(s, { counted: 9, expected: 7, reason: 'COUNT_ERROR' })).body).toMatchObject({ change: 2, stock: 9 });
      expect((await correct(s, { counted: 0, expected: 9, reason: 'THEFT' })).body.stock).toBe(0);
      for (const [body, code] of [
        [{ counted: -1, expected: 0 }, 'INVALID_QUANTITY'], [{ counted: 1.5, expected: 0 }, 'INVALID_QUANTITY'], [{ counted: '3', expected: 0 }, 'INVALID_QUANTITY'], [{ counted: 3 }, 'INVALID_QUANTITY'],
        [{ counted: 1, expected: 0, reason: '' }, 'REASON_REQUIRED'], [{ counted: 1, expected: 0, reason: 'OTHER' }, 'REASON_REQUIRED'],
      ] as [any, string][]) expect((await correct(s, body)).body.code).toBe(code);
      for (const body of [{ quantity: 0 }, { quantity: -5 }, { quantity: 2.5 }, { quantity: '5' }, { quantity: 1000001 }, {}]) expect((await receive(s, body)).body.code).toBe('INVALID_QUANTITY');
      expect((await receive(s, { quantity: 1, purchasePrice: '-1' })).body.code).toBe('INVALID_PRICE');
      expect((await history(s)).movements.map((m: any) => m.reason)).toEqual(['THEFT', 'COUNT_ERROR', 'BREAKAGE']);
      expect((await stock(s))[0]).toBe(0);
    });

    it('une vente pendant le comptage n’est pas effacée : la correction est refusée, puis refaite', async () => {
      const s = await shop();
      await sell(s, 2);
      expect((await correct(s, { counted: 9, expected: 10 })).body.code).toBe('STOCK_CHANGED');
      expect((await stock(s))[0]).toBe(8);
      expect((await correct(s, { counted: 7, expected: 8 })).body.stock).toBe(7);
    });

    it('réceptions, corrections et ventes en même temps : rien de perdu, historique continu', async () => {
      const s = await shop();
      const r = await Promise.all([
        ...Array.from({ length: 12 }, () => sell(s)), ...Array.from({ length: 5 }, () => receive(s, { quantity: 4 })), ...Array.from({ length: 4 }, () => correct(s, { counted: 9, expected: 10 })),
      ]);
      expect(r.every((x) => [201, 409].includes(x.status))).toBe(true);
      const done = (from: number, to: number) => r.slice(from, to).filter((x) => x.status === 201).length;
      expect(done(12, 17)).toBe(5);
      const central = (await stock(s))[0];
      expect(central).toBeGreaterThanOrEqual(0);
      expect(central).toBe(10 - done(0, 12) + 20 - done(17, 21));
      expect(await chained(s)).toBe(done(0, 21));
    });

    it('envoyée deux fois : comptée une fois ; sans clé : refusée ; la clé ne sert pas à un autre article', async () => {
      const s = await shop();
      const r = await Promise.all(Array.from({ length: 6 }, () => receive(s, { quantity: 5 }, { key: 'same' })));
      expect(r.map((x) => x.body.stock)).toEqual(Array(6).fill(15));
      expect((await receive(s, { quantity: 5 }, { key: 'same' })).body.replayed).toBe(true);
      expect((await receive(s, { quantity: 6 }, { key: 'same' })).body.code).toBe('IDEMPOTENCY_MISMATCH');
      expect((await receive(s, { quantity: 5 }, { key: 'same', product: s.q })).body).toMatchObject({ productId: s.q, stock: 15 });
      expect((await receive(s, { quantity: 5 }, { key: null })).body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
      const c = [await correct(s, { counted: 12, expected: 15 }, { key: 'count' }), await correct(s, { counted: 12, expected: 15 }, { key: 'count' })];
      expect(c.map((x) => [x.status, x.body.stock])).toEqual([[201, 12], [201, 12]]);
      expect(await chained(s)).toBe(2);
    });

    it('administrateur de l’entreprise seulement, y compris pour lire ; 402 sans accès', async () => {
      const a = await shop(), b = await shop(), closed = await shop('CDF', false);
      expect((await receive(a, { quantity: 5 }, { auth: a.staff })).status).toBe(403);
      expect((await correct(a, { counted: 5, expected: 10 }, { auth: a.staff })).status).toBe(403);
      expect((await history(a, a.staff)).code).toBe('FORBIDDEN');
      expect((await receive(b, { quantity: 5 }, { product: a.p })).status).toBe(404);
      expect((await correct(b, { counted: 5, expected: 10 }, { product: a.p })).status).toBe(404);
      expect((await history(b, b.admin, a.p)).code).toBe('NOT_FOUND');
      expect((await receive(b, { quantity: 5 }, { product: 'x' })).status).toBe(404);
      expect((await receive(closed, { quantity: 5 })).status).toBe(402);
      expect([await stock(a), await stock(closed)]).toEqual([[10, 10], [10, 10]]);
    });

    it('historique : article créé, avoir, annulation et transferts ; rien des dépôts des revendeurs', async () => {
      const s = await shop();
      const created = (await post(s.admin, '/products', { name: 'Huile', purchasePrice: 1, sellingPrice: 2, stockQuantity: 8, minStockAlert: 1, currency: 'CDF' })).body;
      expect((await history(s, s.admin, created.id)).movements).toMatchObject([{ kind: 'INITIAL', quantity_before: 0, change: 8, quantity_after: 8 }]);
      expect((await post(s.admin, '/products', { name: 'X', purchasePrice: 1, sellingPrice: 2, stockQuantity: -8 })).status).toBe(400);
      expect((await post(s.staff, '/products', { name: 'X', purchasePrice: 1, sellingPrice: 2, stockQuantity: 8 })).status).toBe(403);
      expect((await sql.query("SELECT 1 FROM products WHERE company_id = $1 AND name = 'X'", [s.id])).rowCount).toBe(0);
      const invoiced = (await sell(s, 3)).body.documentId;
      await credit(s, invoiced, {}, 'h');
      await sql.query('UPDATE companies SET legal_name = NULL WHERE id = $1', [s.id]);
      await put(s, (await sell(s, 1)).body.documentId, 'CANCELLED');
      const { docId } = (await post(s.staff, '/resellers/restock-request', { items: [{ product_id: s.p, quantity: 4 }] })).body;
      await put(s, docId, 'PAID');
      await sell(s, 1, { auth: s.staff });
      expect(await lines(s)).toEqual([['TRANSFER', 10, -4, 6], ['SALE_CANCELLED', 9, 1, 10], ['SALE', 10, -1, 9], ['CREDIT_NOTE', 7, 3, 10], ['SALE', 10, -3, 7]]);
      const [first] = (await history(s)).movements;
      expect(first).toMatchObject({ reseller: 'Revendeur', document: (await document(docId)).number });
      expect((await history(s, s.admin, s.p, `?before=${first.id}`)).movements).toHaveLength(4);
      await chained(s);
    });

    it('une vente refusée ne laisse aucune ligne', async () => {
      const s = await shop();
      await post(s.admin, '/sales/retail-checkout', { client: { name: 'C' }, items: [{ product_id: s.p, quantity: 1 }, { product_id: s.q, quantity: 11 }] });
      expect((await one('SELECT count(*)::int n FROM stock_movements WHERE company_id = $1', [s.id])).n).toBe(0);
    });

    it('l’historique ne se modifie ni ne s’efface, sauf avec toute l’entreprise', async () => {
      const s = await shop();
      await receive(s, { quantity: 1 });
      for (const q of ['UPDATE stock_movements SET change = 5', 'DELETE FROM stock_movements', 'TRUNCATE stock_movements']) await expect(sql.query(q)).rejects.toThrow('cannot be changed');
      const { id } = await one("INSERT INTO companies (name, country, currency) VALUES ('Fermée', 'CD', 'CDF') RETURNING id");
      await sql.query("INSERT INTO stock_movements (company_id, product_id, kind, quantity_before, change, quantity_after) VALUES ($1, $1, 'RECEIPT', 0, 1, 1)", [id]);
      await sql.query('DELETE FROM companies WHERE id = $1', [id]);
      expect((await one('SELECT count(*)::int n FROM stock_movements WHERE company_id = $1', [id])).n).toBe(0);
    });
  });

  describe('Réassort', () => {
    it('annuler un réassort dont les articles sont vendus est refusé ; sinon tout revient', async () => {
      const s = await shop();
      const { docId } = (await post(s.staff, '/resellers/restock-request', { items: [{ product_id: s.p, quantity: 4 }] })).body;
      expect((await put(s, docId, 'PAID')).status).toBe(200);
      expect((await sell(s, 12, { auth: s.staff })).status).toBe(201);
      const r = await put(s, docId, 'CANCELLED');
      expect([r.status, r.body.code]).toEqual([409, 'RESTOCK_SOLD']);
      expect(r.body.error).toContain('Savon');
      expect([await stock(s), (await document(docId)).status]).toEqual([[6, 2], 'PAID']);
      await sql.query('UPDATE reseller_stocks SET quantity = 4 WHERE reseller_id = $1', [s.staffId]);
      expect((await put(s, docId, 'CANCELLED')).status).toBe(200);
      expect(await stock(s)).toEqual([10, 0]);
    });

    it('vingt demandes au même instant : vingt numéros', async () => {
      const s = await shop();
      const r = await Promise.all(Array.from({ length: 20 }, () => post(s.staff, '/resellers/restock-request', { items: [{ product_id: s.p, quantity: 1 }] })));
      expect(r.map((x) => x.status)).toEqual(Array(20).fill(201));
      expect((await one('SELECT count(DISTINCT number)::int n FROM documents WHERE company_id = $1', [s.id])).n).toBe(20);
    });
  });
});
