import { Request, Response, NextFunction } from 'express';
import { createLogger } from '../config/logger';
import { db } from '../config/db';
import { hasAccess } from '../services/subscription.service';
import { requireAuth } from './auth.middleware';

const logger = createLogger();

// 402 + this code: the frontend sends the user to the billing page.
export const SUBSCRIPTION_REQUIRED = 'SUBSCRIPTION_REQUIRED';

async function requireSubscription(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (await hasAccess((req as any).user.companyId)) {
      next();
      return;
    }
    res.status(402).json({ code: SUBSCRIPTION_REQUIRED, error: "L'abonnement de votre entreprise n'est pas actif." });
  } catch (error) {
    logger.error(error, "[ABONNEMENT] Vérification de l'accès impossible");
    res.status(500).json({ error: 'Erreur serveur.' });
  }
}

// A session lives 90 days, longer than a company that closes: its records stay, but no old session reads or changes them.
// For the few routes that work without a subscription (settings, billing). The others are closed by hasAccess.
export async function refuseClosedCompany(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const r = await db.query('SELECT closed_at IS NOT NULL AS closed FROM companies WHERE id = $1', [(req as any).user.companyId]);
    if (!r.rows[0]?.closed) {
      next();
      return;
    }
    res.status(401).json({ code: 'COMPANY_CLOSED', error: 'Cet espace entreprise est fermé.' });
  } catch (error) {
    logger.error(error, "[ENTREPRISE] Vérification de l'état impossible");
    res.status(500).json({ error: 'Erreur serveur.' });
  }
}

// Business data: a signed-in member of a company whose access is open right now.
// Sign-in, the company profile, billing and account deletion stay reachable without it.
export const requireActiveCompany = [requireAuth, requireSubscription];
