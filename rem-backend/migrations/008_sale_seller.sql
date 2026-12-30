-- 008: who recorded a sale (the administrator now has a till: the central till).
-- Additive only and re-runnable; no row is rewritten. Apply it BEFORE the new backend is deployed.
-- Independent of 002, 003, 006 and 007.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- The signed-in user who recorded the sale. reseller_id still says whose sale it is and where its goods come from:
-- a reseller = their depot, NULL = the central depot (products.stock_quantity).
-- NULL here: recorded before this migration, or synchronised from the mobile app; these rows are read as before.
-- No foreign key: an issued invoice never changes, not even when an account disappears.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS seller_id uuid;

COMMIT;
