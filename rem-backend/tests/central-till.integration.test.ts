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
    for (const f of [...files, '008_sale_seller.sql']) await sql.query(read(`../migrations/${f}`)); // 008 is re-runnable
    const pg = require('pg');
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (text: any, ...rest: any[]) {
      return query.call(this, typeof text === 'string' ? text.replace(/public\./g, '') : text, ...rest);
    };
    process.env.DATABASE_URL = `${url}${url!.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`;
    process.env.PG_POOL_MAX = '10';
    app = require('../src/app').default;
    db = require('../src/config/db').db;
  }, 30000);

  afterAll(async () => {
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
});
