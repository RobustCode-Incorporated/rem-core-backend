import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { stripe } from '../config/stripe';
import {
  type CreditOrderOutcome,
  applyCreditDispute,
  closeCreditSession,
  refundCreditCharge,
  settleCreditSession,
} from './financeCreditOrders.service';
import { normalizePlan, type Plan } from './subscription.service';

const logger = createLogger();

export { stripe };

const PRICE_VARIABLES: Record<string, Plan> = {
  STRIPE_PRICE_ENTREE: 'entrée',
  STRIPE_PRICE_STANDARD: 'standard',
  STRIPE_PRICE_PRO: 'pro',
};

// The plan a Stripe price buys, or null when the price is not one of REM's.
export function planForPrice(priceId: unknown): Plan | null {
  if (typeof priceId !== 'string' || !priceId) return null;
  for (const [name, plan] of Object.entries(PRICE_VARIABLES)) {
    if (process.env[name] === priceId) return plan;
  }
  return null;
}

function planForSubscription(subscription: any): Plan | null {
  for (const item of subscription.items?.data || []) {
    const plan = planForPrice(item.price?.id);
    if (plan) return plan;
  }
  return null;
}

// past_due = Stripe is still retrying the card: that is the grace period. Once the
// retries are exhausted Stripe moves the subscription to canceled, unpaid or paused
// (Dashboard > Billing > Revenue recovery) and access ends.
const ACCESS_STATUSES = ['trialing', 'active', 'past_due'];
const grantsAccess = (subscription: any) => ACCESS_STATUSES.includes(subscription.status);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOf = (ref: any): string | null => (typeof ref === 'string' ? ref : ref?.id) || null;

// Since API version 2025-03-31.basil the subscription sits under invoice.parent;
// before that it was invoice.subscription.
export function invoiceSubscriptionId(invoice: any): string | null {
  return idOf(invoice.parent?.subscription_details?.subscription) || idOf(invoice.subscription);
}

type Sql = { query: (text: string, params?: any[]) => Promise<any> };
export type StripeOutcome = 'ignored' | 'unchanged' | 'granted' | 'ended' | CreditOrderOutcome;

// The company row stays locked while Stripe is asked for the current state.
const retrieve = (id: string): Promise<any> => stripe.subscriptions.retrieve(id, {}, { timeout: 8_000, maxNetworkRetries: 1 });

const retrieveIfExists = (id: string): Promise<any | null> =>
  retrieve(id).catch((error: any) => {
    if (error?.code === 'resource_missing') return null;
    throw error;
  });

const COMPANY = `SELECT id, plan_type, chosen_plan, stripe_subscription_id, billing_provider,
        COALESCE(paid_until > now(), false) AS paid_ahead,
        billing_provider = 'flexpaie'
          AND COALESCE(COALESCE(paid_until, trial_ends_at AT TIME ZONE 'UTC') > now(), false) AS flexpaie_active
   FROM companies`;

// Applies one verified Stripe event. The Stripe account is shared with other products:
// an event that does not lead to a REM company is ignored.
//
// Events arrive more than once and in any order, so an event is only a signal: what is
// written is the subscription's current state, read from Stripe with the company locked.
// Throws when the event has to be delivered again.
//
// Two separate paths: subscription events (mode "subscription", invoices) only touch the
// subscription; payments of REM Finance credits (mode "payment") only touch credits.
export async function processStripeEvent(event: any): Promise<StripeOutcome> {
  const object = event.data.object;
  switch (event.type) {
    case 'checkout.session.completed': {
      if (object.mode === 'payment') return settleCreditSession(object);
      const companyId = object.client_reference_id;
      const subscriptionId = idOf(object.subscription);
      if (object.mode !== 'subscription' || !subscriptionId || !UUID.test(companyId || '')) return 'ignored';
      return withCompany('id = $1', companyId, (sql, company) => applyCheckout(sql, company, subscriptionId));
    }
    case 'checkout.session.async_payment_succeeded':
      return settleCreditSession(object);
    case 'checkout.session.async_payment_failed':
      return closeCreditSession(object, 'failed');
    case 'checkout.session.expired':
      return closeCreditSession(object, 'expired');
    case 'charge.refunded':
      return refundCreditCharge(object);
    case 'charge.dispute.created':
    case 'charge.dispute.closed':
    case 'charge.dispute.funds_withdrawn':
    case 'charge.dispute.funds_reinstated':
      return applyCreditDispute(object.id);
    case 'invoice.paid':
    case 'invoice.payment_failed':
      return applyCurrentState(invoiceSubscriptionId(object));
    case 'customer.subscription.updated':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed':
      return applyCurrentState(object.id);
    case 'customer.subscription.deleted':
      // Final state: nothing newer to ask Stripe for.
      return withCompany('stripe_subscription_id = $1', object.id, (sql, company) => endAccess(sql, company, true));
    default:
      return 'ignored';
  }
}

