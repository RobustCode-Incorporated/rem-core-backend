/**
 * Closings, log, frozen records and archives on a real PostgreSQL (same rules as invoice.integration.test.ts):
 *   INVOICE_TEST_DATABASE_URL='postgres://user:pass@127.0.0.1:5432/postgres?sslmode=disable' npx jest fiscal
 * The schema of the test comes before pg_catalog, so clock_timestamp() is a clock the test can set.
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { Server } from 'http';
import os from 'os';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Client } from 'pg';

const url = process.env.INVOICE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('Local PostgreSQL only.');

const CD = {
  legal_country: 'CD', legal_name: 'Congo SARL', legal_address: '1 av. du Test', legal_city: 'Kinshasa',
  legal_nif: 'A0000000X', legal_rccm: 'CD/KNG/RCCM/00-B-00000', vat_liable: true, vat_rate: '16', prices_include_vat: true,
};
const BE = {
  legal_country: 'BE', legal_name: 'Belge SRL', legal_address: 'Rue du Test 1', legal_postal_code: '1000', legal_city: 'Bruxelles',
  legal_bce: '0123.456.749', legal_vat_number: 'BE0123456749', vat_liable: true, vat_rate: '21', prices_include_vat: true,
};
const CRON = 'cron-secret-0123456789abcdef';
// What the version in production does today (company-deletion.controller.ts before this change).
const OLD_DELETION = [
  'DELETE FROM reseller_stocks WHERE reseller_id IN (SELECT id FROM users WHERE company_id = $1)',
  'DELETE FROM credit_notes WHERE company_id = $1',
  'DELETE FROM document_items WHERE document_id IN (SELECT id FROM documents WHERE company_id = $1)',
  'DELETE FROM documents WHERE company_id = $1', 'DELETE FROM resellers WHERE company_id = $1', 'DELETE FROM products WHERE company_id = $1',
  'DELETE FROM users WHERE company_id = $1', 'DELETE FROM companies WHERE id = $1',
];

/** The column has two decimals in production, not in the local fixture. */
const price = (n: number) => expect.stringMatching(new RegExp(`^${n}(\\.00)?$`));

