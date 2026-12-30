import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { db } from '../config/db';
import { currentActor, withTransaction } from '../config/transaction';
import { companyTimeZone } from './closing.service';
import { zip } from './zip.service';

type Queryable = Pick<PoolClient, 'query'>;
const pool = db as unknown as Queryable;

export async function listAudit(companyId: string, f: { event: string | null; from: string | null; to: string | null; limit: number | null; offset: number }) {
  const where = `FROM fiscal_audit_log WHERE company_id = $1 AND ($2::text IS NULL OR event = $2)
                   AND ($3::date IS NULL OR occurred_at >= ($3::date::timestamp AT TIME ZONE $5))
                   AND ($4::date IS NULL OR occurred_at < (($4::date + 1)::timestamp AT TIME ZONE $5))`;
  const params = [companyId, f.event, f.from, f.to, await companyTimeZone(pool, companyId)];
  const [rows, count] = await Promise.all([
    db.query(
      `SELECT sequence::int, occurred_at, event, actor_name, actor_role, entity_type, entity_id, entity_label, before, after, previous_hash, hash
         ${where} ORDER BY sequence ${f.limit === null ? 'ASC' : 'DESC'} LIMIT $6 OFFSET $7`, [...params, f.limit, f.offset]),
    db.query(`SELECT count(*)::int AS n ${where}`, params),
  ]);
  return { rows: rows.rows, count: count.rows[0].n as number };
}

const MAX_PROBLEMS = 200;

