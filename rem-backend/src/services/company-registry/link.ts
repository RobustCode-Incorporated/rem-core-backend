import { db } from '../../config/db';
import { createLogger } from '../../config/logger';

const logger = createLogger();

/** Registry number + source sent by the sign-up form when a suggestion was picked; null otherwise. */
export function readRegistryRef(body: any): { registryId: string; registrySource: string } | null {
  const registryId = String(body?.registryId ?? '').trim();
  const registrySource = String(body?.registrySource ?? '').trim().toUpperCase();
  if (!registryId || !registrySource) return null;
  if (registryId.length > 40 || !/^[A-Za-z0-9./ -]+$/.test(registryId)) return null;
  if (!/^[A-Z0-9-]{2,20}$/.test(registrySource) || registrySource === 'REM') return null;
  return { registryId, registrySource };
}

/**
 * Stores the registry number on the new company. Best effort, after the sign-up committed:
 * if migration 003 has not run yet (columns missing) the account is still created.
 */
export async function linkCompanyToRegistry(companyId: string, body: any): Promise<void> {
  const ref = readRegistryRef(body);
  if (!ref) return;
  try {
    await db.query('UPDATE companies SET registry_id = $1, registry_source = $2 WHERE id = $3', [
      ref.registryId,
      ref.registrySource,
      companyId,
    ]);
  } catch (error) {
    logger.warn({ err: (error as Error).message, companyId }, '[COMPANY REGISTRY] N° de registre non enregistré');
  }
}
