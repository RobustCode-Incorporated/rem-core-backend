import { Request, Response } from 'express';
import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { setActor } from '../config/transaction';
import { closeNext } from '../services/closing.service';
import { stripe } from '../services/stripe.service';

const logger = createLogger();

// What the tax rules of the DRC ask to keep stays: recorded sales, invoices, credit notes, their registers, the
// closings and the log. Quotes, internal orders and drafts are not such records.
const KEPT = `(d.invoice_number IS NOT NULL OR (d.status <> 'DRAFT' AND d.type <> 'QUOTE' AND upper(d.type) NOT LIKE '%RESTOCK%'))`;

// Everything else goes, the personal data first of all: accounts, sign-in methods, resellers and their location,
// customer records (an issued invoice carries its own copy of what is printed on it), payer phone numbers.
// Order matters: rows that reference others go first.
const PURGE = [
  'UPDATE documents SET client_id = NULL WHERE company_id = $1 AND client_id IS NOT NULL',
  `DELETE FROM document_items WHERE document_id IN (SELECT d.id FROM documents d WHERE d.company_id = $1 AND NOT ${KEPT})`,
  `DELETE FROM documents d WHERE d.company_id = $1 AND NOT ${KEPT}`,
  `DELETE FROM reseller_stocks WHERE reseller_id IN (SELECT id FROM users WHERE company_id = $1)
      OR product_id IN (SELECT id FROM products WHERE company_id = $1)`,
  'DELETE FROM resellers WHERE company_id = $1',
  'DELETE FROM clients WHERE company_id = $1',
  'DELETE FROM products p WHERE p.company_id = $1 AND NOT EXISTS (SELECT 1 FROM document_items i WHERE i.product_id = p.id)',
  'DELETE FROM users WHERE company_id = $1', // frees the e-mail address for a new sign-up
  'UPDATE subscription_payments SET phone = NULL WHERE company_id = $1 AND phone IS NOT NULL',
];
// The row stays as the owner of the records, without any access. Migration 006 logs it and refuses to reopen it.
const CLOSE = `UPDATE companies SET closed_at = now(), updated_at = now(), is_premium = false, plan_type = 'entrée', chosen_plan = NULL,
                      stripe_subscription_id = NULL, billing_provider = NULL, paid_until = NULL, trial_ends_at = NULL WHERE id = $1`;

// Closes the company for good. Administrators only. The Stripe subscription is cancelled just
// before the commit: if Stripe refuses, nothing changes, so a company never disappears from REM
// while its card is still charged.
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
    // First of all: waits for the sales already started, and the log keeps who closed the company once the accounts are gone.
    await setActor(client, (req as any).user, true);
    const found = await client.query('SELECT plan_type, stripe_subscription_id FROM companies WHERE id = $1 AND closed_at IS NULL FOR UPDATE', [companyId]);
    const company = found.rows[0];
    if (!company || company.plan_type === 'unlimited') {
      await client.query('ROLLBACK');
      if (!company) res.status(404).json({ error: 'Entreprise introuvable.' });
      else res.status(403).json({ error: 'Un compte à accès illimité ne peut pas être supprimé ici. Contactez-nous.' });
      return;
    }

    for (const statement of PURGE) await client.query(statement, [companyId]);
    // Last closings, the current day, month and year included: nothing will be sold any more.
    while (await closeNext(client, companyId, { by: userId, final: true }));
    await client.query(CLOSE, [companyId]);
    if (company.stripe_subscription_id) await cancelSubscription(company.stripe_subscription_id);
    await client.query('COMMIT');

    logger.info({ companyId, userId }, '[SUPPRESSION] Entreprise fermée, pièces fiscales conservées');
    res.json({
      message: "Votre espace est fermé définitivement : comptes, fiches clients, revendeurs et stocks sont supprimés. "
        + "Les ventes enregistrées, factures, avoirs, clôtures et le journal sont conservés pour répondre aux obligations fiscales.",
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    logger.error(error, "[SUPPRESSION] Échec, rien n'a changé");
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
