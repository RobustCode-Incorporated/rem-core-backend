import { AsyncLocalStorage } from 'async_hooks';
import type { PoolClient } from 'pg';
import { db } from './db';

/** Error whose message can be shown to the user, with its HTTP status. */
export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

/** The signed-in user. */
export type Actor = { id?: string; role?: string; companyId?: string };
/** Who sent the request being answered: set by requireAuth, read by every transaction. Empty for webhooks, jobs and scripts. */
export const currentActor = new AsyncLocalStorage<Actor>();
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const uuid = (value?: string) => (UUID.test(value ?? '') ? value : null);

/**
 * Says who acts, for the audit log written by the triggers of migration 006; it ends with the transaction.
 * It also enters the company first of all, before any other lock: a company that closes waits for the actions
 * already started, and the ones that come after are refused. (An advisory lock, because it queues: with a row
 * lock, tills that never stop selling would keep the closing waiting for ever.)
 */
export async function setActor(client: Pick<PoolClient, 'query'>, actor: Actor, closing = false): Promise<void> {
  const companyId = uuid(actor.companyId);
  await client.query(
    `SELECT set_config('rem.actor_id', $1, true), set_config('rem.actor_role', $2, true),
            set_config('rem.actor_name', COALESCE((SELECT concat_ws(' ', first_name, last_name) FROM users WHERE id = $3::uuid), ''), true),
            pg_advisory_xact_lock${closing ? '' : '_shared'}(hashtextextended('rem-company:' || $4::text, 0))`,
    [actor.id ?? '', actor.role ?? '', uuid(actor.id), companyId],
  );
  if (closing || !companyId) return;
  // A statement of its own: it must see what was committed while waiting.
  const r = await client.query('SELECT closed_at IS NOT NULL AS closed FROM companies WHERE id = $1', [companyId]);
  if (r.rows[0]?.closed) throw new HttpError(401, 'Cet espace entreprise est fermé.', 'COMPANY_CLOSED');
}

/**
 * Runs fn on one dedicated connection between BEGIN and COMMIT. Statements sent through
 * db.query may each take a different connection of the pool: they are never one transaction.
 * Within a request, the signed-in user is its author: no caller has to remember it.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const actor = currentActor.getStore();
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    if (actor) await setActor(client, actor);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((e: Error) => { broken = e; });
    throw error;
  } finally {
    // A connection that could not roll back is destroyed, not handed to the next request.
    client.release(broken);
  }
}
