-- 005: credit notes ("factures d'avoir") and their register.
-- Additive only: the code already in production ignores these tables and keeps working,
-- so this migration is applied BEFORE the new backend is deployed. It needs 004.
-- Re-runnable: every statement checks whether its change already exists.
-- No existing row is rewritten: an issued invoice is never touched, not even its status.
-- Numbered 005 because 002 and 003 are taken by other open pull requests; it needs neither.

BEGIN;
-- The foreign keys lock documents and document_items for an instant: give up rather than block the tills.
SET LOCAL lock_timeout = '5s';

-- A credit note is not a row of documents: nothing that sums, syncs or updates sales can touch it by mistake.
-- Amounts are positive. ON DELETE RESTRICT: an invoice that has a credit note cannot be deleted
-- (only the deletion of the whole company removes both).
CREATE TABLE IF NOT EXISTS credit_notes (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  document_id        uuid NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  sequence           integer NOT NULL CHECK (sequence > 0),
  number             varchar(20) NOT NULL,                       -- A-000001
  credit_date        date NOT NULL,
  issued_at          timestamptz NOT NULL,
  -- Reference to the original invoice, as printed.
  invoice_number     varchar(20) NOT NULL,
  invoice_date       date NOT NULL,
  reason             varchar(500) NOT NULL CHECK (btrim(reason) <> ''),
  restocked          boolean NOT NULL,
  currency           text NOT NULL,
  prices_include_vat boolean NOT NULL,
  vat_liable         boolean NOT NULL,
  net_amount         numeric(15, 2) NOT NULL CHECK (net_amount >= 0),
  vat_amount         numeric(15, 2) NOT NULL CHECK (vat_amount >= 0),
  gross_amount       numeric(15, 2) NOT NULL,
  vat_breakdown      jsonb NOT NULL,                             -- [{rate, net, vat, gross}]
  issuer_snapshot    jsonb NOT NULL,
  customer_snapshot  jsonb NOT NULL,
  created_by         text,
  -- A repeated request returns the first credit note instead of creating another one.
  idempotency_key    varchar(100),
  request_hash       char(64),
  -- Reserved for the DGI, see below. Nothing writes them today.
  invoice_type_code  varchar(20),
  fiscal_device_data jsonb,
  UNIQUE (company_id, number),
  UNIQUE (company_id, sequence),
  UNIQUE (company_id, idempotency_key),
  CHECK (gross_amount = net_amount + vat_amount)
);
CREATE INDEX IF NOT EXISTS credit_notes_document_idx ON credit_notes (document_id);
CREATE INDEX IF NOT EXISTS credit_notes_register_idx ON credit_notes (company_id, credit_date);

-- quantity 0 = price reduction on the line, without any return.
CREATE TABLE IF NOT EXISTS credit_note_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  credit_note_id    uuid NOT NULL REFERENCES credit_notes(id) ON DELETE CASCADE,
  document_item_id  uuid NOT NULL REFERENCES document_items(id) ON DELETE RESTRICT,
  position          integer NOT NULL,
  product_name      text,
  quantity          integer NOT NULL CHECK (quantity >= 0),
  vat_rate          numeric(5, 2),
  net_amount        numeric(15, 2) NOT NULL CHECK (net_amount >= 0),
  vat_amount        numeric(15, 2) NOT NULL CHECK (vat_amount >= 0),
  gross_amount      numeric(15, 2) NOT NULL,
  tax_group         varchar(10),                                 -- reserved, see below
  UNIQUE (credit_note_id, document_item_id),
  CHECK (gross_amount = net_amount + vat_amount)
);
CREATE INDEX IF NOT EXISTS credit_note_items_line_idx ON credit_note_items (document_item_id);

-- Own sequence, separate from the invoices, incremented inside the transaction that issues the
-- credit note: the row lock makes concurrent ones wait, and a rollback gives the number back (no gap).
CREATE TABLE IF NOT EXISTS company_credit_note_counters (
  company_id   uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  last_number  integer NOT NULL DEFAULT 0
);

-- DRC: reserved for the codes an approved device would require (kind of invoice: sale, advance,
-- credit note, export variants; tax group of each line). The codes are not known to REM and are
-- not guessed: the columns stay NULL until the DGI specification is available.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS invoice_type_code varchar(20);
ALTER TABLE document_items ADD COLUMN IF NOT EXISTS tax_group varchar(10);

COMMIT;
