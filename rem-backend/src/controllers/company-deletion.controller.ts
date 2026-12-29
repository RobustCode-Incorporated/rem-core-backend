import { Request, Response } from 'express';
import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { stripe } from '../services/stripe.service';

const logger = createLogger();

// Order matters: rows that reference others go first.
const PURGE = [
  'DELETE FROM reseller_stocks WHERE reseller_id IN (SELECT id FROM users WHERE company_id = $1)',
  'DELETE FROM credit_notes WHERE company_id = $1', // takes its lines with it
  'DELETE FROM document_items WHERE document_id IN (SELECT id FROM documents WHERE company_id = $1)',
  'DELETE FROM documents WHERE company_id = $1',
  'DELETE FROM resellers WHERE company_id = $1',
  'DELETE FROM products WHERE company_id = $1',
  'DELETE FROM users WHERE company_id = $1',
  'DELETE FROM companies WHERE id = $1',
];

// Deletes the company and all its data, for good. Administrators only. The Stripe
// subscription is cancelled just before the commit: if Stripe refuses, nothing is
// deleted, so a company never disappears from REM while its card is still charged.
export const deleteCompany = async (req: Request, res: Response): Promise<void> => {
  const { companyId, role, id: userId } = (req as any).user;
  if (role !== 'ADMIN') {
    logger.warn({ companyId, userId }, '[SUPPRESSION] Refusée : réservée à un administrateur');
    res.status(403).json({ error: "Seul l'administrateur peut supprimer l'entreprise." });
    return;
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT plan_type, stripe_subscription_id FROM companies WHERE id = $1 FOR UPDATE', [companyId]);
    const company = found.rows[0];
    if (!company || company.plan_type === 'unlimited') {
      await client.query('ROLLBACK');
      if (!company) res.status(404).json({ error: 'Entreprise introuvable.' });
      else res.status(403).json({ error: 'Un compte à accès illimité ne peut pas être supprimé ici. Contactez-nous.' });
      return;
    }

    for (const statement of PURGE) await client.query(statement, [companyId]);
    if (company.stripe_subscription_id) await cancelSubscription(company.stripe_subscription_id);
    await client.query('COMMIT');

    logger.info({ companyId, userId }, '[SUPPRESSION] Entreprise et données supprimées');
    res.json({ message: "Votre espace entreprise et toutes ses données ont été supprimés définitivement." });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    logger.error(error, '[SUPPRESSION] Échec, aucune donnée supprimée');
    res.status(500).json({ error: "La suppression a échoué : aucune donnée n'a été supprimée. Réessayez." });
  } finally {
    client.release();
  }
};

async function cancelSubscription(subscriptionId: string): Promise<void> {
  try {
    await stripe.subscriptions.cancel(subscriptionId);
  } catch (error: any) {
    // Already over on Stripe's side.
    if (error?.code !== 'resource_missing') throw error;
  }
}
