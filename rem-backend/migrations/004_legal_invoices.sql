-- 004: legal identity of each company and frozen invoices.
-- Additive only: the code already in production keeps working after it runs,
-- so this migration is applied BEFORE the new backend is deployed.
-- Re-runnable: every statement checks whether its change already exists.
-- No existing row is rewritten: amounts already sold stay as they are.
-- Numbered 004 because 002 and 003 are taken by other open pull requests; it needs neither.

BEGIN;

-- Logos are kept apart and never overwritten: an issued invoice keeps the logo it was issued with.
CREATE TABLE IF NOT EXISTS company_logos (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sha256      char(64) NOT NULL,
  data_url    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, sha256)
);

-- Identity printed on the invoices of the company. companies.country is free text,
-- so the country whose rules apply is stored as a code: CD, BE or ZZ (other).
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_country char(2);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_name varchar(200);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_address varchar(250);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_postal_code varchar(20);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_city varchar(120);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_phone varchar(40);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_email varchar(200);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_rccm varchar(60);          -- DRC / OHADA trade register
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_nif varchar(40);           -- DRC "numéro impôt"; tax id elsewhere
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_id_nat varchar(60);        -- DRC national identification
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_bce varchar(20);           -- Belgian enterprise number
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_vat_number varchar(20);    -- Belgian VAT number
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_register_court varchar(120); -- Belgium: RPM / RPR + court
ALTER TABLE companies ADD COLUMN IF NOT EXISTS legal_logo_id uuid REFERENCES company_logos(id) ON DELETE SET NULL;

-- VAT. vat_liable NULL = the company has not said yet: no VAT is computed and no invoice is issued.
-- prices_include_vat defaults to true: the prices in the catalogue are what customers have been
-- paying, so turning VAT on extracts the tax from the price and does not change the total.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS vat_liable boolean;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS vat_rate numeric(5, 2) CHECK (vat_rate BETWEEN 0 AND 100);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS prices_include_vat boolean NOT NULL DEFAULT true;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS vat_exemption_mention varchar(250);

-- NULL = rate of the company.
ALTER TABLE products ADD COLUMN IF NOT EXISTS vat_rate numeric(5, 2) CHECK (vat_rate BETWEEN 0 AND 100);

-- Tax number of a business customer (NIF in DRC, VAT number in Belgium).
ALTER TABLE clients ADD COLUMN IF NOT EXISTS tax_id varchar(40);

-- Amounts frozen when the sale is recorded (NULL on older sales).
ALTER TABLE documents ADD COLUMN IF NOT EXISTS currency text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS prices_include_vat boolean;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS vat_liable boolean;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS net_amount numeric(15, 2);
ALTER TABLE documents ADD COLUMN IF NOT EXISTS vat_amount numeric(15, 2);
ALTER TABLE documents ADD COLUMN IF NOT EXISTS vat_breakdown jsonb;             -- [{rate, net, vat, gross}]
-- Frozen when the invoice is issued. documents.number stays the internal reference.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS invoice_number varchar(20);
ALTER TABLE documents ADD COLUMN IF NOT EXISTS invoice_date date;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS invoice_issued_at timestamptz;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS issuer_snapshot jsonb;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS customer_snapshot jsonb;
-- DRC: reserved for what a DGI-approved device (e-MCF / DEF) would return: device number,
-- authentication code, QR, counters. Nothing writes it today: REM is not an approved system.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS fiscal_device_data jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS documents_company_invoice_number_idx
  ON documents (company_id, invoice_number) WHERE invoice_number IS NOT NULL;

ALTER TABLE document_items ADD COLUMN IF NOT EXISTS product_name text;
ALTER TABLE document_items ADD COLUMN IF NOT EXISTS vat_rate numeric(5, 2);
ALTER TABLE document_items ADD COLUMN IF NOT EXISTS net_amount numeric(15, 2);
ALTER TABLE document_items ADD COLUMN IF NOT EXISTS vat_amount numeric(15, 2);
ALTER TABLE document_items ADD COLUMN IF NOT EXISTS gross_amount numeric(15, 2);

-- One counter per company. It is incremented inside the transaction that issues the invoice:
-- the row lock makes concurrent sales wait, and a rollback gives the number back (no gap).
CREATE TABLE IF NOT EXISTS company_invoice_counters (
  company_id   uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  last_number  integer NOT NULL DEFAULT 0
);

COMMIT;
