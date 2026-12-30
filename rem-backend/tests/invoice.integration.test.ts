/**
 * Real PostgreSQL only: concurrency and rollback cannot be proven with a mock.
 *   INVOICE_TEST_DATABASE_URL='postgres://user:pass@127.0.0.1:5432/postgres?sslmode=disable' npx jest invoice.integration
 * Each run works in a schema of its own, dropped at the end. Only a local server is accepted.
 */
import { readFileSync } from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Client } from 'pg';

const url = process.env.INVOICE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('Local PostgreSQL only.');

suite('Factures sur un vrai PostgreSQL', () => {
  const schema = `invoice_test_${process.pid}`;
  let sql: Client, app: any, db: any;
  const ids: Record<string, string> = {};
  const token = (company: string, user: string, role: string) =>
    `Bearer ${jwt.sign({ id: user, companyId: company, role }, process.env.JWT_SECRET as string)}`;
  const one = async (text: string, params: any[] = []) => (await sql.query(text, params)).rows[0];

  const BE = {
    legal_country: 'BE', legal_name: 'Belge SRL', legal_address: 'Rue du Test 1', legal_postal_code: '1000', legal_city: 'Bruxelles',
    legal_bce: '0123.456.749', legal_vat_number: 'BE0123456749', vat_liable: true, vat_rate: '21', prices_include_vat: true,
  };
  const CD = {
    legal_country: 'CD', legal_name: 'Congo SARL', legal_address: '1 av. du Test', legal_city: 'Kinshasa',
    legal_nif: 'A0000000X', legal_rccm: 'CD/KNG/RCCM/00-B-00000', vat_liable: true, vat_rate: '16', prices_include_vat: true,
  };

  /** One company with its administrator, one depot and two products in stock. */
  async function company(key: string, country: string, currency: string) {
    ids[key] = (await one('INSERT INTO companies (name, country, currency, is_premium) VALUES ($1, $2, $3, true) RETURNING id', [key, country, currency])).id;
    for (const role of ['ADMIN', 'STAFF']) {
      ids[`${key}_${role}`] = (await one(
        'INSERT INTO users (company_id, first_name, last_name, email, role) VALUES ($1, $2, $2, $3, $4) RETURNING id',
        [ids[key], role, `${key}.${role}@example.org`, role])).id;
    }
    await sql.query('INSERT INTO resellers (id, company_id, name, email, password_hash) VALUES ($1, $2, $3, $4, $5)', [ids[`${key}_STAFF`], ids[key], 'Dépôt', `${key}@example.org`, 'x']);
    for (const [n, price] of [['p1', '100'], ['p2', '10.50']]) {
      ids[`${key}_${n}`] = (await one(
        'INSERT INTO products (company_id, name, purchase_price, selling_price, stock_quantity, currency) VALUES ($1, $2, 1, $3, 1000, $4) RETURNING id',
        [ids[key], `${key} ${n}`, price, currency])).id;
      await sql.query('INSERT INTO reseller_stocks (reseller_id, product_id, quantity) VALUES ($1, $2, 1000)', [ids[`${key}_STAFF`], ids[`${key}_${n}`]]);
    }
  }
  const admin = (k: string) => token(ids[k], ids[`${k}_ADMIN`], 'ADMIN');
  const staff = (k: string) => token(ids[k], ids[`${k}_STAFF`], 'STAFF');
  const sell = (k: string, items: any[], client: any = { name: 'Client' }) =>
    request(app).post('/api/sales/retail-checkout').set('Authorization', staff(k)).send({ client, items });
  const settings = (k: string, body: any, auth = admin(k)) => request(app).put('/api/company/legal').set('Authorization', auth).send(body);
  const invoice = (auth: string, id: string) => request(app).get(`/api/sales/documents/${id}/invoice`).set('Authorization', auth);
  const stock = async (k: string, p: string) =>
    (await one('SELECT quantity FROM reseller_stocks WHERE reseller_id = $1 AND product_id = $2', [ids[`${k}_STAFF`], ids[`${k}_${p}`]])).quantity;
  const counter = async (k: string) => (await one('SELECT last_number FROM company_invoice_counters WHERE company_id = $1', [ids[k]]))?.last_number ?? 0;

  beforeAll(async () => {
    sql = new Client({ connectionString: url });
    await sql.connect();
    await sql.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
    const read = (f: string) => readFileSync(path.join(__dirname, f), 'utf8').replace(/public\./g, '');
    await sql.query(read('fixtures/base-schema.sql'));
    await sql.query(read('../migrations/008_sale_seller.sql'));
    await sql.query(read('../migrations/009_stock_movements.sql'));
    // A sale made before the migration.
    await company('old', 'RDC', 'CDF');
    const old = await one("INSERT INTO documents (company_id, reseller_id, type, number, status, total_amount) VALUES ($1, $2, 'SALE', 'CASH-1', 'PAID', 210.50) RETURNING id", [ids.old, ids.old_STAFF]);
    ids.oldSale = old.id;
    await sql.query('INSERT INTO document_items (document_id, product_id, quantity, unit_price, total_price) VALUES ($1, $2, 2, 100, 200), ($1, $3, 1, 10.50, 10.50)', [old.id, ids.old_p1, ids.old_p2]);
    const migration = read('../migrations/004_legal_invoices.sql');
    await sql.query(migration);
    await sql.query(migration); // re-runnable
    for (const m of ['005_credit_notes', '006_fiscal_records', '006b_fiscal_records_lock']) await sql.query(read(`../migrations/${m}.sql`));

    // The code names public.* tables: rewrite them to this run's schema at the driver.
    const pg = require('pg');
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (text: any, ...rest: any[]) {
      return query.call(this, typeof text === 'string' ? text.replace(/public\./g, '') : text, ...rest);
    };
    process.env.DATABASE_URL = `${url}${url!.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`;
    process.env.PG_POOL_MAX = '10';
    process.env.STRIPE_SECRET_KEY = 'sk_test_unused';
    app = require('../src/app').default;
    db = require('../src/config/db').db;
    await company('be', 'Belgique', 'EUR');
    await company('cd', 'RDC', 'CDF');
    await company('raw', 'RDC', 'USD');
    expect((await settings('be', BE)).status).toBe(200);
    expect((await settings('cd', CD)).status).toBe(200);
  }, 30000);

  afterAll(async () => {
    await db?.end();
    await sql?.query(`DROP SCHEMA ${schema} CASCADE`);
    await sql?.end();
  });

  it('numérote 40 ventes simultanées sans trou ni doublon, chaque entreprise ayant sa suite', async () => {
    const sales = await Promise.all(Array.from({ length: 40 }, (_, i) =>
      // Products in opposite orders: a deadlock would fail one of the sales.
      sell(i % 2 ? 'be' : 'cd', (i % 4 < 2 ? ['p1', 'p2'] : ['p2', 'p1']).map((p) => ({ product_id: ids[`${i % 2 ? 'be' : 'cd'}_${p}`], quantity: 1 })))));
    expect(sales.map((s) => s.status)).toEqual(Array(40).fill(201));
    for (const k of ['be', 'cd']) {
      const rows = (await sql.query('SELECT invoice_number FROM documents WHERE company_id = $1 ORDER BY 1', [ids[k]])).rows;
      expect(rows.map((r) => r.invoice_number)).toEqual(Array.from({ length: 20 }, (_, i) => `F-${String(i + 1).padStart(6, '0')}`));
      expect(await stock(k, 'p1')).toBe(980);
    }
  }, 30000);

  it('annule tout si une ligne échoue : ni stock, ni client, ni vente, ni numéro consommé', async () => {
    const before = [await stock('be', 'p1'), await counter('be'), (await one('SELECT count(*)::int n FROM documents')).n];
    const r = await sell('be', [{ product_id: ids.be_p1, quantity: 5 }, { product_id: ids.be_p2, quantity: 5000 }], { name: 'Jamais créé' });
    expect(r.status).toBe(409);
    expect([await stock('be', 'p1'), await counter('be'), (await one('SELECT count(*)::int n FROM documents')).n]).toEqual(before);
    expect(await one("SELECT 1 FROM clients WHERE name = 'Jamais créé'")).toBeUndefined();
  });

  it('rend le numéro si la transaction échoue après l’avoir pris', async () => {
    const before = await counter('be');
    await sql.query(`CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$;
      CREATE TRIGGER boom BEFORE UPDATE OF invoice_number ON documents FOR EACH ROW EXECUTE FUNCTION boom()`);
    const s0 = await stock('be', 'p1');
    const failed = await sell('be', [{ product_id: ids.be_p1, quantity: 1 }]);
    await sql.query('DROP TRIGGER boom ON documents');
    expect(failed.status).toBe(500);
    expect(await stock('be', 'p1')).toBe(s0);
    expect(await counter('be')).toBe(before);
    expect((await sell('be', [{ product_id: ids.be_p1, quantity: 1 }])).body.invoiceNumber).toBe(`F-${String(before + 1).padStart(6, '0')}`);
  });

  it('ignore l’entreprise écrite dans la requête et refuse le produit d’une autre', async () => {
    const r = await sell('be', [{ product_id: ids.be_p1, quantity: 1 }], { name: 'Pirate', company_id: ids.cd });
    expect(r.status).toBe(201);
    expect((await one('SELECT company_id FROM documents WHERE id = $1', [r.body.documentId])).company_id).toBe(ids.be);
    expect((await one("SELECT company_id FROM clients WHERE name = 'Pirate'")).company_id).toBe(ids.be);
    expect((await sell('be', [{ product_id: ids.cd_p1, quantity: 1 }])).status).toBe(404);
    expect((await sell('be', [{ product_id: ids.be_p1, quantity: -3 }])).status).toBe(400);
  });

  it('isole factures, articles, réglages et synchronisation entre entreprises', async () => {
    const { documentId } = (await sell('cd', [{ product_id: ids.cd_p1, quantity: 1 }])).body;
    expect((await invoice(admin('be'), documentId)).status).toBe(404);
    expect((await invoice(admin('cd'), documentId)).status).toBe(200);
    expect((await request(app).get(`/api/sales/documents/${documentId}/items`).set('Authorization', admin('be'))).body.data).toEqual([]);
    expect((await request(app).post(`/api/sales/documents/${documentId}/invoice`).set('Authorization', admin('be'))).status).toBe(404);
    expect((await request(app).patch(`/api/company/products/${ids.cd_p1}/vat-rate`).set('Authorization', admin('be')).send({ vatRate: 0 })).status).toBe(404);
    const sync = await request(app).post('/api/sales/sync').set('Authorization', admin('be'))
      .send({ id: documentId, type: 'SALE', number: 'X', status: 'CANCELLED', totalAmount: 0, items: [] });
    expect(sync.status).toBe(409);
    expect((await one('SELECT status FROM documents WHERE id = $1', [documentId])).status).toBe('PAID');
  });

  it('réserve les réglages à l’administrateur', async () => {
    expect((await settings('be', BE, staff('be'))).status).toBe(403);
    expect((await request(app).get('/api/company/legal').set('Authorization', staff('be'))).status).toBe(403);
    expect((await request(app).get('/api/company/legal')).status).toBe(401);
    const bad = await settings('be', { ...BE, legal_bce: '0123.456.700' });
    expect(bad.status).toBe(400);
    expect(bad.body.errors).toEqual({ legal_bce: 'invalid' });
  });

  it('fige l’émetteur, le client et la TVA : un réglage modifié ne change pas une facture émise', async () => {
    const { documentId } = (await sell('cd', [{ product_id: ids.cd_p1, quantity: 3 }], { name: 'Client Pro', tax_id: 'b1111111y', address: 'Gombe' })).body;
    const before = (await invoice(admin('cd'), documentId)).body.data;
    expect(before).toMatchObject({
      issued: true, currency: 'CDF', issuer: { name: 'Congo SARL', nif: 'A0000000X' }, customer: { name: 'Client Pro', tax_id: 'B1111111Y' },
      totals: { net: '258.62', vat: '41.38', gross: '300.00' }, fiscal_device: null,
    });
    await settings('cd', { ...CD, legal_name: 'Nouveau nom', vat_rate: '5' });
    await sql.query("UPDATE products SET name = 'Renommé' WHERE id = $1", [ids.cd_p1]);
    expect((await invoice(admin('cd'), documentId)).body.data).toEqual(before);
    await settings('cd', CD);
  });

  it('applique le taux de chaque produit et le prix HT quand l’entreprise le choisit', async () => {
    await settings('be', { ...BE, prices_include_vat: false });
    await request(app).patch(`/api/company/products/${ids.be_p2}/vat-rate`).set('Authorization', admin('be')).send({ vatRate: '6' });
    const { documentId, totalAmount } = (await sell('be', [{ product_id: ids.be_p1, quantity: 1 }, { product_id: ids.be_p2, quantity: 2 }])).body;
    expect(totalAmount).toBe('143.26'); // 100 + 21 % + 21 + 6 %
    expect((await invoice(admin('be'), documentId)).body.data.totals.breakdown).toEqual([
      { rate: '21.00', net: '100.00', vat: '21.00', gross: '121.00' }, { rate: '6.00', net: '21.00', vat: '1.26', gross: '22.26' },
    ]);
    await settings('be', BE);
  });

  it('enregistre la vente sans facture tant que l’identité manque, puis l’émet sans changer le total', async () => {
    const sale = (await sell('raw', [{ product_id: ids.raw_p1, quantity: 1 }])).body;
    expect(sale).toMatchObject({ success: true, totalAmount: '100.00', invoiceNumber: null });
    const view = (await invoice(admin('raw'), sale.documentId)).body.data;
    expect(view).toMatchObject({ issued: false, can_issue: false, totals: { net: null, vat: null, gross: '100.00' } });
    expect(view.missing).toContain('legal_name');
    const issue = () => request(app).post(`/api/sales/documents/${sale.documentId}/invoice`).set('Authorization', admin('raw'));
    expect((await issue()).status).toBe(422);
    // Prices declared net: this sale was still charged 100, so the tax is extracted from it.
    await settings('raw', { ...CD, prices_include_vat: false });
    expect((await issue()).body).toMatchObject({ success: true, invoiceNumber: 'F-000001' });
    expect((await issue()).body.invoiceNumber).toBe('F-000001'); // same invoice, no second number
    expect((await invoice(admin('raw'), sale.documentId)).body.data.totals).toMatchObject({ net: '86.21', vat: '13.79', gross: '100.00' });
  });

  it('ouvre une vente antérieure à la migration, sans rien inventer', async () => {
    const view = (await invoice(admin('old'), ids.oldSale)).body.data;
    expect(view).toMatchObject({ issued: false, currency: 'CDF', vat_liable: null, totals: { net: null, vat: null, gross: '210.50' } });
    expect(view.lines).toHaveLength(2);
    const list = await request(app).get('/api/sales/documents?search=CASH-1').set('Authorization', admin('old'));
    expect(list.body.data[0]).toMatchObject({ number: 'CASH-1', invoice_number: null, currency: 'CDF' });
  });

  it('écrit la mention légale au lieu d’un taux à 0 % quand l’entreprise n’est pas assujettie', async () => {
    await settings('be', { ...BE, vat_liable: false });
    const { documentId } = (await sell('be', [{ product_id: ids.be_p1, quantity: 1 }])).body;
    const view = (await invoice(admin('be'), documentId)).body.data;
    expect(view).toMatchObject({ issued: true, vat_liable: false, vat_mention: 'Régime particulier de la franchise de taxe', totals: { vat: '0.00', gross: '100.00', breakdown: [] } });
    expect(view.lines[0].vat_rate).toBeNull();
    await settings('be', BE);
  });

  it('n’émet pas de facture à 0 % sans justification écrite', async () => {
    await request(app).patch(`/api/company/products/${ids.be_p2}/vat-rate`).set('Authorization', admin('be')).send({ vatRate: '0' });
    expect((await sell('be', [{ product_id: ids.be_p2, quantity: 1 }])).body.invoiceNumber).toBeNull();
    await settings('be', { ...BE, vat_exemption_mention: 'Exonéré, article X' });
    const ok = (await sell('be', [{ product_id: ids.be_p2, quantity: 1 }])).body;
    expect((await invoice(admin('be'), ok.documentId)).body.data.vat_mention).toBe('Exonéré, article X');
  });

  it('ne touche pas une facture que l’on annule : elle garde numéro et statut, un avoir la corrige', async () => {
    const { documentId, invoiceNumber } = (await sell('cd', [{ product_id: ids.cd_p1, quantity: 1 }])).body;
    const put = (status: string) => request(app).put(`/api/sales/documents/${documentId}`).set('Authorization', admin('cd')).send({ status });
    const s0 = await stock('cd', 'p1');
    expect((await put('CANCELLED')).status).toBe(200);
    expect(await stock('cd', 'p1')).toBe(s0 + 1);
    expect((await put('PAID')).status).toBe(400);
    expect((await put('DRAFT')).status).toBe(409);
    expect((await invoice(admin('cd'), documentId)).body.data).toMatchObject({ status: 'PAID', invoice_number: invoiceNumber, credit: { remaining: '0.00', can_credit: false } });
  });

  it('refuse un mélange de devises', async () => {
    await sql.query("UPDATE products SET currency = 'USD' WHERE id = $1", [ids.cd_p2]);
    expect((await sell('cd', [{ product_id: ids.cd_p1, quantity: 1 }, { product_id: ids.cd_p2, quantity: 1 }])).body.code).toBe('MIXED_CURRENCIES');
  });

  it('encaisse deux fois le même brouillon simultanément : une seule réussit, une seule facture', async () => {
    const draft = (await request(app).post('/api/sales/documents').set('Authorization', admin('be'))
      .send({ type: 'INVOICE', status: 'DRAFT', items: [{ product_id: ids.be_p1, quantity: 1 }] })).body;
    expect(draft.invoiceNumber).toBeNull();
    const before = await counter('be');
    const put = () => request(app).put(`/api/sales/documents/${draft.documentId}`).set('Authorization', admin('be')).send({ status: 'PAID' });
    expect((await Promise.all([put(), put()])).map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await counter('be')).toBe(before + 1);
  });
});
