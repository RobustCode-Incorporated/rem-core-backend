/**
 * Credit notes on a real PostgreSQL (same rules as invoice.integration.test.ts):
 *   INVOICE_TEST_DATABASE_URL='postgres://user:pass@127.0.0.1:5432/postgres?sslmode=disable' npx jest creditNote
 */
import { readFileSync } from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Client } from 'pg';

const url = process.env.INVOICE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('Local PostgreSQL only.');

const LEGAL = {
  legal_country: 'CD', legal_name: 'Congo SARL', legal_address: '1 av. du Test', legal_city: 'Kinshasa',
  legal_nif: 'A0000000X', legal_rccm: 'CD/KNG/RCCM/00-B-00000', vat_liable: true, vat_rate: '16', prices_include_vat: true,
};

suite('Avoirs sur un vrai PostgreSQL', () => {
  const schema = `credit_test_${process.pid}`;
  let sql: Client, app: any, db: any, keys = 0;
  const ids: Record<string, string> = {};
  const one = async (text: string, params: any[] = []) => (await sql.query(text, params)).rows[0];
  const token = (k: string, role: string) => `Bearer ${jwt.sign({ id: ids[`${k}_${role}`], companyId: ids[k], role }, process.env.JWT_SECRET as string)}`;
  const admin = (k: string) => token(k, 'ADMIN');
  const staff = (k: string) => token(k, 'STAFF');
  const get = async (p: string, auth: string) => (await request(app).get(`/api${p}`).set('Authorization', auth)).body;
  const settings = (k: string, body: any) => request(app).put('/api/company/legal').set('Authorization', admin(k)).send(body);

  async function company(k: string, legal: any = LEGAL) {
    ids[k] = (await one("INSERT INTO companies (name, country, currency, is_premium) VALUES ($1, 'RDC', 'USD', true) RETURNING id", [k])).id;
    for (const role of ['ADMIN', 'STAFF']) {
      ids[`${k}_${role}`] = (await one('INSERT INTO users (company_id, first_name, last_name, email, role) VALUES ($1, $2, $2, $3, $4) RETURNING id', [ids[k], role, `${k}.${role}@example.org`, role])).id;
    }
    await sql.query("INSERT INTO resellers (id, company_id, name, email, password_hash) VALUES ($1, $2, 'Dépôt', $3, 'x')", [ids[`${k}_STAFF`], ids[k], `${k}@example.org`]);
    for (const [n, price] of [['p1', '100'], ['p2', '3.35']]) {
      ids[`${k}_${n}`] = (await one("INSERT INTO products (company_id, name, purchase_price, selling_price, stock_quantity, currency) VALUES ($1, $2, 1, $3, 1000, 'USD') RETURNING id", [ids[k], n, price])).id;
      await sql.query('INSERT INTO reseller_stocks (reseller_id, product_id, quantity) VALUES ($1, $2, 1000)', [ids[`${k}_STAFF`], ids[`${k}_${n}`]]);
    }
    if (legal) expect((await settings(k, legal)).status).toBe(200);
  }
  /** Sale at the till of the depot: paid, invoiced. */
  const sell = async (k: string, p1: number, p2 = 0, client: any = { name: 'Client' }) => {
    const items = [[p1, 'p1'], [p2, 'p2']].filter(([q]) => q).map(([quantity, p]) => ({ product_id: ids[`${k}_${p}`], quantity }));
    const r = await request(app).post('/api/sales/retail-checkout').set('Authorization', staff(k)).send({ client, items });
    expect(r.status).toBe(201);
    const lines = (await sql.query('SELECT id, product_name FROM document_items WHERE document_id = $1', [r.body.documentId])).rows;
    return { id: r.body.documentId as string, number: r.body.invoiceNumber as string, line: (p: string) => lines.find((l) => l.product_name === p).id as string };
  };
  const credit = (k: string, doc: string, body: any, key = `key-${++keys}`, auth = admin(k)) =>
    request(app).post(`/api/sales/documents/${doc}/credit-notes`).set('Authorization', auth).set('X-Idempotency-Key', key)
      .send({ mode: 'full', restock: false, reason: 'Retour client', ...body });
  const put = (k: string, doc: string, status: string, extra = {}) => request(app).put(`/api/sales/documents/${doc}`).set('Authorization', admin(k)).send({ status, ...extra });
  const stock = async (k: string, p: string) => (await one('SELECT quantity FROM reseller_stocks WHERE reseller_id = $1 AND product_id = $2', [ids[`${k}_STAFF`], ids[`${k}_${p}`]])).quantity;
  const row = (id: string) => one('SELECT * FROM documents WHERE id = $1', [id]);
  /** What only the past, or somebody who switches the triggers off, can write. */
  const force = async (text: string, params: any[]) => {
    await sql.query('SET session_replication_role = replica');
    await sql.query(text, params);
    await sql.query('SET session_replication_role = origin');
  };
  const count = async (k: string) => (await one('SELECT count(*)::int n FROM credit_notes WHERE company_id = $1', [ids[k]])).n;

  beforeAll(async () => {
    sql = new Client({ connectionString: url });
    await sql.connect();
    await sql.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
    const read = (f: string) => readFileSync(path.join(__dirname, f), 'utf8').replace(/public\./g, '');
    await sql.query(read('fixtures/base-schema.sql'));
    await sql.query(read('../migrations/008_sale_seller.sql'));
    await sql.query(read('../migrations/009_stock_movements.sql'));
    await sql.query(read('../migrations/004_legal_invoices.sql'));
    const migration = read('../migrations/005_credit_notes.sql');
    await sql.query(migration);
    await sql.query(migration); // re-runnable
    for (const m of ['006_fiscal_records', '006b_fiscal_records_lock']) await sql.query(read(`../migrations/${m}.sql`));

    const pg = require('pg');
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (text: any, ...rest: any[]) {
      return query.call(this, typeof text === 'string' ? text.replace(/public\./g, '') : text, ...rest);
    };
    process.env.DATABASE_URL = `${url}${url!.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`;
    process.env.PG_POOL_MAX = '10';
    app = require('../src/app').default;
    db = require('../src/config/db').db;
    for (const k of ['a', 'b', 'race', 'reg', 'rev', 'old', 'net', 'ex']) await company(k);
    await company('raw', null);
  }, 30000);

  afterAll(async () => {
    await db?.end();
    await sql?.query(`DROP SCHEMA ${schema} CASCADE`);
    await sql?.end();
  });

  it('avoir total : mêmes montants, client et TVA que la facture, qui ne change pas', async () => {
    const sale = await sell('a', 3, 2, { name: 'Client Pro', tax_id: 'B1', address: 'Gombe' });
    const before = await row(sale.id);
    const invoice = (await get(`/sales/documents/${sale.id}/invoice`, admin('a'))).data;
    // The settings change between the invoice and its credit note.
    await settings('a', { ...LEGAL, legal_address: '2 av. Nouvelle', vat_rate: '5' });
    await sql.query("UPDATE clients SET name = 'Autre nom' WHERE company_id = $1", [ids.a]);
    const r = await credit('a', sale.id, { reason: 'Marchandise retournée' });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ number: 'A-000001', gross: '306.70' });

    const note = (await get(`/sales/credit-notes/${r.body.data.id}`, admin('a'))).data;
    expect(note).toMatchObject({
      type: 'CREDIT_NOTE', invoice_number: 'A-000001', currency: 'USD', customer: { name: 'Client Pro', tax_id: 'B1', address: 'Gombe' },
      issuer: { nif: 'A0000000X', address: '2 av. Nouvelle' }, fiscal_device: null,
      credit_note: { document_id: sale.id, invoice_number: sale.number, invoice_date: invoice.invoice_date, reason: 'Marchandise retournée', restocked: false },
    });
    expect(note.totals).toEqual(invoice.totals);
    expect(note.lines.map(({ id, unit_price, total, ...l }: any) => l)).toEqual(invoice.lines.map(({ id, unit_price, total, ...l }: any) => l));
    expect(await row(sale.id)).toEqual(before);

    // Frozen: later settings do not change it.
    await settings('a', { ...LEGAL, legal_name: 'Nouveau nom' });
    expect((await get(`/sales/credit-notes/${r.body.data.id}`, admin('a'))).data).toEqual(note);
    await settings('a', LEGAL);
  });

  it('avoirs partiels et réduction de prix : la somme redonne la facture au centime', async () => {
    const sale = await sell('a', 3, 7); // 300.00 + 23.45
    const total = await row(sale.id);
    const steps = [
      { mode: 'quantity', lines: [{ id: sale.line('p1'), quantity: 1 }, { id: sale.line('p2'), quantity: 2 }] },
      { mode: 'discount', lines: [{ id: sale.line('p2'), amount: '1,01' }] },
      { mode: 'quantity', lines: [{ id: sale.line('p2'), quantity: 3 }] },
      { mode: 'full' },
    ];
    for (const s of steps) {
      const preview = await request(app).post(`/api/sales/documents/${sale.id}/credit-notes/preview`).set('Authorization', admin('a')).send({ restock: false, ...s });
      const made = await credit('a', sale.id, s);
      expect(made.status).toBe(201);
      expect(preview.body.data.gross).toBe(made.body.data.gross); // the preview writes nothing and says the same
    }
    const sum = await one('SELECT SUM(net_amount) net, SUM(vat_amount) vat, SUM(gross_amount) gross, count(*)::int n FROM credit_notes WHERE document_id = $1', [sale.id]);
    expect(sum).toEqual({ net: total.net_amount, vat: total.vat_amount, gross: total.total_amount, n: 4 });
    const again = await credit('a', sale.id, {});
    expect([again.status, again.body.code]).toEqual([409, 'ALREADY_CREDITED']);
  });

  it('ne dépasse jamais la facture, par ligne', async () => {
    const sale = await sell('a', 3, 1);
    const p1 = sale.line('p1');
    const codes = async (body: any) => { const r = await credit('a', sale.id, body); return [r.status, r.body.code]; };
    expect(await codes({ mode: 'quantity', lines: [{ id: p1, quantity: 4 }] })).toEqual([409, 'EXCEEDS_REMAINING']);
    expect((await credit('a', sale.id, { mode: 'quantity', lines: [{ id: p1, quantity: 2 }] })).status).toBe(201);
    expect(await codes({ mode: 'quantity', lines: [{ id: p1, quantity: 2 }] })).toEqual([409, 'EXCEEDS_REMAINING']);
    expect(await codes({ mode: 'discount', lines: [{ id: p1, amount: '100' }] })).toEqual([409, 'EXCEEDS_REMAINING']);
    const other = await sell('a', 1);
    expect(await codes({ mode: 'quantity', lines: [{ id: other.line('p1'), quantity: 1 }] })).toEqual([404, 'LINE_NOT_FOUND']);
    expect(await codes({ reason: '' })).toEqual([400, 'REASON_REQUIRED']);
  });

  it('demandes simultanées : ni dépassement, ni trou, ni doublon', async () => {
    const sale = await sell('race', 5);
    const others = await Promise.all(Array.from({ length: 10 }, () => sell('race', 1, 1)));
    const s0 = await stock('race', 'p1');
    // 12 requests for 1 unit of 5, mixed with 10 credit notes on other invoices and 10 sales.
    const [same, rest, sales] = await Promise.all([
      Promise.all(Array.from({ length: 12 }, () => credit('race', sale.id, { mode: 'quantity', restock: true, lines: [{ id: sale.line('p1'), quantity: 1 }] }))),
      Promise.all(others.map((o) => credit('race', o.id, { restock: true }))),
      Promise.all(Array.from({ length: 10 }, () => sell('race', 1, 1))),
    ]);
    expect(same.filter((r) => r.status === 201)).toHaveLength(5);
    expect(same.filter((r) => r.status === 409)).toHaveLength(7);
    expect(rest.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(sales).toHaveLength(10);
    const numbers = (await sql.query('SELECT number FROM credit_notes WHERE company_id = $1 ORDER BY sequence', [ids.race])).rows.map((r) => r.number);
    expect(numbers).toEqual(Array.from({ length: 15 }, (_, i) => `A-${String(i + 1).padStart(6, '0')}`));
    expect(await stock('race', 'p1')).toBe(s0 + 5 + 10 - 10);
    // Two full credit notes at once, one through the old route.
    const full = await sell('race', 2);
    const both = await Promise.all([credit('race', full.id, { restock: true }), put('race', full.id, 'CANCELLED')]);
    expect(both.filter((r) => r.status < 300)).toHaveLength(1);
    expect(both.filter((r) => r.status === 409)).toHaveLength(1);
    expect(await stock('race', 'p1')).toBe(s0 + 5);
  }, 30000);

  it('même demande répétée : un seul avoir, un seul retour en stock', async () => {
    const sale = await sell('a', 4);
    const [s0, n0] = [await stock('a', 'p1'), await count('a')];
    const body = { mode: 'quantity', restock: true, lines: [{ id: sale.line('p1'), quantity: 1 }] };
    const all = await Promise.all(Array.from({ length: 6 }, () => credit('a', sale.id, body, 'same-key')));
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
    expect(new Set(all.map((r) => r.body.data.id)).size).toBe(1);
    expect([await stock('a', 'p1'), await count('a')]).toEqual([s0 + 1, n0 + 1]);
    expect((await credit('a', sale.id, { ...body, reason: 'Autre' }, 'same-key')).body.code).toBe('IDEMPOTENCY_MISMATCH');
    expect((await credit('a', (await sell('a', 1)).id, {}, 'same-key')).body.code).toBe('IDEMPOTENCY_MISMATCH');
    const without = await request(app).post(`/api/sales/documents/${sale.id}/credit-notes`).set('Authorization', admin('a')).send({ ...body, reason: 'x' });
    expect([without.status, without.body.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    // The same key in another company is another request.
    expect((await credit('b', (await sell('b', 1)).id, {}, 'same-key')).status).toBe(201);
  });

  it('un échec rend le numéro et ne laisse rien', async () => {
    const sale = await sell('a', 1);
    const before = [await stock('a', 'p1'), await count('a')];
    await sql.query(`CREATE FUNCTION boom_c() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$;
      CREATE TRIGGER boom BEFORE INSERT ON credit_note_items FOR EACH ROW EXECUTE FUNCTION boom_c()`);
    const failed = await credit('a', sale.id, { restock: true });
    await sql.query('DROP TRIGGER boom ON credit_note_items');
    expect([failed.status, failed.body.error]).toEqual([500, "Erreur lors de l'émission de l'avoir."]);
    expect([await stock('a', 'p1'), await count('a')]).toEqual(before);
    expect((await credit('a', sale.id, { restock: true })).body.data.number).toBe(`A-${String(before[1] + 1).padStart(6, '0')}`);
  });

  it('retour en stock au choix, et jamais deux fois', async () => {
    const sale = await sell('a', 5);
    const s0 = await stock('a', 'p1');
    const units = (quantity: number, restock: boolean) => credit('a', sale.id, { mode: 'quantity', restock, lines: [{ id: sale.line('p1'), quantity }] });
    expect((await units(2, false)).status).toBe(201);
    expect(await stock('a', 'p1')).toBe(s0);
    expect((await units(1, true)).status).toBe(201);
    expect(await stock('a', 'p1')).toBe(s0 + 1);
    // The old route credits and puts back only what is left.
    expect((await put('a', sale.id, 'CANCELLED')).status).toBe(200);
    expect(await stock('a', 'p1')).toBe(s0 + 3);
    expect((await put('a', sale.id, 'CANCELLED')).body.code).toBe('ALREADY_CREDITED');
    expect(await stock('a', 'p1')).toBe(s0 + 3);
  });

  it('ancienne route d’annulation : émet l’avoir total, la facture garde son statut', async () => {
    const sale = await sell('a', 1);
    const r = await put('a', sale.id, 'CANCELLED');
    expect(r.body).toMatchObject({ success: true, invoiceNumber: sale.number, creditNoteNumber: expect.stringMatching(/^A-\d{6}$/) });
    const note = (await get(`/sales/credit-notes/${r.body.creditNoteId}`, admin('a'))).data;
    expect(note.credit_note).toMatchObject({ restocked: true, reason: expect.stringContaining(`Annulation de la facture ${sale.number} du `) });
    expect(await row(sale.id)).toMatchObject({ status: 'PAID', invoice_number: sale.number, total_amount: '100.00' });
    const patch = await request(app).patch(`/api/sales/documents/${(await sell('a', 1)).id}/status`).set('Authorization', admin('a')).send({ status: 'CANCELLED', reason: 'Erreur de caisse' });
    expect((await get(`/sales/credit-notes/${patch.body.creditNoteId}`, admin('a'))).data.credit_note.reason).toBe('Erreur de caisse');
  });

  it('document sans facture : annulation comme avant, sans avoir', async () => {
    const sale = await sell('raw', 2);
    expect(sale.number).toBeNull();
    const s0 = await stock('raw', 'p1');
    expect((await credit('raw', sale.id, {})).body.code).toBe('NOT_ISSUED');
    const r = await put('raw', sale.id, 'CANCELLED');
    expect(r.body).toEqual({ success: true, message: 'Document mis à jour avec succès', invoiceNumber: null });
    expect((await row(sale.id)).status).toBe('CANCELLED');
    expect(await stock('raw', 'p1')).toBe(s0 + 2);
    expect(await count('raw')).toBe(0);
    expect((await get(`/sales/documents/${sale.id}/invoice`, admin('raw'))).data.credit).toBeNull();
  });

  it('facture non payée : l’avoir ne rend aucun stock, le paiement ne livre que le reste', async () => {
    const auth = admin('b');
    const draft = (await request(app).post('/api/sales/documents').set('Authorization', auth)
      .send({ type: 'SALE', status: 'DRAFT', items: [{ product_id: ids.b_p1, quantity: 5 }] })).body.documentId;
    expect((await request(app).post(`/api/sales/documents/${draft}/invoice`).set('Authorization', auth)).status).toBe(200);
    const line = (await one('SELECT id FROM document_items WHERE document_id = $1', [draft])).id;
    const central = async () => (await one('SELECT stock_quantity FROM products WHERE id = $1', [ids.b_p1])).stock_quantity;
    const s0 = await central();
    expect((await credit('b', draft, { restock: true })).body.code).toBe('RESTOCK_NOT_ALLOWED');
    expect((await credit('b', draft, { mode: 'quantity', lines: [{ id: line, quantity: 2 }] })).status).toBe(201);
    expect((await put('b', draft, 'PAID')).status).toBe(200);
    expect(await central()).toBe(s0 - 3);
    expect((await credit('b', draft, { restock: true })).status).toBe(201);
    expect(await central()).toBe(s0);

    const other = (await request(app).post('/api/sales/documents').set('Authorization', auth)
      .send({ type: 'SALE', status: 'DRAFT', items: [{ product_id: ids.b_p1, quantity: 1 }] })).body.documentId;
    await request(app).post(`/api/sales/documents/${other}/invoice`).set('Authorization', auth);
    expect((await put('b', other, 'CANCELLED')).status).toBe(200);
    expect((await put('b', other, 'PAID')).body.code).toBe('ALREADY_CREDITED');
    expect(await central()).toBe(s0);
  });

  it('la synchronisation mobile ne peut ni annuler, ni rouvrir, ni modifier une facture émise', async () => {
    const sale = await sell('a', 1);
    const sync = (id: string, status: string) => request(app).post('/api/sales/sync').set('Authorization', admin('a'))
      .send({ id, type: 'SALE', number: 'X', status, totalAmount: 1, items: [] });
    const before = await row(sale.id);
    expect((await sync(sale.id, 'CANCELLED')).body.code).toBe('CREDIT_NOTE_REQUIRED');
    expect((await sync(sale.id, 'DRAFT')).status).toBe(201);
    expect(await row(sale.id)).toEqual(before);
    const mobile = '00000000-0000-4000-8000-000000000001';
    expect((await sync(mobile, 'DRAFT')).status).toBe(201);
    expect((await sync(mobile, 'CANCELLED')).status).toBe(201); // not issued: as before
    expect((await row(mobile)).status).toBe('CANCELLED');
  });

  it('droits et isolation : administrateur seul, chaque entreprise chez elle, 402 sans abonnement', async () => {
    const sale = await sell('a', 1);
    expect((await credit('a', sale.id, {}, undefined, staff('a'))).status).toBe(403);
    expect((await credit('a', sale.id, {}, undefined, admin('b'))).status).toBe(404);
    expect((await request(app).post(`/api/sales/documents/${sale.id}/credit-notes/preview`).set('Authorization', admin('b')).send({ mode: 'full', restock: false })).status).toBe(404);
    expect((await request(app).get('/api/sales/credit-notes')).status).toBe(401);
    const { id } = (await credit('a', sale.id, {})).body.data;
    const status = async (p: string, auth: string) => (await request(app).get(`/api/sales/credit-notes${p}`).set('Authorization', auth)).status;
    expect(await status(`/${id}`, admin('b'))).toBe(404);
    expect(await status(`/${id}`, staff('a'))).toBe(200); // its own sale
    expect(await status('/nope', admin('a'))).toBe(404);
    const central = (await request(app).post('/api/sales/documents').set('Authorization', admin('a'))
      .send({ type: 'SALE', status: 'PAID', items: [{ product_id: ids.a_p1, quantity: 1 }] })).body;
    const hidden = (await credit('a', central.documentId, {})).body.data.id;
    expect(await status(`/${hidden}`, staff('a'))).toBe(404);
    const seen = (await get('/sales/credit-notes?all=true', staff('a'))).data.map((n: any) => n.id);
    expect(seen).toContain(id);
    expect(seen).not.toContain(hidden);
    expect((await get('/sales/credit-notes?all=true', admin('b'))).data.map((n: any) => n.id)).not.toContain(id);
    await sql.query('UPDATE companies SET is_premium = false WHERE id = $1', [ids.a]);
    expect(await status('', admin('a'))).toBe(402);
    expect((await credit('a', central.documentId, {})).status).toBe(402);
    await sql.query('UPDATE companies SET is_premium = true WHERE id = $1', [ids.a]);
  });

  it('registre : ordre des numéros, dates, recherche, totaux et export complet', async () => {
    for (let i = 0; i < 4; i++) await credit('reg', (await sell('reg', 1, 0, { name: i ? 'Alpha' : 'Beta 100%' })).id, { reason: `Motif ${i}` });
    await force("UPDATE credit_notes SET credit_date = DATE '2026-01-01' + sequence WHERE company_id = $1", [ids.reg]);
    const list = (q = '') => get(`/sales/credit-notes?${q}`, admin('reg'));
    const all = await list('all=true');
    expect(all.data.map((n: any) => n.number)).toEqual(['A-000001', 'A-000002', 'A-000003', 'A-000004']);
    expect(all.data[0]).toMatchObject({ date: '2026-01-02', invoice_number: 'F-000001', customer: 'Beta 100%', reason: 'Motif 0', net: '86.21', vat: '13.79', gross: '100.00', currency: 'USD' });
    expect(all.totals).toEqual([{ currency: 'USD', count: 4, net: '344.84', vat: '55.16', gross: '400.00' }]);
    expect((await list('from=2026-01-03&to=2026-01-04')).data.map((n: any) => n.number)).toEqual(['A-000002', 'A-000003']); // both days included
    expect((await list('search=0%25')).data).toHaveLength(1); // % is a character, not a wildcard
    const page = await list('limit=3&page=2');
    expect([page.data.length, page.meta]).toEqual([1, { totalItems: 4, totalPages: 2, currentPage: 2, limit: 3 }]);
    expect(page.totals[0].gross).toBe('400.00'); // totals of the period, not of the page
    for (const bad of ['from=2026-02-30', 'to=x', 'from=2026-13-01']) expect((await list(bad)).code).toBe('INVALID_DATE');
  });

  it('chiffre d’affaires : chaque avoir déduit une seule fois, partout', async () => {
    const [kept, partial, full] = [await sell('rev', 1), await sell('rev', 3), await sell('rev', 2)];
    await credit('rev', partial.id, { mode: 'quantity', lines: [{ id: partial.line('p1'), quantity: 1 }] });
    await credit('rev', partial.id, { mode: 'discount', lines: [{ id: partial.line('p1'), amount: '50' }] });
    await credit('rev', full.id, {});
    // 100 + (300 - 100 - 50) + 0 = 250
    const { data } = await get('/sales/documents?all=true', admin('rev'));
    expect(data).toHaveLength(3); // a credit note is not one more sale
    const sum = (l: any[]) => l.reduce((t, d) => t + Number(d.total_amount), 0);
    expect(sum(data)).toBe(250);
    expect(data.find((d: any) => d.id === partial.id)).toMatchObject({
      status: 'PAID', total_amount: '150.00', original_amount: '300.00', credited_amount: '150.00', credit_notes: [{ gross: '100.00' }, { gross: '50.00' }],
    });
    expect(data.find((d: any) => d.id === kept.id)).toMatchObject({ total_amount: '100.00', credited_amount: '0', credit_notes: [] });
    expect(sum((await request(app).get('/api/sales').set('Authorization', admin('rev'))).body)).toBe(250);
    expect(Number((await get('/analytics/products', admin('rev'))).data[0].total_revenue)).toBe(250);
    const perf = (await get(`/sales/resellers/${ids.rev_STAFF}/performance`, admin('rev'))).analytics;
    expect(perf.financials).toEqual([{ type: 'SALE', status: 'PAID', currency: expect.any(String), total_revenue: 250, total_invoices: 2 }]);
    expect(perf.topProducts).toEqual([{ product_name: 'p1', units_sold: 3 }]);
  });

  it('prix hors TVA : analyse par produit sur la même base que le prix', async () => {
    await settings('net', { ...LEGAL, prices_include_vat: false });
    const sale = await sell('net', 3);
    expect((await row(sale.id)).total_amount).toBe('348.00');
    expect((await credit('net', sale.id, { mode: 'quantity', lines: [{ id: sale.line('p1'), quantity: 1 }] })).body.data.gross).toBe('116.00');
    expect(Number((await get('/analytics/products', admin('net'))).data[0].total_revenue)).toBe(200);
    expect((await credit('net', sale.id, {})).body.data.gross).toBe('232.00');
  });

  it('facture annulée avant les avoirs : régularisable en une fois, sans stock ni double déduction', async () => {
    const sale = await sell('old', 2, 1);
    await force("UPDATE documents SET status = 'CANCELLED' WHERE id = $1", [sale.id]); // what the previous version did
    const s0 = await stock('old', 'p1');
    expect((await get(`/sales/documents/${sale.id}/invoice`, admin('old'))).data.credit).toMatchObject({ can_credit: true, can_restock: false, full_only: true });
    expect((await credit('old', sale.id, { restock: true })).body.code).toBe('RESTOCK_NOT_ALLOWED');
    expect((await credit('old', sale.id, { mode: 'quantity', lines: [{ id: sale.line('p1'), quantity: 1 }] })).body.code).toBe('FULL_ONLY');
    expect((await credit('old', sale.id, {})).status).toBe(201);
    expect(await stock('old', 'p1')).toBe(s0);
    const [doc] = (await get('/sales/documents', admin('old'))).data;
    expect(doc).toMatchObject({ status: 'CANCELLED', total_amount: '203.35' }); // excluded by its status, not negative nor deducted twice
    expect((await get('/analytics/products', admin('old'))).data).toEqual([]);
  });

  it('entreprise non assujettie : pas de TVA, même mention que la facture', async () => {
    await settings('ex', { ...LEGAL, vat_liable: false, vat_exemption_mention: 'Mention A' });
    const sale = await sell('ex', 3);
    await settings('ex', { ...LEGAL, vat_liable: true, vat_exemption_mention: 'Mention B' }); // became liable since
    const { id } = (await credit('ex', sale.id, { mode: 'quantity', lines: [{ id: sale.line('p1'), quantity: 1 }] })).body.data;
    expect((await get(`/sales/credit-notes/${id}`, admin('ex'))).data).toMatchObject({
      vat_liable: false, vat_mention: 'Mention A', totals: { net: '100.00', vat: '0.00', gross: '100.00', breakdown: [] }, lines: [{ vat_rate: null }],
    });
  });

  it('une facture qui a un avoir ne peut pas être supprimée, même quand l’entreprise ferme', async () => {
    const doc = (await one('SELECT document_id FROM credit_notes WHERE company_id = $1 LIMIT 1', [ids.reg])).document_id;
    await expect(sql.query('DELETE FROM documents WHERE id = $1', [doc])).rejects.toThrow(/not allowed/);
    const r = await request(app).delete('/api/stripe/cancel-account').set('Authorization', admin('reg'));
    expect(r.status).toBe(200);
    expect(await count('reg')).toBe(4);
    expect((await one('SELECT count(*)::int n FROM documents WHERE company_id = $1', [ids.reg])).n).toBe(4);
  });
});
