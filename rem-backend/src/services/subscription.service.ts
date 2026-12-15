import { db } from '../config/db';

// FlexPaie has no recurring debit: a company paying with it has access until
// paid_until (or trial_ends_at during the free trial). This brings plan_type and
// is_premium in line with those dates. Called on login and when the company is read,
// so an expired company is sent back to the billing page.
export async function refreshFlexpaieAccess(companyId: string): Promise<void> {
  await db.query(
    `UPDATE companies
        SET is_premium = COALESCE(COALESCE(paid_until, trial_ends_at AT TIME ZONE 'UTC') > now(), false),
            plan_type  = CASE WHEN paid_until > now() THEN COALESCE(chosen_plan, plan_type) ELSE plan_type END,
            updated_at = now()
      WHERE id = $1
        AND billing_provider = 'flexpaie'
        AND plan_type IS DISTINCT FROM 'unlimited'`,
    [companyId],
  );
}

export const PLANS = ['entrée', 'standard', 'pro'] as const;
export type Plan = (typeof PLANS)[number];

// The frontend and env variables spell the entry plan without the accent.
export function normalizePlan(value: unknown): Plan | null {
  const v = String(value || '').toLowerCase().trim();
  if (v === 'entree' || v === 'entrée') return 'entrée';
  if (v === 'standard') return 'standard';
  if (v === 'pro') return 'pro';
  return null;
}
