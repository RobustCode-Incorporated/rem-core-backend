import { Router, Request, Response } from 'express';
import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { HttpError } from '../config/transaction';
import { requireAuth } from '../middlewares/auth.middleware';
import { runOnce } from '../services/idempotency.service';
import { StockChange, changeStock, parseStockChange, stockHistory } from '../services/stock.service';

const logger = createLogger();
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Central stock of one product: administrators of its company only. */
const handle = (fn: (req: Request, res: Response, user: any, productId: string) => Promise<void>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      const user = (req as any).user;
      if (user.role !== 'ADMIN') throw new HttpError(403, "Seul l'administrateur gère le stock central.", 'FORBIDDEN');
      if (!UUID.test(req.params.id)) throw new HttpError(404, 'Produit introuvable dans votre catalogue.', 'NOT_FOUND');
      await fn(req, res, user, req.params.id.toLowerCase());
    } catch (error) {
      const known = error instanceof HttpError ? error : null;
      if (!known) logger.error(error, '[REM STOCK ERROR]');
      res.status(known?.status ?? 500).json({ success: false, error: known?.message ?? 'Erreur lors du mouvement de stock.', ...(known?.code ? { code: known.code } : {}) });
    }
  };

const change = (kind: StockChange['kind']) => handle(async (req, res, user, productId) => {
  // Without a key, a request sent twice would count the goods twice.
  if (!req.get('X-Idempotency-Key')?.trim()) throw new HttpError(400, 'En-tête X-Idempotency-Key manquant.', 'IDEMPOTENCY_KEY_REQUIRED');
  const input = parseStockChange(kind, req.body);
  // The product is in the address, not in the content: it belongs to the scope of the key.
  const { status, body } = await runOnce(req, `stock.${kind.toLowerCase()}:${productId}`, async (client) => (
    { status: 201, body: await changeStock(client, user, productId, input) }));
  res.status(status).json({ success: true, ...body });
});

const router = Router();
/** Entrée de stock : { quantity, note?, purchasePrice? } */
router.post('/:id/stock-receipts', requireAuth, change('RECEIPT'));
/** Correction d'inventaire : { counted, expected, reason, note? } */
router.post('/:id/stock-corrections', requireAuth, change('CORRECTION'));
/** Historique, le plus récent d'abord ; before = id du dernier mouvement reçu */
router.get('/:id/stock-movements', requireAuth, handle(async (req, res, user, productId) => {
  const before = /^\d{1,18}$/.test(String(req.query.before ?? '')) ? String(req.query.before) : null;
  res.status(200).json({ success: true, ...(await stockHistory(db as any, user.companyId, productId, before)) });
}));

export const stockRouter = router;
