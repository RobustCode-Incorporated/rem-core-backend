import { NextFunction, Request, Response } from 'express';
import { randomBytes } from 'crypto';
import { waitUntil } from '@vercel/functions';
import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { flexpaieConfig } from '../services/flexpaie.service';
import { verifyAndSettle } from '../controllers/flexpaie.controller';

const logger = createLogger();
const SCOPE = "company_id = $1 AND route = 'billing.checkout' AND key = 'open'";

/**
 * One FlexPaie request at a time for a company: a double click, or a retry on a slow network, must not make
 * the customer approve two payments. Refusals carry the reference of the open payment, which the page follows.
 */
export async function onePaymentAtATime(req: Request, res: Response, next: NextFunction): Promise<void> {
  const { companyId, role } = (req as any).user;
  if (role !== 'ADMIN' || !flexpaieConfig()) return next(); // answered by the controller
  const refuse = (code: string, error: string, reference?: string) => { res.status(409).json({ code, error, reference }); };
  try {
    // Expires by itself (longer than the 30 s given to FlexPaie) if this process stops halfway.
    const mine = randomBytes(32).toString('hex');
    const claimed = await db.query(
      `INSERT INTO idempotency_requests (company_id, route, key, request_hash) VALUES ($1, 'billing.checkout', 'open', $2)
       ON CONFLICT (company_id, route, key) DO UPDATE SET request_hash = EXCLUDED.request_hash, created_at = now()
         WHERE idempotency_requests.created_at < now() - interval '45 seconds'
       RETURNING key`,
      [companyId, mine],
    );
    if (!claimed.rows.length) {
      refuse('PAYMENT_IN_PROGRESS', 'Une demande de paiement est déjà en cours. Patientez quelques secondes.');
      return;
    }
    res.on('finish', () => waitUntil(
      db.query(`DELETE FROM idempotency_requests WHERE ${SCOPE} AND request_hash = $2`, [companyId, mine])
        .catch((error) => logger.error(error, '[FLEXPAIE] Verrou non libéré, il expirera seul')),
    ));

    const open = (await db.query(
      `SELECT reference FROM subscription_payments
        WHERE company_id = $1 AND status = 'pending' AND method = 'mobile' AND created_at > now() - interval '3 minutes'
        ORDER BY created_at DESC LIMIT 1`,
      [companyId],
    )).rows[0];
    if (open) {
      const status = await verifyAndSettle(open.reference).catch(() => 'pending');
      if (status === 'paid') {
        refuse('ALREADY_PAID', 'Votre paiement vient d’être confirmé : ne payez pas une deuxième fois.', open.reference);
        return;
      }
      if (status === 'pending') {
        refuse('PAYMENT_PENDING', 'Une demande attend déjà votre validation sur le téléphone. Validez-la, ou attendez trois minutes avant d’en lancer une autre.', open.reference);
        return;
      }
    }
    next();
  } catch (error) {
    logger.error(error, '[FLEXPAIE] Contrôle avant paiement impossible');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
}
