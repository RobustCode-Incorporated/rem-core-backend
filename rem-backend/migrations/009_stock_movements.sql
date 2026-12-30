-- 009: history of the central stock (products.stock_quantity): receipts, corrections, sales, returns, transfers.
-- Additive only and re-runnable; no existing row is touched. Apply it BEFORE the new backend is deployed.
-- Independent of 002, 003, 006, 006b, 007 and 008.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Written in the same transaction as the movement: both exist, or neither does. The history starts with the first
-- movement after this migration; earlier ones are not reconstructed.
CREATE TABLE IF NOT EXISTS stock_movements (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, -- per item, the order of the movements
  company_id          uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  product_id          uuid NOT NULL,        -- no foreign key: the history does not prevent deleting an item
  kind                varchar(20) NOT NULL CHECK (kind IN
                        ('INITIAL', 'RECEIPT', 'CORRECTION', 'SALE', 'SALE_CANCELLED', 'CREDIT_NOTE', 'TRANSFER', 'TRANSFER_CANCELLED')),
  quantity_before     int NOT NULL,
  change              int NOT NULL,
  quantity_after      int NOT NULL,
  reason              varchar(20),          -- of a correction
  note                varchar(250),         -- supplier reference, or detail of the reason
  document_id         uuid,                 -- sale, credited invoice or restock request
  old_purchase_price  numeric,              -- only when a receipt changed the price
  new_purchase_price  numeric,
  actor_id            uuid,                 -- the signed-in user
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (quantity_after = quantity_before + change)
);
CREATE INDEX IF NOT EXISTS stock_movements_product_idx ON stock_movements (company_id, product_id, id DESC);

-- Append-only. The only removal is the one that follows the deletion of the whole company.
CREATE OR REPLACE FUNCTION rem_stock_movements_keep() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'REM: the stock history cannot be changed' USING ERRCODE = 'RF003';
END $$;
DROP TRIGGER IF EXISTS rem_keep ON stock_movements;
CREATE TRIGGER rem_keep BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION rem_stock_movements_keep();
DROP TRIGGER IF EXISTS rem_keep_all ON stock_movements;
CREATE TRIGGER rem_keep_all BEFORE TRUNCATE ON stock_movements FOR EACH STATEMENT EXECUTE FUNCTION rem_stock_movements_keep();

COMMIT;