/** Recomputes every hash and fingerprint of the company. No problem: nothing was altered, removed or added. */
export async function verifyRecords(companyId: string, q: Queryable = pool) {
  const problems = (await q.query(`SELECT area, reference, problem FROM rem_verify_fiscal_records($1) LIMIT ${MAX_PROBLEMS}`, [companyId])).rows;
  const checked = (await q.query(
    `SELECT (SELECT count(*)::int FROM fiscal_audit_log WHERE company_id = $1) AS log,
            (SELECT count(*)::int FROM fiscal_closings WHERE company_id = $1) AS closings,
            (SELECT count(*)::int FROM documents WHERE company_id = $1 AND invoice_number IS NOT NULL) AS invoices,
            (SELECT count(*)::int FROM credit_notes WHERE company_id = $1) AS credit_notes, now() AS at`, [companyId])).rows[0];
  return { ok: !problems.length, problems, checked };
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

const README = `ARCHIVE REM

Ce fichier contient les factures, les avoirs, les clôtures et le journal d'une entreprise pour une période.
Il est daté et accompagné de ses empreintes. Conservez-le tel quel, hors de REM.

Vérifier les fichiers :   shasum -a 256 -c SHA256SUMS
Vérifier le journal :     dans journal.jsonl et clotures.jsonl, "hash" est le SHA-256 (UTF-8) du texte "content",
                          dont le dernier élément est le "hash" de la ligne précédente.
Vérifier une facture :    dans factures.jsonl et avoirs.jsonl, "digest" est le SHA-256 du texte "content".
                          Le journal contient la même empreinte, écrite au moment de l'émission.
Vérifier l'archive :      le SHA-256 du fichier .zip est inscrit dans le journal de REM (événement ARCHIVE_EXPORTED).

"INVOICE_BASELINE" et "CREDIT_NOTE_BASELINE" désignent les pièces émises avant la création du journal :
leur empreinte date de cette création, pas de leur émission.
Cette archive n'est pas une attestation de l'administration fiscale.
`;

/** One dated, self-checking archive of everything recorded over a period (both days included). */
export async function buildArchive(companyId: string, from: string, to: string) {
  // One snapshot for all the files: a sale made meanwhile is in none of them.
  // Reads only, and the isolation level must be the first statement: no actor.
  return currentActor.exit(() => withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const company = (await client.query('SELECT id, name, legal_name, legal_country, legal_nif, legal_rccm, closed_at FROM companies WHERE id = $1', [companyId])).rows[0];
    if (!company) return null;
    const timeZone = await companyTimeZone(client, companyId);
    const period = [companyId, from, to];
    const invoices = (await client.query(
      `SELECT d.id, d.invoice_number, to_char(d.invoice_date, 'YYYY-MM-DD') AS invoice_date, d.invoice_issued_at, d.number AS reference, d.type, d.status,
              d.currency, d.net_amount, d.vat_amount, d.total_amount, d.vat_liable, d.prices_include_vat, d.vat_breakdown, d.issuer_snapshot AS issuer,
              d.customer_snapshot AS customer, d.fiscal_device_data, d.invoice_type_code,
              (SELECT json_agg(json_build_object('id', i.id, 'description', i.product_name, 'quantity', i.quantity, 'unit_price', i.unit_price::text,
                        'total', i.total_price::text, 'vat_rate', i.vat_rate::text, 'net', i.net_amount::text, 'vat', i.vat_amount::text, 'gross', i.gross_amount::text)
                      ORDER BY i.product_name, i.id) FROM document_items i WHERE i.document_id = d.id) AS lines,
              rem_invoice_content(d.id) AS content, rem_invoice_digest(d.id) AS digest
         FROM documents d WHERE d.company_id = $1 AND d.invoice_number IS NOT NULL AND d.invoice_date BETWEEN $2::date AND $3::date
        ORDER BY d.invoice_issued_at, d.invoice_number`, period)).rows;
    const creditNotes = (await client.query(
      `SELECT n.id, n.number, to_char(n.credit_date, 'YYYY-MM-DD') AS credit_date, n.issued_at, n.document_id AS invoice_id, n.invoice_number,
              to_char(n.invoice_date, 'YYYY-MM-DD') AS invoice_date, n.reason, n.restocked, n.currency, n.net_amount, n.vat_amount, n.gross_amount,
              n.vat_liable, n.vat_breakdown, n.issuer_snapshot AS issuer, n.customer_snapshot AS customer, n.fiscal_device_data, n.invoice_type_code,
              (SELECT json_agg(json_build_object('id', i.id, 'invoice_line_id', i.document_item_id, 'description', i.product_name, 'quantity', i.quantity,
                        'vat_rate', i.vat_rate::text, 'net', i.net_amount::text, 'vat', i.vat_amount::text, 'gross', i.gross_amount::text)
                      ORDER BY i.position) FROM credit_note_items i WHERE i.credit_note_id = n.id) AS lines,
              rem_credit_note_content(n.id) AS content, rem_credit_note_digest(n.id) AS digest
         FROM credit_notes n WHERE n.company_id = $1 AND n.credit_date BETWEEN $2::date AND $3::date ORDER BY n.sequence`, period)).rows;
    const closings = (await client.query(
      `SELECT c.sequence::int, c.kind, to_char(c.period_start, 'YYYY-MM-DD') AS period_start, to_char(c.period_end, 'YYYY-MM-DD') AS period_end, c.time_zone,
              c.closed_at, c.final, c.invoice_count, c.credit_note_count, c.totals, rem_closing_content(c) AS content, c.previous_hash, c.hash
         FROM fiscal_closings c WHERE c.company_id = $1 AND c.period_end >= $2::date AND c.period_start <= $3::date ORDER BY c.sequence`, period)).rows;
    const log = (await client.query(
      `SELECT l.sequence::int, l.occurred_at, l.event, l.actor_name, l.actor_role, l.entity_type, l.entity_id, l.entity_label, l.before, l.after,
              rem_audit_content(l) AS content, l.previous_hash, l.hash
         FROM fiscal_audit_log l WHERE l.company_id = $1 AND l.occurred_at >= ($2::date::timestamp AT TIME ZONE $4)
          AND l.occurred_at < (($3::date + 1)::timestamp AT TIME ZONE $4) ORDER BY l.sequence`, [...period, timeZone])).rows;
    // The logos printed on these documents: with them, each one can be printed again as it was issued.
    const logoIds = [...new Set([...invoices, ...creditNotes].map((d) => d.issuer?.logo_id).filter(Boolean))];
    const logos = (await client.query('SELECT id, sha256, data_url FROM company_logos WHERE company_id = $1 AND id = ANY($2::uuid[])', [companyId, logoIds])).rows;
    const check = await verifyRecords(companyId, client);

    const lines = (rows: any[]) => Buffer.from(rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
    const files: { name: string; data: Buffer }[] = [
      { name: 'factures.jsonl', data: lines(invoices) },
      { name: 'avoirs.jsonl', data: lines(creditNotes) },
      { name: 'clotures.jsonl', data: lines(closings) },
      { name: 'journal.jsonl', data: lines(log) },
      { name: 'logos.jsonl', data: lines(logos) },
      { name: 'LISEZMOI.txt', data: Buffer.from(README) },
    ];
    const generatedAt = new Date().toISOString();
    const manifest = {
      format: 1, generated_at: generatedAt, company, period: { from, to, time_zone: timeZone },
      counts: { invoices: invoices.length, credit_notes: creditNotes.length, closings: closings.length, log: log.length },
      log: { first: log[0]?.sequence ?? null, last: log.at(-1)?.sequence ?? null, last_hash: log.at(-1)?.hash ?? null },
      verification: { ok: check.ok, problems: check.problems },
      files: files.map((f) => ({ name: f.name, bytes: f.data.length, sha256: sha256(f.data) })),
    };
    files.push({ name: 'MANIFEST.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) });
    files.push({ name: 'SHA256SUMS', data: Buffer.from(files.map((f) => `${sha256(f.data)}  ${f.name}\n`).join('')) });
    const data = zip(files, new Date(generatedAt));
    return { name: `REM-archive_${from}_${to}_${generatedAt.slice(0, 19).replace(/[-:]/g, '')}Z.zip`, data, sha256: sha256(data) };
  }));
}

/** Writes in the log that this very file was handed over: a copy found later can be compared with it. */
export async function logArchive(companyId: string, file: { name: string; data: Buffer; sha256: string }, from: string, to: string) {
  await withTransaction((client) => client.query(
    "SELECT rem_audit_append($1, 'ARCHIVE_EXPORTED', 'ARCHIVE', NULL, $2, NULL, $3::jsonb)",
    [companyId, file.name, JSON.stringify({ from, to, bytes: file.data.length, sha256: file.sha256 })],
  ));
}
