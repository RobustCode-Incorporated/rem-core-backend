-- 001 — Google / Microsoft sign-in and FlexPaie subscriptions.
-- Additive only: the code already in production keeps working after it runs,
-- so this migration is applied BEFORE the new backend is deployed.
-- Re-runnable: every statement checks whether its change already exists.

BEGIN;

-- A user who signs up with Google or Microsoft has no password.
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

-- One row per external account linked to a REM user.
CREATE TABLE IF NOT EXISTS user_identities (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider    varchar(20) NOT NULL CHECK (provider IN ('google', 'microsoft')),
  subject     varchar(255) NOT NULL,
  email       varchar(255),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, subject)
);
CREATE INDEX IF NOT EXISTS user_identities_user_idx ON user_identities (user_id);

-- One-time codes that turn a finished Google/Microsoft sign-in into a REM session.
-- Only the SHA-256 of the code is stored; a code lives two minutes and is used once.
CREATE TABLE IF NOT EXISTS auth_login_codes (
  code_hash   char(64) PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Subscription state for companies that pay with FlexPaie (no recurring debit:
-- each payment buys a number of months, access ends at paid_until).
ALTER TABLE companies ADD COLUMN IF NOT EXISTS billing_provider varchar(20);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS paid_until timestamptz;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS renewal_reminder_sent varchar(20);

-- Every FlexPaie payment attempt. reference is ours, order_number is FlexPaie's.
CREATE TABLE IF NOT EXISTS subscription_payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  provider           varchar(20) NOT NULL DEFAULT 'flexpaie',
  reference          varchar(40) NOT NULL UNIQUE,
  order_number       varchar(80),
  plan               varchar(20) NOT NULL,
  months             smallint NOT NULL CHECK (months BETWEEN 1 AND 12),
  amount             numeric(14, 2) NOT NULL CHECK (amount > 0),
  currency           char(3) NOT NULL CHECK (currency IN ('USD', 'CDF')),
  method             varchar(10) NOT NULL CHECK (method IN ('mobile', 'card')),
  phone              varchar(20),
  status             varchar(12) NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'paid', 'failed', 'refunded', 'cancelled')),
  provider_reference varchar(80),
  channel            varchar(40),
  amount_customer    numeric(14, 2),
  created_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  settled_at         timestamptz
);
CREATE INDEX IF NOT EXISTS subscription_payments_company_idx
  ON subscription_payments (company_id, created_at DESC);

COMMIT;
