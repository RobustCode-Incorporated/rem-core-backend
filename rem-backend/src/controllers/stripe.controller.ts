import { Request, Response } from 'express';
import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { openCheckout, planForPrice, processStripeEvent, stripe } from '../services/stripe.service';

const logger = createLogger();

// 💳 1. Création de la session d'essai ou de paiement direct (Stripe Checkout)
export const createCheckoutSession = async (req: Request, res: Response): Promise<void> => {
  // @ts-ignore
  const { companyId, role } = req.user; 
  const { planPriceId, skipTrial } = req.body;
  if (role !== 'ADMIN') {
    res.status(403).json({ code: 'ADMIN_ONLY', error: "Seul l'administrateur gère l'abonnement." });
    return;
  }

  // Only REM's own prices: the Stripe account also sells other products.
  const planType = planForPrice(planPriceId);
  if (!planType) {
    logger.error({ planPriceId }, '[STRIPE CHECKOUT] Prix inconnu : vérifier les variables STRIPE_PRICE_*');
    res.status(400).json({ error: 'Plan inconnu.' });
    return;
  }

  try {
    const companyCheck = await db.query(
      `SELECT plan_type, billing_provider, paid_until > now() AS flexpaie_active FROM companies WHERE id = $1`,
      [companyId],
    );
    if (companyCheck.rows[0]?.plan_type === 'unlimited') {
      res.status(400).json({ error: "Vous bénéficiez déjà d'un accès illimité administrateur." });
      return;
    }
    // A period already paid with FlexPaie: no second, recurring charge on top of it.
    if (companyCheck.rows[0]?.billing_provider === 'flexpaie' && companyCheck.rows[0]?.flexpaie_active) {
      res.status(409).json({ error: 'Votre abonnement FlexPaie est déjà actif. Renouvelez-le avec FlexPaie.' });
      return;
    }

    const frontendBaseUrl = (process.env.FRONTEND_URL || 'https://rem-core-frontend.vercel.app').replace(/\/$/, '');
    
    const encodedPlanType = encodeURIComponent(planType);

    // ✨ FIX TS2694 : Changement du type explicite en 'any' pour éviter le conflit de namespace au build Render
    const sessionParams: any = {
      payment_method_types: ['card'],
      line_items: [{ price: planPriceId, quantity: 1 }],
      mode: 'subscription',
      allow_promotion_codes: true, 
      client_reference_id: companyId.toString(),
      success_url: `${frontendBaseUrl}/dashboard?status=success&chosen_plan=${encodedPlanType}`,
      cancel_url: `${frontendBaseUrl}/billing?status=cancel`,
      metadata: { companyId: companyId.toString() },
    };

    // Ajout dynamique de la période d'essai si non ignorée
    if (!skipTrial) {
      sessionParams.subscription_data = {
        trial_period_days: 30,
      };
    }

    const result = await openCheckout(companyId, sessionParams);
    if ('conflict' in result) {
      res.status(409).json({
        code: result.conflict,
        error:
          result.conflict === 'ALREADY_SUBSCRIBED'
            ? 'Votre entreprise a déjà un abonnement par carte.'
            : 'Votre paiement est déjà enregistré. Votre accès va s\'ouvrir : ne payez pas une deuxième fois.',
      });
      return;
    }
    res.json({ url: result.url });
  } catch (error: any) {
    logger.error(error, '[STRIPE CHECKOUT ERROR] Échec de création de session');
    res.status(500).json({ error: error.message });
  }
};

// 📡 2. Le Webhook Stripe : vérifie la signature, puis confie l'événement à stripe.service
export const handleStripeWebhook = async (req: Request, res: Response): Promise<void> => {
  const sig = req.headers['stripe-signature'];

  if (!sig) {
    res.status(400).send('Header Stripe-Signature manquant.');
    return;
  }

  let event: any;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch (err: any) {
    logger.error(`[STRIPE WEBHOOK ERROR] Signature invalide : ${err.message}`);
    res.status(400).send(`Webhook Error: ${err.message}`);
    return;
  }

  try {
    const outcome = await processStripeEvent(event);
    logger.info({ eventId: event.id, type: event.type, outcome }, '[STRIPE WEBHOOK] Événement traité');
    res.status(200).json({ received: true });
  } catch (error) {
    // Not a 2xx: Stripe delivers the event again later (up to 3 days).
    logger.error(error, `[STRIPE WEBHOOK] Échec du traitement de ${event.id} (${event.type})`);
    res.status(500).send('Erreur interne');
  }
};

// ❌ 3. Annulation Stripe + Suppression Définitive
export const deleteCompanyAccount = async (req: Request, res: Response): Promise<void> => {
  // @ts-ignore
  const { companyId } = req.user;

  try {
    const companyQuery = await db.query('SELECT stripe_subscription_id, plan_type FROM companies WHERE id = $1', [companyId]);
    
    if (!companyQuery.rows[0]) {
      res.status(404).json({ error: "Entreprise introuvable." });
      return;
    }

    const { stripe_subscription_id, plan_type } = companyQuery.rows[0];

    if (plan_type === 'unlimited') {
      res.status(403).json({ error: "Action interdite : Le compte SuperAdmin ne peut pas être supprimé." });
      return;
    }

    if (stripe_subscription_id) {
      await stripe.subscriptions.cancel(stripe_subscription_id);
      logger.info({ stripe_subscription_id }, '[STRIPE] Abonnement résilié avec succès.');
    }

    await db.query('DELETE FROM companies WHERE id = $1', [companyId]);
    logger.info({ companyId }, '[BDD] Espace REM entièrement nettoyé.');

    res.json({ message: "Abonnement résilié et espace REM intégralement supprimé." });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