async function withCompany(
  where: string,
  value: string,
  apply: (sql: Sql, company: any) => Promise<StripeOutcome>,
): Promise<StripeOutcome> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(`${COMPANY} WHERE ${where} AND closed_at IS NULL FOR UPDATE`, [value]);
    const outcome = found.rows[0] ? await apply(client, found.rows[0]) : 'ignored';
    await client.query('COMMIT');
    return outcome;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// Only the subscription stored on a company counts. An older one, replaced since,
// finds no company and changes nothing.
async function applyCurrentState(subscriptionId: string | null): Promise<StripeOutcome> {
  if (!subscriptionId) return 'ignored';
  return withCompany('stripe_subscription_id = $1', subscriptionId, async (sql, company) => {
    const subscription = await retrieve(subscriptionId);
    if (!grantsAccess(subscription)) return endAccess(sql, company, isFinal(subscription));
    // A period paid with FlexPaie is running: it decides the plan and the end date.
    if (company.flexpaie_active) return 'unchanged';
    return grantAccess(sql, company, subscription);
  });
}

const isFinal = (subscription: any) => ['canceled', 'incomplete_expired'].includes(subscription.status);

async function applyCheckout(sql: Sql, company: any, subscriptionId: string): Promise<StripeOutcome> {
  const subscription = await retrieve(subscriptionId);
  if (!planForSubscription(subscription)) {
    const missing = Object.keys(PRICE_VARIABLES).filter((name) => !process.env[name]);
    // A REM customer may have paid: keep Stripe retrying until the prices are configured.
    if (missing.length) throw new Error(`Prix REM non configurés : ${missing.join(', ')}`);
    logger.error({ companyId: company.id, subscriptionId }, '[STRIPE] Prix inconnu de REM : paiement non appliqué');
    return 'ignored';
  }

  const stored = company.stripe_subscription_id;
  if (stored === subscriptionId) {
    return grantsAccess(subscription)
      ? grantAccess(sql, company, subscription)
      : endAccess(sql, company, isFinal(subscription));
  }
  // Late delivery: this subscription is already over.
  if (!grantsAccess(subscription)) return 'unchanged';

  if (stored) {
    const current = await retrieveIfExists(stored);
    if (current && grantsAccess(current)) {
      logger.error(
        { companyId: company.id, stored, subscriptionId },
        '[STRIPE] Deux abonnements actifs pour la même entreprise : en résilier un dans Stripe',
      );
      if (current.created > subscription.created) return 'unchanged';
    }
  }
  return grantAccess(sql, company, subscription);
}

async function grantAccess(sql: Sql, company: any, subscription: any): Promise<StripeOutcome> {
  if (company.plan_type === 'unlimited') return 'unchanged';
  // A price REM does not know (an old one, for instance) never changes the plan.
  const plan = planForSubscription(subscription) || normalizePlan(company.chosen_plan) || company.plan_type;
  await sql.query(
    `UPDATE companies
        SET stripe_subscription_id = $2, billing_provider = 'stripe', is_premium = true,
            plan_type = $3, chosen_plan = $4,
            trial_ends_at = to_timestamp($5::double precision) AT TIME ZONE 'UTC',
            updated_at = now()
      WHERE id = $1`,
    // The free trial opens every Pro feature, whatever the plan chosen.
    [company.id, subscription.id, subscription.status === 'trialing' ? 'pro' : plan, plan, subscription.trial_end ?? null],
  );
  logger.info({ companyId: company.id, plan, status: subscription.status }, '[STRIPE] Accès ouvert ou prolongé');
  return 'granted';
}

