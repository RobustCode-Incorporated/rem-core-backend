import { Request, Response } from 'express';
import { createLogger } from '../config/logger';
import { HttpError, withTransaction } from '../config/transaction';
import { createCreditNote, getCreditNote, listCreditNotes, parseCreditNote } from '../services/creditNote.service';

const logger = createLogger();
const isUuid = (id: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

/** Known refusals carry a code: the frontend translates it. */
const handle = (fallback: string, fn: (req: Request, res: Response, user: any) => Promise<void>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      await fn(req, res, (req as any).user);
    } catch (error: any) {
      const known = error instanceof HttpError ? error
        : error?.code === '23505' && error.constraint?.includes('idempotency_key')
          ? new HttpError(409, 'Cette demande a déjà servi pour un autre avoir.', 'IDEMPOTENCY_MISMATCH') : null;
      if (!known) logger.error(error, '[REM CREDIT NOTE ERROR]');
      res.status(known?.status ?? 500).json({ success: false, error: known?.message ?? fallback, code: known?.code ?? 'SERVER_ERROR' });
    }
  };

const target = (req: Request, user: any): string => {
  // Same person as for cancelling a sale or issuing its invoice.
  if (user.role !== 'ADMIN') throw new HttpError(403, "Seul l'administrateur peut émettre un avoir.", 'FORBIDDEN');
  if (!isUuid(req.params.id)) throw new HttpError(404, 'Document introuvable.', 'NOT_FOUND');
  return req.params.id.toLowerCase();
};

export const createDocumentCreditNote = handle("Erreur lors de l'émission de l'avoir.", async (req, res, user) => {
  const documentId = target(req, user);
  const key = req.get('X-Idempotency-Key')?.trim();
  if (!key || key.length > 100) throw new HttpError(400, "En-tête X-Idempotency-Key manquant ou invalide.", 'IDEMPOTENCY_KEY_REQUIRED');
  const input = parseCreditNote(req.body);
  const { replayed, ...data } = await withTransaction((c) => createCreditNote(c, user, documentId, input, { idempotencyKey: key }), user) as any;
  res.status(replayed ? 200 : 201).json({ success: true, data });
});

/** Exact amounts of the credit note that would be issued. Nothing is written. */
export const previewDocumentCreditNote = handle("Erreur lors du calcul de l'avoir.", async (req, res, user) => {
  const documentId = target(req, user);
  const input = parseCreditNote(req.body, true);
  res.status(200).json({ success: true, data: await withTransaction((c) => createCreditNote(c, user, documentId, input, { preview: true })) });
});

export const getCreditNoteDocument = handle("Erreur lors de la lecture de l'avoir.", async (req, res, user) => {
  if (!isUuid(req.params.id)) throw new HttpError(404, 'Avoir introuvable.', 'NOT_FOUND');
  res.status(200).json({ success: true, data: await getCreditNote(user, req.params.id) });
});

export const day = (value: unknown): string | null => {
  if (value === undefined || value === '') return null;
  const ok = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))
    && new Date(value).toISOString().startsWith(value);
  if (!ok) throw new HttpError(400, 'Date invalide.', 'INVALID_DATE');
  return value as string;
};

export const getCreditNoteRegister = handle('Erreur lors de la lecture du registre des avoirs.', async (req, res, user) => {
  const all = req.query.all === 'true';
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string) || 15));
  const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
  const { rows, totals, count } = await listCreditNotes(user, {
    from: day(req.query.from), to: day(req.query.to), search: search || null, limit: all ? null : limit, offset: all ? 0 : (page - 1) * limit,
  });
  res.status(200).json({
    success: true, data: rows, totals,
    meta: { totalItems: count, totalPages: all ? 1 : Math.ceil(count / limit), currentPage: all ? 1 : page, limit: all ? count : limit },
  });
});
