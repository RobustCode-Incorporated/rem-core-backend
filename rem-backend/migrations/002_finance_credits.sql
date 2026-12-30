-- 002 — REM Finance prepaid credits ("jetons"): DRC companies pay with FlexPaie,
-- Belgian and other euro companies by card (Stripe). Needs 004 (companies.legal_country),
-- which is already applied where the legal invoice is live.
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
-- expire, adjust, reversal). reference is unique, which makes every movement idempotent:
--   welcome:<company id>   pay:<payment reference or card order id>
--   consume:<key>   refund:<key>   (a failed action gives its credits back)
--   reverse:<order id>:<refund|dispute>   restore:<order id>:dispute   (card payment returned / dispute won)
CREATE TABLE IF NOT EXISTS finance_credit_ledger (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  delta       integer NOT NULL,
  kind        varchar(12) NOT NULL
              CHECK (kind IN ('welcome', 'purchase', 'consume', 'refund', 'expire', 'adjust', 'reversal')),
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

-- One card purchase of a credit pack (Stripe Checkout, mode "payment"). What was sold is
-- recorded here before the customer reaches Stripe: the webhook compares the payment
-- with this row and never with anything the browser sent. Kept when the company is
-- deleted (company_id becomes NULL): it is the only trace of the payment.
CREATE TABLE IF NOT EXISTS finance_credit_orders (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                uuid REFERENCES companies(id) ON DELETE SET NULL,
  pack                      varchar(20) NOT NULL,
  credits                   integer NOT NULL CHECK (credits > 0),
  amount_cents              integer NOT NULL CHECK (amount_cents > 0),
  currency                  char(3) NOT NULL CHECK (currency = 'EUR'),
  -- pending   waiting for Stripe            paid      credits granted
  -- failed    payment refused               expired   payment page closed unpaid
  -- review    paid, but not what was ordered: nothing granted, someone must look
  -- refunded  fully refunded, unused credits removed
  -- disputed  bank dispute, unused credits removed until it is won
  status                    varchar(12) NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'paid', 'failed', 'expired', 'review', 'refunded', 'disputed')),
  stripe_session_id         varchar(255) UNIQUE,
  stripe_payment_intent_id  varchar(255) UNIQUE,
  reversed_credits          integer NOT NULL DEFAULT 0 CHECK (reversed_credits >= 0),
  -- What the invoice will say (seller, customer, VAT, amounts), frozen before the payment:
  -- the customer is invoiced for what it accepted, even if a setting changes meanwhile.
  sale                      jsonb NOT NULL,
  created_by                uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  paid_at                   timestamptz
);
CREATE INDEX IF NOT EXISTS finance_credit_orders_company_idx
  ON finance_credit_orders (company_id, created_at DESC);

-- Invoices and credit notes of REM's publisher for these purchases. Apart from the
-- customers' own invoices (documents, credit_notes, their counters and their revenue).
-- Written in the transaction that grants or takes back the credits, never changed after.
-- Kept when the customer deletes its company: company_id becomes NULL, the frozen
-- identities stay. An order that was invoiced cannot be deleted.
CREATE TABLE IF NOT EXISTS finance_invoices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         varchar(12) NOT NULL CHECK (kind IN ('invoice', 'credit_note')),
  sequence     integer NOT NULL CHECK (sequence > 0),
  number       varchar(20) NOT NULL UNIQUE,
  order_id     uuid NOT NULL REFERENCES finance_credit_orders(id) ON DELETE RESTRICT,
  company_id   uuid REFERENCES companies(id) ON DELETE SET NULL,
  invoice_id   uuid REFERENCES finance_invoices(id) ON DELETE RESTRICT, -- invoice a credit note corrects
  issue_date   date NOT NULL,
  issued_at    timestamptz NOT NULL,
  description  text NOT NULL,
  currency     char(3) NOT NULL,
  regime       varchar(16) NOT NULL CHECK (regime IN ('vat', 'reverse_charge', 'none')),
  vat_rate     numeric(5, 2),
  mention      text NOT NULL,
  net_cents    integer NOT NULL CHECK (net_cents >= 0),
  vat_cents    integer NOT NULL CHECK (vat_cents >= 0),
  gross_cents  integer NOT NULL CHECK (gross_cents > 0),
  seller       jsonb NOT NULL,
  customer     jsonb NOT NULL,
  reason       varchar(200),
  UNIQUE (kind, sequence),
  CHECK (net_cents + vat_cents = gross_cents),
  CHECK ((kind = 'credit_note') = (invoice_id IS NOT NULL)),
  -- VAT is never charged without a rate and a seller VAT number, nor under another regime.
  CHECK (CASE WHEN regime = 'vat' THEN vat_rate IS NOT NULL AND COALESCE(seller->>'vat_number', '') <> ''
              ELSE vat_rate IS NULL AND vat_cents = 0 AND mention <> '' END)
);
CREATE UNIQUE INDEX IF NOT EXISTS finance_invoices_one_per_order_idx ON finance_invoices (order_id) WHERE kind = 'invoice';
CREATE INDEX IF NOT EXISTS finance_invoices_company_idx ON finance_invoices (company_id, sequence DESC);
CREATE INDEX IF NOT EXISTS finance_invoices_invoice_idx ON finance_invoices (invoice_id);

-- The publisher's own numbers, one row per kind of document.
CREATE TABLE IF NOT EXISTS finance_invoice_counters (
  kind         varchar(12) PRIMARY KEY CHECK (kind IN ('invoice', 'credit_note')),
  last_number  integer NOT NULL
);

COMMIT;
