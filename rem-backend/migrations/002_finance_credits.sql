-- 002 — REM Finance prepaid credits ("jetons") for companies in the DRC.
-- Additive only: the code already in production keeps working after it runs,
-- so this migration is applied BEFORE the new backend is deployed.
-- Re-runnable: every statement checks whether its change already exists.

BEGIN;

-- Balance and expiry of a company's REM Finance credits. finance_credits is always
-- the sum of the company's ledger rows: both change in the same transaction.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS finance_credits integer NOT NULL DEFAULT 0;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS finance_credits_expire_at timestamptz;

-- A balance never goes below zero, even under parallel consumption.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'companies_finance_credits_nonnegative') THEN
    ALTER TABLE companies ADD CONSTRAINT companies_finance_credits_nonnegative CHECK (finance_credits >= 0);
  END IF;
END $$;

-- Append-only ledger: one row per movement (welcome, purchase, consume, refund,
-- expire, adjust). reference is unique, which makes every movement idempotent:
--   welcome:<company id>   pay:<payment reference>   consume:<key>   refund:<key>
CREATE TABLE IF NOT EXISTS finance_credit_ledger (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  delta       integer NOT NULL,
  kind        varchar(12) NOT NULL
              CHECK (kind IN ('welcome', 'purchase', 'consume', 'refund', 'expire', 'adjust')),
  reference   varchar(140) NOT NULL UNIQUE,
  action      varchar(40),
  units       integer,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS finance_credit_ledger_company_idx
  ON finance_credit_ledger (company_id, created_at DESC);

-- FlexPaie payments now also buy credit packs: no number of months for those.
ALTER TABLE subscription_payments ALTER COLUMN months DROP NOT NULL;
ALTER TABLE subscription_payments ADD COLUMN IF NOT EXISTS product varchar(20) NOT NULL DEFAULT 'subscription';
ALTER TABLE subscription_payments ADD COLUMN IF NOT EXISTS credits integer;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'subscription_payments_product_check') THEN
    ALTER TABLE subscription_payments ADD CONSTRAINT subscription_payments_product_check
      CHECK (product IN ('subscription', 'finance_credits'));
  END IF;
END $$;

COMMIT;
