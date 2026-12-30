import { createHash } from 'crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { db } from '../config/db';
import { HttpError, withTransaction } from '../config/transaction';

export interface Answer { status: number; body: Record<string, unknown> }

/** Same content = same text, whatever the order of the fields. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Runs fn in one transaction, once per X-Idempotency-Key. A repeated request gets the first answer back.
 * - The key is written in the transaction of fn: if fn fails, the key is free again and a retry really runs.
 * - A simultaneous duplicate waits on the primary key until the first one commits or rolls back.
 * - The key is private to the company and to the route; the same key with another content or another author is refused.
 * - keyIsDocument: the mobile app sends the id of the document as key, so the same key with a new content
 *   (draft, then paid) is a new request; only an identical one is a repeat.
 * Only for answers without any secret: they are stored. Without a key, fn simply runs.
 */
export async function runOnce(
  req: Request, route: string, fn: (client: PoolClient) => Promise<Answer>, options: { keyIsDocument?: boolean } = {},
): Promise<Answer> {
  const header = req.headers['x-idempotency-key'];
  const key = typeof header === 'string' ? header.trim() : '';
  if (header !== undefined && (!key || key.length > 100)) {
    throw new HttpError(400, 'En-tête X-Idempotency-Key invalide.', 'IDEMPOTENCY_KEY_INVALID');
  }
  if (!key) return withTransaction(fn);

  const user = (req as any).user as { id: string; companyId: string };
  const hash = createHash('sha256').update(canonical([user.id, req.body ?? null])).digest('hex');
  const scope = [user.companyId, route, options.keyIsDocument ? createHash('sha256').update(`${key}:${hash}`).digest('hex') : key];
  return withTransaction(async (client) => {
    const claimed = await client.query(
      `INSERT INTO idempotency_requests (company_id, route, key, request_hash) VALUES ($1, $2, $3, $4)
       ON CONFLICT (company_id, route, key) DO NOTHING RETURNING key`,
      [...scope, hash],
    );
    if (!claimed.rows.length) {
      const first = (await client.query(
        'SELECT request_hash, response_status, response_body FROM idempotency_requests WHERE company_id = $1 AND route = $2 AND key = $3',
        scope,
      )).rows[0];
      if (!first || first.request_hash !== hash) {
        throw new HttpError(409, 'Cette demande a déjà servi pour une autre opération.', 'IDEMPOTENCY_MISMATCH');
      }
      return { status: first.response_status, body: { ...first.response_body, replayed: true } };
    }
    const answer = await fn(client);
    await client.query(
      'UPDATE idempotency_requests SET response_status = $4, response_body = $5 WHERE company_id = $1 AND route = $2 AND key = $3',
      [...scope, answer.status, JSON.stringify(answer.body)],
    );
    return answer;
  });
}

/** A repeated request arrives within minutes, a phone that was offline within days. Called by the daily job. */
export const purgeIdempotency = () =>
  db.query("DELETE FROM idempotency_requests WHERE created_at < now() - interval '60 days'");