// forget: the subscription is over for good, so it no longer blocks FlexPaie, a new
// checkout or the account's deletion. An unpaid one stays linked: paying it reopens access.
async function endAccess(sql: Sql, company: any, forget: boolean): Promise<StripeOutcome> {
  const keepsAccess = company.plan_type === 'unlimited' || company.flexpaie_active || company.paid_ahead;
  await sql.query(
    `UPDATE companies
        SET stripe_subscription_id = CASE WHEN $2::boolean THEN NULL ELSE stripe_subscription_id END,
            billing_provider = CASE WHEN $3::boolean THEN 'flexpaie' ELSE billing_provider END,
            is_premium  = CASE WHEN $4::boolean THEN is_premium ELSE false END,
            chosen_plan = CASE WHEN $4::boolean THEN chosen_plan ELSE COALESCE(chosen_plan, plan_type) END,
            plan_type   = CASE WHEN $4::boolean THEN plan_type ELSE 'entrée' END,
            updated_at = now()
      WHERE id = $1`,
    [company.id, forget, company.paid_ahead, keepsAccess],
  );
  if (keepsAccess) {
    logger.info({ companyId: company.id }, '[STRIPE] Abonnement terminé, accès conservé (FlexPaie ou illimité)');
    return 'unchanged';
  }
  logger.info({ companyId: company.id, forget }, '[STRIPE] Accès terminé');
  return 'ended';
}

export type CheckoutResult = { url: string | null } | { conflict: 'ALREADY_SUBSCRIBED' | 'ACTIVATION_PENDING' };

// Stripe redelivers a failed event for up to 3 days; an unpaid session lives 24 hours at most.
const RECENT_SESSIONS_SECONDS = 3 * 86_400;

// Opens a Stripe Checkout page, unless the company already has a subscription. The company
// stays locked meanwhile, so two simultaneous requests are handled one after the other.
export async function openCheckout(companyId: string, params: any): Promise<CheckoutResult> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT stripe_subscription_id FROM companies WHERE id = $1 FOR UPDATE', [companyId]);
    const result = await checkoutOrConflict(companyId, found.rows[0]?.stripe_subscription_id, params);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function checkoutOrConflict(companyId: string, stored: string | null, params: any): Promise<CheckoutResult> {
  if (stored && (await isRunning(stored))) return { conflict: 'ALREADY_SUBSCRIBED' };

  // The account is shared with other products: only this company's sessions matter.
  const sessions = await stripe.checkout.sessions
    .list({ created: { gte: Math.floor(Date.now() / 1000) - RECENT_SESSIONS_SECONDS }, limit: 100 }, { timeout: 8_000 })
    .autoPagingToArray({ limit: 1_000 });
  const mine = sessions.filter((s) => s.client_reference_id === companyId && s.mode === 'subscription');

  // Paid, but the webhook has not reached REM yet.
  for (const session of mine) {
    const id = session.status === 'complete' ? idOf(session.subscription) : null;
    if (id && id !== stored && (await isRunning(id))) return { conflict: 'ACTIVATION_PENDING' };
  }
  // A payment page left open in another tab could still be paid: close it first.
  for (const session of mine.filter((s) => s.status === 'open')) await stripe.checkout.sessions.expire(session.id);

  const session = await stripe.checkout.sessions.create(params);
  return { url: session.url };
}

async function isRunning(subscriptionId: string): Promise<boolean> {
  const subscription = await retrieveIfExists(subscriptionId);
  return Boolean(subscription) && grantsAccess(subscription);
}
