import { Request, Response } from 'express';
import { createLogger } from '../config/logger';
import { HttpError } from '../config/transaction';
import { Kind, closeAllDue, closeDue, currentFigures, getClosing, listClosings } from '../services/closing.service';
import { buildArchive, listAudit, logArchive, verifyRecords } from '../services/fiscalRecords.service';
import { day } from './creditNotes.controller';
import { bearerToken, cronAuthorized } from './flexpaie.controller';

const logger = createLogger();
type Session = { id: string; role: string; companyId: string };

/** Administrators only, their own company only. Known refusals carry a code: the frontend translates it. */
const admin = (fn: (req: Request, res: Response, user: Session) => Promise<void>) => async (req: Request, res: Response): Promise<void> => {
  try {
    const user = (req as any).user as Session;
    if (user.role !== 'ADMIN') throw new HttpError(403, "Réservé à l'administrateur.", 'FORBIDDEN');
    await fn(req, res, user);
  } catch (error) {
    const known = error instanceof HttpError ? error : null;
    if (!known) logger.error(error, '[REM FISCAL ERROR]');
    res.status(known?.status ?? 500).json({ success: false, error: known?.message ?? 'Erreur serveur.', code: known?.code ?? 'SERVER_ERROR' });
  }
};

function paging(req: Request) {
  const all = req.query.all === 'true';
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string) || 20));
  return {
    limit: all ? null : limit, offset: all ? 0 : (page - 1) * limit,
    meta: (count: number) => ({ totalItems: count, totalPages: all ? 1 : Math.ceil(count / limit), currentPage: all ? 1 : page }),
  };
}

export const getClosings = admin(async (req, res, user) => {
  const kind = ['DAY', 'MONTH', 'YEAR'].includes(req.query.kind as string) ? (req.query.kind as Kind) : null;
  const { meta, ...page } = paging(req);
  const { rows, count } = await listClosings(user.companyId, { kind, from: day(req.query.from), to: day(req.query.to), ...page });
  res.json({ success: true, data: rows, meta: meta(count) });
});

/** Since the last daily closing: provisional, nothing is recorded. */
export const getCurrentPeriod = admin(async (_req, res, user) => {
  res.json({ success: true, data: await currentFigures(user.companyId) });
});

export const getClosingById = admin(async (req, res, user) => {
  const closing = /^[0-9a-f-]{36}$/i.test(req.params.id) ? await getClosing(user.companyId, req.params.id) : null;
  if (!closing) throw new HttpError(404, 'Clôture introuvable.', 'NOT_FOUND');
  res.json({ success: true, data: closing });
});

/** Closes what is finished without waiting for the night. The current day stays open: a sale is never refused. */
export const createClosings = admin(async (_req, res, user) => {
  res.json({ success: true, data: await closeDue(user.companyId, { actor: user, by: user.id, until: Date.now() + 40_000 }) });
});

export const getAuditLog = admin(async (req, res, user) => {
  const event = typeof req.query.event === 'string' && /^[A-Z_]{3,40}$/.test(req.query.event) ? req.query.event : null;
  const { meta, ...page } = paging(req);
  const { rows, count } = await listAudit(user.companyId, { event, from: day(req.query.from), to: day(req.query.to), ...page });
  res.json({ success: true, data: rows, meta: meta(count) });
});

export const verify = admin(async (_req, res, user) => {
  res.json({ success: true, data: await verifyRecords(user.companyId) });
});

// Vercel refuses larger answers (4.5 MB).
const MAX_ARCHIVE_BYTES = 4_000_000;

/** POST: handing over an archive is written in the log. */
export const createArchive = admin(async (req, res, user) => {
  const [from, to] = [day(req.body?.from), day(req.body?.to)];
  if (!from || !to || from > to) throw new HttpError(400, 'Choisissez une période valide.', 'INVALID_DATE');
  const file = await buildArchive(user.companyId, from, to);
  if (process.env.VERCEL && file!.data.length > MAX_ARCHIVE_BYTES) throw new HttpError(413, 'Archive trop volumineuse : choisissez une période plus courte.', 'ARCHIVE_TOO_LARGE');
  await logArchive(user.companyId, file!, from, to, user);
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${file!.name}"`, 'X-Archive-Sha256': file!.sha256, 'Cache-Control': 'no-store' });
  res.send(file!.data);
});

/** Once a day, for every company. Same secret as the renewal reminders: Vercel Cron (GET) or another scheduler (POST). */
export const cronClosings = async (req: Request, res: Response): Promise<void> => {
  if (!cronAuthorized(req.method === 'GET' ? bearerToken(req) : String(req.headers['x-cron-secret'] || ''))) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const result = await closeAllDue();
    logger.info(result, '[CLÔTURE] Clôtures automatiques');
    res.status(result.failed ? 500 : 200).json(result);
  } catch (error) {
    logger.error(error, '[CLÔTURE] Clôtures automatiques impossibles');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
};
