import type { PoolClient } from 'pg';
import { db } from './db';

/** Error whose message can be shown to the user, with its HTTP status. */
export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

/**
 * Runs fn on one dedicated connection between BEGIN and COMMIT. Statements sent through
 * db.query may each take a different connection of the pool: they are never one transaction.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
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