suite('Clôtures, journal et archives sur un vrai PostgreSQL', () => {
  const schema = `fiscal_test_${process.pid}`;
  let sql: Client, server: Server, db: any, closings: typeof import('../src/services/closing.service'), keys = 0;
  const ids: Record<string, string> = {};
  const rows = async (text: string, params: any[] = []) => (await sql.query(text, params)).rows;
  const one = async (text: string, params: any[] = []) => (await rows(text, params))[0];
  const read = (f: string) => readFileSync(path.join(__dirname, f), 'utf8').replace(/public\./g, '');
  const token = (k: string, role: string) => `Bearer ${jwt.sign({ id: ids[`${k}_${role}`], companyId: ids[k], role }, process.env.JWT_SECRET as string)}`;
  const call = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', p: string, k: string, body?: any, role = 'ADMIN') =>
    request(server)[method](`/api${p}`).set('Authorization', token(k, role)).send(body);
  /** The clock of the database runs on from this instant. */
  const at = (instant: string) => // in seconds: an interval in days would follow the summer time of the session
    sql.query('UPDATE test_clock SET shift = make_interval(secs => EXTRACT(epoch FROM $1::timestamptz - pg_catalog.clock_timestamp())::float8)', [instant]);
  /** Somebody who owns the database and switches the triggers off. */
  const force = async (text: string, params: any[] = []) => {
    await sql.query('SET session_replication_role = replica');
    try { return await sql.query(text, params); } finally { await sql.query('SET session_replication_role = origin'); }
  };
  const verify = async (k: string) => (await rows('SELECT area, problem FROM rem_verify_fiscal_records($1)', [ids[k]])).map((r) => `${r.area} ${r.problem}`);
  const log = (k: string, event?: string) => rows('SELECT * FROM fiscal_audit_log WHERE company_id = $1 AND ($2::text IS NULL OR event = $2) ORDER BY sequence', [ids[k], event ?? null]);
  const closed = (k: string, kind = 'DAY') => rows(
    `SELECT to_char(period_start, 'YYYY-MM-DD') AS start, to_char(period_end, 'YYYY-MM-DD') AS "end", invoice_count, invoice_to, credit_note_count, credit_note_to, totals, final, time_zone, closed_by
       FROM fiscal_closings WHERE company_id = $1 AND kind = $2 ORDER BY sequence`, [ids[k], kind]);
  const close = async (k: string) => (await call('post', '/fiscal/closings', k)).body.data;

  async function company(k: string, legal: any = CD) {
    ids[k] = (await one("INSERT INTO companies (name, country, currency, is_premium) VALUES ($1, 'RDC', 'USD', true) RETURNING id", [k])).id;
    for (const role of ['ADMIN', 'STAFF']) {
      ids[`${k}_${role}`] = (await one('INSERT INTO users (company_id, first_name, last_name, email, role) VALUES ($1, $2, $3, $4, $2) RETURNING id', [ids[k], role, k, `${k}.${role}@example.org`])).id;
    }
    await sql.query("INSERT INTO resellers (id, company_id, name, email, password_hash) VALUES ($1, $2, 'Dépôt', $3, 'x')", [ids[`${k}_STAFF`], ids[k], `${k}@example.org`]);
    for (const [n, price, currency] of [['usd', '116', 'USD'], ['cdf', '1000', 'CDF']]) {
      ids[`${k}_${n}`] = (await one('INSERT INTO products (company_id, name, purchase_price, selling_price, stock_quantity, currency) VALUES ($1, $2, 1, $3, 100000, $4) RETURNING id', [ids[k], n, price, currency])).id;
      await sql.query('INSERT INTO reseller_stocks (reseller_id, product_id, quantity) VALUES ($1, $2, 100000)', [ids[`${k}_STAFF`], ids[`${k}_${n}`]]);
    }
    if (legal) expect((await call('put', '/company/legal', k, legal)).status).toBe(200);
  }
  const sell = async (k: string, quantity = 1, product = 'usd') => {
    const r = await call('post', '/sales/retail-checkout', k, { client: { name: 'Client' }, items: [{ product_id: ids[`${k}_${product}`], quantity }] }, 'STAFF');
    expect([r.status, r.body.message]).toEqual([201, 'Vente encaissée avec succès']);
    return { id: r.body.documentId as string, number: r.body.invoiceNumber as string };
  };
  /** Issued, not paid yet. */
  const bill = async (k: string, quantity = 1) => {
    const id = (await call('post', '/sales/documents', k, { type: 'SALE', status: 'SENT', items: [{ product_id: ids[`${k}_usd`], quantity }] })).body.documentId as string;
    expect((await call('post', `/sales/documents/${id}/invoice`, k)).status).toBe(200);
    return id;
  };
  const credit = async (k: string, doc: string, body: any = {}) => {
    const r = await request(server).post(`/api/sales/documents/${doc}/credit-notes`).set('Authorization', token(k, 'ADMIN')).set('X-Idempotency-Key', `k${++keys}`)
      .send({ mode: 'full', restock: false, reason: 'Retour', ...body });
    expect(r.status).toBe(201);
    return r.body.data;
  };

  beforeAll(async () => {
    sql = new Client({ connectionString: url });
    await sql.connect();
    await sql.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}, pg_catalog;
      CREATE TABLE test_clock (shift interval NOT NULL); INSERT INTO test_clock VALUES ('0');
      CREATE FUNCTION clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT pg_catalog.clock_timestamp() + shift FROM ${schema}.test_clock';
      CREATE FUNCTION transaction_timestamp() RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT pg_catalog.transaction_timestamp() + shift FROM ${schema}.test_clock'`);
    await sql.query(read('fixtures/base-schema.sql'));
    for (const m of ['004_legal_invoices', '005_credit_notes', '006_fiscal_records', '007_idempotency', '008_sale_seller', '009_stock_movements']) await sql.query(read(`../migrations/${m}.sql`));

    const pg = require('pg');
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (text: any, ...rest: any[]) {
      return query.call(this, typeof text === 'string' ? text.replace(/public\./g, '') : text, ...rest);
    };
    process.env.DATABASE_URL = `${url}${url!.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema},pg_catalog`)}`;
    process.env.PG_POOL_MAX = '10';
    process.env.CRON_SECRET = CRON;
    const app = require('../src/app').default;
    db = require('../src/config/db').db;
    closings = require('../src/services/closing.service');
    // One server on the address the requests use: another process cannot answer in its place.
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  }, 30_000);

  afterAll(async () => {
    server?.close();
    await db?.end();
    await sql?.query(`DROP SCHEMA ${schema} CASCADE`);
    await sql?.end();
  });

  describe('migration', () => {
    it('avec 006 seule, la suppression de la version en production marche encore ; avec 006b elle est refusée sans rien perdre', async () => {
      const remove = async (k: string) => {
        await sql.query('BEGIN');
        try { for (const s of OLD_DELETION) await sql.query(s, [ids[k]]); await sql.query('COMMIT'); } catch (e) { await sql.query('ROLLBACK'); throw e; }
      };
      for (const k of ['oldcode', 'oldcode2']) { await company(k); await credit(k, (await sell(k)).id); }
      await remove('oldcode');
      expect(await one('SELECT count(*)::int AS n FROM documents WHERE company_id = $1', [ids.oldcode])).toEqual({ n: 0 });
      expect((await log('oldcode')).length).toBeGreaterThan(0); // even then, the log stays
      const lock = read('../migrations/006b_fiscal_records_lock.sql');
      await sql.query(lock);
      await sql.query(lock); // re-runnable
      await expect(remove('oldcode2')).rejects.toThrow(/not allowed/);
      expect(await one('SELECT count(*)::int AS n FROM documents WHERE company_id = $1', [ids.oldcode2])).toEqual({ n: 1 });
      expect(await verify('oldcode2')).toEqual([]);
    });

    it('reprend les pièces déjà émises une seule fois et ne touche aucune vente sans numéro', async () => {
      await company('past', null);
      const without = await sell('past');
      expect(without.number).toBeNull();
      await call('put', '/company/legal', 'past', CD);
      const sale = await sell('past', 2);
      await credit('past', sale.id);
      // Back to the day before the migration: no log yet.
      await force('DELETE FROM fiscal_audit_log WHERE company_id = $1', [ids.past]);
      await force('DELETE FROM fiscal_audit_heads WHERE company_id = $1', [ids.past]);
      expect(await verify('past')).toEqual(['INVOICE UNLOGGED', 'CREDIT_NOTE UNLOGGED']);
      const all = () => rows('SELECT d.*, d.xmin::text AS version, (SELECT json_agg(i ORDER BY i.id) FROM document_items i WHERE i.document_id = d.id) AS items FROM documents d ORDER BY id');
      const before = await all();
      const migration = read('../migrations/006_fiscal_records.sql');
      await sql.query(migration);
      await sql.query(migration);
      expect(await all()).toEqual(before); // not even rewritten with the same values
      expect((await log('past')).map((l) => [l.event, l.entity_label, l.actor_id])).toEqual([['INVOICE_BASELINE', 'F-000001', null], ['CREDIT_NOTE_BASELINE', 'A-000001', null]]);
      expect(await verify('past')).toEqual([]);
    });
  });

  describe('journal', () => {
    it('qui, quand, quoi, avant et après, dans la transaction de l’action', async () => {
      await company('log', null);
      await call('put', '/company/legal', 'log', CD);
      await call('put', '/company/legal', 'log', { ...CD, vat_rate: '5', legal_address: '2 av. Neuve' });
      await call('put', '/company/legal', 'log', { ...CD, vat_rate: '5', legal_address: '2 av. Neuve' }); // no change, no entry
      const product = (await call('post', '/products', 'log', { name: 'Riz', purchasePrice: 1, sellingPrice: 25, stockQuantity: 5, currency: 'USD', vatRate: 1 })).body.id;
      await call('patch', `/company/products/${product}/vat-rate`, 'log', { vatRate: 0 });
      await sql.query("UPDATE products SET selling_price = 30 WHERE id = $1", [product]); // by hand: nobody signed in
      await sql.query('UPDATE products SET stock_quantity = 4 WHERE id = $1', [product]); // a stock movement is not a price
      const sale = await sell('log');
      const due = await bill('log', 3);
      await credit('log', due, { mode: 'quantity', lines: [{ id: (await one('SELECT id FROM document_items WHERE document_id = $1', [due])).id, quantity: 1 }] });
      expect((await call('put', `/sales/documents/${due}`, 'log', { status: 'PAID' })).status).toBe(200);
      await call('put', `/sales/documents/${sale.id}`, 'log', { status: 'CANCELLED', reason: 'Erreur de caisse' });

      const entries = (await log('log')).slice(2); // the two products of the test company
      const admin = { actor_id: ids.log_ADMIN, actor_name: 'ADMIN log', actor_role: 'ADMIN' };
      expect(entries.map((l) => [l.event, l.entity_label])).toEqual([
        ['SETTINGS_CHANGED', 'log'], ['SETTINGS_CHANGED', 'log'], ['PRODUCT_CREATED', 'Riz'], ['PRODUCT_CHANGED', 'Riz'], ['PRODUCT_CHANGED', 'Riz'],
        ['INVOICE_ISSUED', 'F-000001'], ['INVOICE_ISSUED', 'F-000002'], ['CREDIT_NOTE_ISSUED', 'A-000001'], ['INVOICE_PAID', 'F-000002'], ['CREDIT_NOTE_ISSUED', 'A-000002'],
      ]);
      expect(entries[0]).toMatchObject({ ...admin, before: { legal_nif: null, vat_liable: null }, after: { legal_nif: 'A0000000X', vat_liable: true } });
      expect(entries[1]).toMatchObject({ ...admin, before: { vat_rate: 16, legal_address: '1 av. du Test' }, after: { vat_rate: 5, legal_address: '2 av. Neuve' } });
      expect(Object.keys(entries[1].after).sort()).toEqual(['legal_address', 'vat_rate']);
      expect(entries[3]).toMatchObject({ ...admin, before: { vat_rate: '1.00' }, after: { vat_rate: '0.00', selling_price: price(25) } });
      expect(entries[4]).toMatchObject({ actor_id: null, actor_name: null, before: { selling_price: price(25) }, after: { selling_price: price(30) } });
      expect(entries[5]).toMatchObject({ actor_id: ids.log_STAFF, actor_role: 'STAFF', after: { status: 'PAID', currency: 'USD', gross: '116.00', digest: expect.stringMatching(/^[0-9a-f]{64}$/) } });
      expect(entries[8]).toMatchObject({ ...admin, before: { status: 'SENT' }, after: { status: 'PAID', amount: '232.00' } }); // what was left to pay
      expect(entries[9].after).toMatchObject({ reason: 'Erreur de caisse', invoice_number: 'F-000001' });
      expect(await verify('log')).toEqual([]);

      const list = (await call('get', '/fiscal/audit?event=INVOICE_PAID', 'log')).body;
      expect(list.data).toMatchObject([{ event: 'INVOICE_PAID', actor_name: 'ADMIN log' }]);
      expect((await call('get', '/fiscal/audit?all=true', 'log')).body.data.map((l: any) => l.sequence)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    });

    it('vente sans facture : annulation, réouverture et montant modifié laissent une trace', async () => {
      await company('raw', null);
      const { id } = await sell('raw');
      const start = (await log('raw')).length;
      await call('put', `/sales/documents/${id}`, 'raw', { status: 'CANCELLED' });
      await call('put', `/sales/documents/${id}`, 'raw', { status: 'PAID' });
      const sync = await request(server).post('/api/sales/sync').set('Authorization', token('raw', 'ADMIN')).send({ id, type: 'SALE', number: 'M', status: 'PAID', totalAmount: 5, items: [] });
      expect(sync.status).toBe(201);
      const quote = (await call('post', '/sales/documents', 'raw', { type: 'QUOTE', status: 'SENT', items: [{ product_id: ids.raw_usd, quantity: 1 }] })).body.documentId;
      await call('put', `/sales/documents/${quote}`, 'raw', { status: 'CANCELLED' });
      expect((await log('raw')).slice(start)).toMatchObject([
        { event: 'SALE_CANCELLED', before: { status: 'PAID' } }, { event: 'SALE_REOPENED' }, { event: 'SALE_CHANGED', before: { total: '116.00' }, after: { total: price(5) } },
      ]);
    });

    it('action annulée : aucune ligne ; 30 actions simultanées : une chaîne sans trou', async () => {
      await company('race');
      const before = (await log('race')).length;
      await sql.query(`CREATE FUNCTION boom_f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$;
        CREATE TRIGGER zz_boom AFTER UPDATE ON documents FOR EACH ROW WHEN (NEW.invoice_number IS NOT NULL) EXECUTE FUNCTION boom_f()`);
      const failed = await call('post', '/sales/retail-checkout', 'race', { client: { name: 'C' }, items: [{ product_id: ids.race_usd, quantity: 1 }] }, 'STAFF');
      await sql.query('DROP TRIGGER zz_boom ON documents');
      expect(failed.status).toBe(500);
      expect((await log('race')).length).toBe(before);

      const due = await Promise.all(Array.from({ length: 5 }, () => bill('race')));
      await Promise.all([
        ...Array.from({ length: 15 }, () => sell('race')),
        ...due.map((id) => call('put', `/sales/documents/${id}`, 'race', { status: 'PAID' })),
        ...Array.from({ length: 5 }, (_, i) => call('patch', `/company/products/${ids.race_cdf}/vat-rate`, 'race', { vatRate: i + 1 })),
        credit('race', (await sell('race')).id),
      ]);
      const entries = await log('race');
      expect(entries.map((l) => Number(l.sequence))).toEqual(entries.map((_, i) => i + 1));
      expect(entries.length).toBe(before + 5 + 16 + 5 + 5 + 1);
      expect(await verify('race')).toEqual([]);
    });
  });

  describe('pièces figées', () => {
    it('refuse toute modification ou suppression, sauf ce qui est légitime', async () => {
      await company('ice');
      const sale = await sell('ice');
      const note = await credit('ice', sale.id);
      const due = await bill('ice');
      await at('2027-01-02T12:00:00Z');
      await close('ice');
      await at(new Date().toISOString());
      const refused = async (text: string, params: any[] = []) => expect([text, await sql.query(text, params).then(() => 'accepted', (e) => e.code)]).toEqual([text, 'RF001']);
      const [d, n, u] = [[sale.id], [note.id], [due]];
      for (const set of ['total_amount = 1', "invoice_number = 'F-000009'", 'invoice_number = NULL', "invoice_date = '2020-01-01'", 'net_amount = 0', "issuer_snapshot = '{}'",
        "customer_snapshot = '{}'", "status = 'CANCELLED'", "status = 'DRAFT'", "number = 'X'", "currency = 'EUR'", 'created_at = now()', `client_id = '${ids.ice}'`]) {
        await refused(`UPDATE documents SET ${set} WHERE id = $1`, d);
      }
      await refused("UPDATE documents SET status = 'CANCELLED' WHERE id = $1", u);
      for (const set of ['quantity = 9', 'gross_amount = 1', "product_name = 'x'", 'product_id = NULL']) await refused(`UPDATE document_items SET ${set} WHERE document_id = $1`, d);
      await refused('INSERT INTO document_items (document_id, quantity, unit_price, total_price) VALUES ($1, 1, 1, 1)', d);
      await refused('DELETE FROM document_items WHERE document_id = $1', d);
      await refused('DELETE FROM documents WHERE id = $1', u);
      for (const set of ["reason = 'x'", 'gross_amount = 0', 'net_amount = 0, gross_amount = vat_amount', 'request_hash = NULL']) await refused(`UPDATE credit_notes SET ${set} WHERE id = $1`, n);
      await refused('UPDATE credit_note_items SET quantity = 5 WHERE credit_note_id = $1', n);
      await refused('INSERT INTO credit_note_items (credit_note_id, document_item_id, position, quantity, net_amount, vat_amount, gross_amount) SELECT $1, id, 9, 1, 0, 0, 0 FROM document_items LIMIT 1', n);
      await refused('DELETE FROM credit_note_items WHERE credit_note_id = $1', n);
      await refused('DELETE FROM credit_notes WHERE id = $1', n);
      for (const table of ['fiscal_audit_log', 'fiscal_closings']) {
        await refused(`UPDATE ${table} SET sequence = sequence WHERE company_id = $1`, [ids.ice]);
        await refused(`DELETE FROM ${table} WHERE company_id = $1`, [ids.ice]);
        await refused(`TRUNCATE ${table}`);
      }
      await refused('DELETE FROM fiscal_audit_heads WHERE company_id = $1', [ids.ice]);
      await refused('TRUNCATE documents CASCADE');
      for (const c of ['company_invoice_counters', 'company_credit_note_counters']) {
        await refused(`UPDATE ${c} SET last_number = last_number - 1 WHERE company_id = $1`, [ids.ice]);
        await refused(`UPDATE ${c} SET last_number = last_number + 2 WHERE company_id = $1`, [ids.ice]);
        await refused(`DELETE FROM ${c} WHERE company_id = $1`, [ids.ice]);
      }
      expect(await verify('ice')).toEqual([]);

      // Legitimate: the payment, the reserved DGI columns once, the customer record that goes away.
      expect((await call('put', `/sales/documents/${due}`, 'ice', { status: 'PAID' })).status).toBe(200);
      await sql.query(`UPDATE documents SET fiscal_device_data = '{"x":1}', invoice_type_code = 'T' WHERE id = $1`, d);
      await refused(`UPDATE documents SET fiscal_device_data = '{"x":2}' WHERE id = $1`, d);
      await refused('UPDATE documents SET invoice_type_code = NULL WHERE id = $1', d);
      await sql.query("UPDATE document_items SET tax_group = 'g' WHERE document_id = $1", d);
      await refused("UPDATE document_items SET tax_group = 'h' WHERE document_id = $1", d);
      await sql.query("UPDATE credit_notes SET invoice_type_code = 'T' WHERE id = $1", n);
      await refused("UPDATE credit_notes SET invoice_type_code = 'U' WHERE id = $1", n);
      await sql.query("UPDATE credit_note_items SET tax_group = 'g' WHERE credit_note_id = $1", n);
      await sql.query('UPDATE documents SET client_id = NULL WHERE id = $1', d);
      expect(await verify('ice')).toEqual([]);
    });

    it('détecte ce qui est modifié, retiré ou ajouté quand les protections sont coupées', async () => {
      await company('spy');
      const sale = await sell('spy');
      const note = await credit('spy', (await sell('spy')).id);
      await at('2027-01-03T12:00:00Z');
      await close('spy');
      await at(new Date().toISOString());
      const id = ids.spy;
      /** Tampers, looks, then puts everything back. */
      const tamper = async (...statements: [string, any[]][]) => {
        await sql.query('BEGIN');
        await sql.query('SET LOCAL session_replication_role = replica');
        for (const [text, params] of statements) expect((await sql.query(text, params)).rowCount).toBeGreaterThan(0);
        const found = await verify('spy');
        await sql.query('ROLLBACK');
        return [...new Set(found)];
      };
      expect(await verify('spy')).toEqual([]);
      expect(await tamper(['UPDATE documents SET total_amount = 1 WHERE id = $1', [sale.id]])).toEqual(['INVOICE ALTERED']);
      expect(await tamper(["UPDATE documents SET customer_snapshot = customer_snapshot || '{\"name\":\"Autre\"}' WHERE id = $1", [sale.id]])).toEqual(['INVOICE ALTERED']);
      expect(await tamper(['UPDATE document_items SET quantity = 2 WHERE document_id = $1', [sale.id]])).toEqual(['INVOICE ALTERED']);
      expect(await tamper(['DELETE FROM documents WHERE id = $1', [sale.id]])).toEqual(['INVOICE MISSING', 'INVOICE NUMBER_GAP']);
      expect(await tamper(["UPDATE credit_notes SET reason = 'x' WHERE id = $1", [note.id]])).toEqual(['CREDIT_NOTE ALTERED']);
      expect(await tamper(['DELETE FROM credit_notes WHERE id = $1', [note.id]])).toEqual(['CREDIT_NOTE MISSING', 'CREDIT_NOTE NUMBER_GAP']);
      expect(await tamper(["UPDATE fiscal_audit_log SET actor_name = 'Autre' WHERE company_id = $1 AND sequence = 3", [id]])).toEqual(['LOG ALTERED']);
      expect(await tamper(['DELETE FROM fiscal_audit_log WHERE company_id = $1 AND sequence = 2', [id]])).toEqual(['LOG MISSING_BEFORE']);
      expect(await tamper(['DELETE FROM fiscal_audit_log WHERE company_id = $1 AND sequence = (SELECT max(sequence) FROM fiscal_audit_log WHERE company_id = $1)', [id]])).toEqual(expect.arrayContaining(['LOG MISSING_AT_END']));
      // An entry rewritten with a correct hash of its own still breaks the next link.
      expect(await tamper(["UPDATE fiscal_audit_log SET actor_name = 'Autre' WHERE company_id = $1 AND sequence = 3", [id]],
        ['UPDATE fiscal_audit_log l SET hash = rem_sha256(rem_audit_content(l)) WHERE company_id = $1 AND sequence = 3', [id]])).toEqual(['LOG BROKEN_CHAIN']);
      expect(await tamper(["UPDATE fiscal_closings SET totals = '[]' WHERE company_id = $1 AND sequence = 1", [id]])).toEqual(['CLOSING ALTERED']);
      expect(await tamper(['DELETE FROM fiscal_closings WHERE company_id = $1 AND sequence = (SELECT max(sequence) FROM fiscal_closings WHERE company_id = $1)', [id]])).toEqual(['CLOSING MISSING']);
      expect(await verify('spy')).toEqual([]);
      expect((await call('get', '/fiscal/verify', 'spy')).body.data).toMatchObject({ ok: true, problems: [], checked: { invoices: 2, credit_notes: 1 } });
    });
  });

  describe('clôtures', () => {
    it('jours, mois et année, jours sans vente, paiement tardif, avoirs et deux monnaies', async () => {
      await company('year');
      await at('2027-12-30T10:00:00Z');
      await sell('year', 1); // 116.00 USD
      await sell('year', 2, 'cdf'); // 2000 CDF
      const late = await bill('year', 3); // 348.00, not paid
      expect(await close('year')).toEqual({ closed: 0, complete: true }); // the day is not over
      const live = (await call('get', '/fiscal/closings/current', 'year')).body.data;
      expect(live).toMatchObject({ start: '2027-12-30', end: '2027-12-30', time_zone: 'Africa/Kinshasa', pending: false });
      expect(live.totals.map((t: any) => [t.currency, t.invoices.gross])).toEqual([['CDF', '2000.00'], ['USD', '464.00']]);

      await at('2028-01-02T10:00:00Z'); // nothing on 31/12 nor 01/01
      const line = (await one('SELECT id FROM document_items WHERE document_id = $1', [late])).id;
      await credit('year', late, { mode: 'quantity', lines: [{ id: line, quantity: 1 }] });
      expect((await call('put', `/sales/documents/${late}`, 'year', { status: 'PAID' })).status).toBe(200);
      await at('2028-01-03T10:00:00Z');
      expect(await close('year')).toEqual({ closed: 6, complete: true });
      expect((await rows('SELECT kind, to_char(period_start, \'YYYY-MM-DD\') AS s FROM fiscal_closings WHERE company_id = $1 ORDER BY sequence', [ids.year])).map((r) => `${r.kind} ${r.s}`))
        .toEqual(['DAY 2027-12-30', 'DAY 2027-12-31', 'MONTH 2027-12-01', 'YEAR 2027-01-01', 'DAY 2028-01-01', 'DAY 2028-01-02']);

      const [d30, d31, , d2] = await closed('year');
      expect(d30).toMatchObject({ invoice_count: 3, invoice_to: 3, credit_note_count: 0, final: false, closed_by: ids.year_ADMIN });
      expect(d30.totals).toEqual([
        {
          currency: 'CDF', invoices: { count: 1, first: 'F-000002', last: 'F-000002', net: '1724.14', vat: '275.86', gross: '2000.00' },
          credit_notes: { count: 0, first: null, last: null, net: '0.00', vat: '0.00', gross: '0.00' }, result: { net: '1724.14', vat: '275.86', gross: '2000.00' },
          rates: [{ rate: '16.00', net: '1724.14', vat: '275.86', gross: '2000.00', credited_net: '0.00', credited_vat: '0.00', credited_gross: '0.00' }],
          payments: { count: 1, amount: '2000.00' },
          cumulative: { invoiced_net: '1724.14', invoiced_vat: '275.86', invoiced_gross: '2000.00', credited_net: '0.00', credited_vat: '0.00', credited_gross: '0.00' },
        },
        {
          currency: 'USD', invoices: { count: 2, first: 'F-000001', last: 'F-000003', net: '400.00', vat: '64.00', gross: '464.00' },
          credit_notes: { count: 0, first: null, last: null, net: '0.00', vat: '0.00', gross: '0.00' }, result: { net: '400.00', vat: '64.00', gross: '464.00' },
          rates: [{ rate: '16.00', net: '400.00', vat: '64.00', gross: '464.00', credited_net: '0.00', credited_vat: '0.00', credited_gross: '0.00' }],
          payments: { count: 1, amount: '116.00' }, // the third invoice is not paid
          cumulative: { invoiced_net: '400.00', invoiced_vat: '64.00', invoiced_gross: '464.00', credited_net: '0.00', credited_vat: '0.00', credited_gross: '0.00' },
        },
      ]);
      expect(d31).toMatchObject({ invoice_count: 0, invoice_to: 3 }); // a day without a sale keeps the running totals
      expect(d31.totals[1]).toMatchObject({ invoices: { count: 0, gross: '0.00' }, rates: [], cumulative: { invoiced_gross: '464.00' } });
      expect(d2).toMatchObject({ invoice_count: 0, credit_note_count: 1, credit_note_to: 1 });
      // The invoice stays in its day; the credit note and the payment are in the day they happened.
      expect(d2.totals[1]).toMatchObject({
        currency: 'USD', credit_notes: { count: 1, first: 'A-000001', gross: '116.00' }, result: { net: '-100.00', vat: '-16.00', gross: '-116.00' },
        rates: [{ rate: '16.00', gross: '0.00', credited_gross: '116.00' }], payments: { count: 1, amount: '232.00' }, cumulative: { invoiced_gross: '464.00', credited_gross: '116.00' },
      });
      const [month] = await closed('year', 'MONTH');
      const [year] = await closed('year', 'YEAR');
      expect(month).toMatchObject({ start: '2027-12-01', end: '2027-12-31', invoice_count: 3 });
      expect(month.totals).toEqual(d30.totals);
      expect(year.totals).toEqual(d30.totals);
      expect(await close('year')).toEqual({ closed: 0, complete: true });
      expect(await verify('year')).toEqual([]);

      // A leap year: 29 February is a day, and the end of its month.
      await at('2028-03-01T10:00:00Z');
      expect((await close('year')).complete).toBe(true);
      const months = await closed('year', 'MONTH');
      expect(months.map((m) => m.end)).toEqual(['2027-12-31', '2028-01-31', '2028-02-29']);
      expect((await closed('year')).length).toBe(2 + 31 + 29);
      expect(months[1].totals[1]).toMatchObject({ credit_notes: { count: 1 }, cumulative: { invoiced_gross: '464.00', credited_gross: '116.00' } });
      expect(await verify('year')).toEqual([]);
    });

    it('le jour finit à minuit chez l’entreprise, été comme hiver', async () => {
      await company('kin');
      await company('bxl', BE);
      const sold = async (instant: string) => { await at(instant); for (const k of ['kin', 'bxl']) await sell(k); };
      await sold('2027-07-14T21:30:00Z'); // Kinshasa 22:30, Brussels 23:30
      await sold('2027-07-14T22:30:00Z'); // Kinshasa 23:30, Brussels 00:30 the next day
      expect((await close('kin')).closed).toBe(0);
      expect((await close('bxl')).closed).toBe(1);
      await sold('2027-07-14T23:30:00Z'); // both on the 15th
      expect((await close('kin')).closed).toBe(1);
      await at('2027-07-16T12:00:00Z');
      const days = async (k: string) => { await close(k); return (await closed(k)).map((c) => [c.start, c.invoice_count, c.time_zone]); };
      expect(await days('kin')).toEqual([['2027-07-14', 2, 'Africa/Kinshasa'], ['2027-07-15', 1, 'Africa/Kinshasa']]);
      expect(await days('bxl')).toEqual([['2027-07-14', 1, 'Europe/Brussels'], ['2027-07-15', 2, 'Europe/Brussels']]);

      // The company moves west: the date goes back to a day already closed. Nothing is blocked, nothing is lost.
      await at('2027-07-16T22:30:00Z'); // 00:30 on the 17th in Brussels
      await sell('bxl');
      await close('bxl'); // closes the 16th
      await call('put', '/company/legal', 'bxl', CD);
      await sell('bxl'); // 23:30 on the 16th in Kinshasa
      await at('2027-07-18T12:00:00Z');
      await close('bxl');
      expect((await closed('bxl')).slice(2).map((c) => [c.start, c.invoice_count, c.invoice_to])).toEqual([['2027-07-16', 0, 3], ['2027-07-17', 2, 5]]);
      expect(await verify('bxl')).toEqual([]);
    });

    it('clôturer pendant que l’on vend, à minuit : aucune vente refusée, chaque pièce dans une seule clôture', async () => {
      await company('busy');
      await at('2027-08-31T22:59:58.500Z'); // one second and a half before midnight in Kinshasa, end of the month
      let selling = true;
      const numbers: string[] = [];
      const till = async () => { while (selling) { const s = await sell('busy'); numbers.push(s.number); if (numbers.length % 7 === 0) await credit('busy', s.id); } };
      const closer = async () => { while (selling) await closings.closeDue(ids.busy); };
      const work = [till(), till(), till(), till(), closer(), closer()];
      await new Promise((r) => setTimeout(r, 3500));
      selling = false;
      await Promise.all(work);
      expect(new Set(numbers).size).toBe(numbers.length);
      await at('2027-09-02T12:00:00Z');
      await close('busy');
      const [first, second, ...more] = await closed('busy');
      expect(more).toEqual([]);
      expect(Math.min(first.invoice_count, second.invoice_count)).toBeGreaterThan(0);
      expect(first.invoice_count + second.invoice_count).toBe(numbers.length);
      const byDate = await rows('SELECT count(*)::int AS n FROM documents WHERE company_id = $1 GROUP BY invoice_date ORDER BY invoice_date', [ids.busy]);
      expect(byDate.map((r) => r.n)).toEqual([first.invoice_count, second.invoice_count]);
      const notes = await one('SELECT count(*)::int AS n FROM credit_notes WHERE company_id = $1', [ids.busy]);
      expect(first.credit_note_count + second.credit_note_count).toBe(notes.n);
      expect((await closed('busy', 'MONTH'))[0].totals).toEqual(first.totals);
      expect(await verify('busy')).toEqual([]);
    }, 30_000);

    it('tâche planifiée : secret, toutes les entreprises, une en échec n’arrête pas les autres', async () => {
      await company('c1');
      await company('c2');
      await company('never');
      await at('2027-01-10T10:00:00Z');
      await sell('c1');
      await sell('c2');
      await at('2027-01-12T00:30:00Z');
      const run = (secret: string) => request(server).get('/api/fiscal/closings/run').set('Authorization', `Bearer ${secret}`);
      expect((await run(`${CRON}x`)).status).toBe(401);
      expect((await request(server).get('/api/fiscal/closings/run').set('Authorization', token('c1', 'ADMIN'))).status).toBe(401);
      await sql.query(`CREATE FUNCTION boom_c() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.company_id = '${ids.c1}' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER boom BEFORE INSERT ON fiscal_closings FOR EACH ROW EXECUTE FUNCTION boom_c()`);
      const failed = await run(CRON);
      expect([failed.status, failed.body.failed]).toEqual([500, 1]);
      expect((await closed('c2')).map((c) => [c.start, c.closed_by])).toEqual([['2027-01-10', null], ['2027-01-11', null]]);
      expect(await closed('c1')).toEqual([]);
      await sql.query('DROP TRIGGER boom ON fiscal_closings');
      const again = await request(server).post('/api/fiscal/closings/run').set('X-Cron-Secret', CRON); // another scheduler
      expect([again.status, again.body.failed, again.body.complete]).toEqual([200, 0, true]);
      expect((await closed('c1')).length).toBe(2);
      expect(await closed('never')).toEqual([]); // no invoice, nothing to close
      expect((await run(CRON)).body.closings).toBe(0);
      expect(await closings.closeAllDue(0)).toMatchObject({ closings: 0, complete: false }); // no time left: next run
    }, 60_000);

    it('fermer l’entreprise pendant que l’on vend : tout ce qui est vendu est clôturé, rien après', async () => {
      await company('end');
      await at('2027-10-05T10:00:00Z');
      const statuses: number[] = [];
const till = async () => { // sells until it is refused
        while (statuses.length < 3000) {
          statuses.push((await call('post', '/sales/retail-checkout', 'end', { client: { name: 'C' }, items: [{ product_id: ids.end_usd, quantity: 1 }] }, 'STAFF')).status);
          if (statuses.at(-1) !== 201) return;
        }
      };
      const work = [till(), till(), till()];
      await new Promise((r) => setTimeout(r, 60));
      const r = await call('delete', '/auth/companies/danger-delete', 'end');
      await Promise.all(work);
      expect(r.status).toBe(200);
      const sold = statuses.filter((s) => s === 201).length;
      expect(sold).toBeGreaterThan(0);
      expect(statuses.filter((s) => s !== 201).every((s) => [401, 402].includes(s))).toBe(true); // a clear refusal, not an error
      expect(statuses.length).toBe(sold + 3);
      const kept = await one('SELECT count(*)::int AS n, count(invoice_number)::int AS invoiced FROM documents WHERE company_id = $1', [ids.end]);
      expect(kept).toEqual({ n: sold, invoiced: sold });
      for (const kind of ['DAY', 'MONTH', 'YEAR']) expect(await closed('end', kind)).toMatchObject([{ invoice_count: sold, final: true }]);
      expect((await log('end')).at(-1)).toMatchObject({ event: 'COMPANY_CLOSED', actor_name: 'ADMIN end' });
      expect(await verify('end')).toEqual([]);
      await at('2027-10-08T10:00:00Z');
      expect(await closings.closeDue(ids.end)).toEqual({ closed: 0, complete: true });
    }, 30_000);
  });

  it('droits et isolation : administrateur, son entreprise, 402 sans abonnement', async () => {
    await company('mine');
    await company('other');
    await at('2027-11-02T10:00:00Z');
    await sell('mine');
    await at('2027-11-03T10:00:00Z');
    await close('mine');
    const [c] = (await call('get', '/fiscal/closings?kind=DAY', 'mine')).body.data;
    expect((await call('get', `/fiscal/closings/${c.id}`, 'mine')).body.data).toMatchObject({ period_start: '2027-11-02', closed_by_name: 'ADMIN mine' });
    expect((await call('get', `/fiscal/closings/${c.id}`, 'other')).status).toBe(404);
    expect((await call('get', '/fiscal/closings/nope', 'mine')).status).toBe(404);
    expect((await call('get', '/fiscal/closings?all=true', 'other')).body.data).toEqual([]);
    expect((await call('get', '/fiscal/audit?all=true', 'other')).body.data.every((l: any) => l.entity_id !== ids.mine)).toBe(true);
    for (const [m, p] of [['get', '/closings'], ['get', '/closings/current'], ['get', `/closings/${c.id}`], ['post', '/closings'], ['get', '/audit'], ['get', '/verify'], ['post', '/archive']] as const) {
      expect([p, (await call(m, `/fiscal${p}`, 'mine', undefined, 'STAFF')).status]).toEqual([p, 403]);
      expect((await request(server)[m](`/api/fiscal${p}`)).status).toBe(401);
    }
    expect((await call('get', '/fiscal/closings?from=2027-02-30', 'mine')).body.code).toBe('INVALID_DATE');
    expect((await call('get', '/fiscal/closings?from=2027-11-02&to=2027-11-02', 'mine')).body.data).toHaveLength(1);
    await sql.query('UPDATE companies SET is_premium = false WHERE id = $1', [ids.mine]);
    expect((await call('get', '/fiscal/closings', 'mine')).status).toBe(402);
  });

  it('archive : complète, vérifiable sans REM, inscrite au journal', async () => {
    await company('zip');
    await at('2027-05-31T10:00:00Z');
    const sale = await sell('zip', 2);
    await at('2027-06-01T10:00:00Z');
    await sell('zip');
    await credit('zip', sale.id);
    await at('2027-06-02T10:00:00Z');
    await close('zip');
    const ask = (body: any) => call('post', '/fiscal/archive', 'zip', body).buffer(true).parse((res, done) => { const parts: Buffer[] = []; res.on('data', (d: Buffer) => parts.push(d)); res.on('end', () => done(null, Buffer.concat(parts))); });
    const r = await ask({ from: '2027-06-01', to: '2027-06-30' });
    expect(r.status).toBe(200);
    expect(r.headers['content-disposition']).toMatch(/REM-archive_2027-06-01_2027-06-30_\d{8}T\d{6}Z\.zip/);
    const sha = (data: any) => createHash('sha256').update(data).digest('hex');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rem-archive-'));
    try {
      writeFileSync(path.join(dir, 'a.zip'), r.body);
      execFileSync('unzip', ['-q', 'a.zip', '-d', 'x'], { cwd: dir }); // checks the CRC too
      const x = path.join(dir, 'x');
      expect(execFileSync('shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: x }).toString().match(/: OK/g)).toHaveLength(7);
      const file = (f: string) => readFileSync(path.join(x, f), 'utf8');
      const jsonl = (f: string) => file(f).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const [invoices, notes, periods, entries] = ['factures', 'avoirs', 'clotures', 'journal'].map((f) => jsonl(`${f}.jsonl`));
      expect(invoices.map((i) => i.invoice_number)).toEqual(['F-000002']); // the one of May is not in June
      expect(invoices[0]).toMatchObject({ total_amount: '116.00', issuer: { nif: 'A0000000X' }, customer: { name: 'Client' }, lines: [{ description: 'usd', quantity: 1, gross: '116.00' }] });
      expect(notes).toMatchObject([{ number: 'A-000001', invoice_number: 'F-000001', gross_amount: '232.00' }]);
      expect(periods.map((c) => `${c.kind} ${c.period_start}`)).toEqual(['DAY 2027-06-01']);
      // Recomputed without REM: fingerprints, then the links between the entries.
      for (const d of [...invoices, ...notes]) expect(sha(d.content)).toBe(d.digest);
      for (const c of [...periods, ...entries]) expect([sha(c.content), JSON.parse(c.content).at(-1)]).toEqual([c.hash, c.previous_hash]);
      entries.slice(1).forEach((e, i) => expect(e.previous_hash).toBe(entries[i].hash));
      expect(entries.find((e) => e.event === 'INVOICE_ISSUED').after.digest).toBe(invoices[0].digest);
      expect(JSON.parse(file('MANIFEST.json'))).toMatchObject({
        company: { id: ids.zip, legal_nif: 'A0000000X' }, period: { from: '2027-06-01', to: '2027-06-30', time_zone: 'Africa/Kinshasa' },
        counts: { invoices: 1, credit_notes: 1, closings: 1 }, verification: { ok: true, problems: [] },
      });
    } finally { rmSync(dir, { recursive: true }); }
    expect((await log('zip', 'ARCHIVE_EXPORTED'))[0]).toMatchObject({ actor_name: 'ADMIN zip', after: { from: '2027-06-01', to: '2027-06-30', sha256: sha(r.body) } });
    for (const body of [{}, { from: '2027-06-02', to: '2027-06-01' }, { from: 'x', to: '2027-06-01' }]) expect((await call('post', '/fiscal/archive', 'zip', body)).body.code).toBe('INVALID_DATE');

    // After the company closes, the operator can still hand the archive over.
    expect((await call('delete', '/auth/companies/danger-delete', 'zip')).status).toBe(200);
    const { buildArchive, logArchive } = require('../src/services/fiscalRecords.service');
    const late = await buildArchive(ids.zip, '2027-01-01', '2027-12-31');
    await logArchive(ids.zip, late, '2027-01-01', '2027-12-31');
    expect(await verify('zip')).toEqual([]);
  });
});
