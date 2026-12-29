-- 006: records that are kept: audit log, closings, frozen invoices, closed companies.
-- Additive: the code already in production keeps working after it runs, the deletion of a company included,
-- so this migration is applied BEFORE the new backend is deployed. It needs 004 and 005.
-- 006b_fiscal_records_lock.sql forbids deletions: it is applied AFTER the new backend is live, never before.
-- Re-runnable. No row of documents is rewritten: a sale without an invoice number is not even read.
-- An invoice or a credit note issued before this migration enters the log once, as a "baseline".
--
-- What this protects against: a mistake or a bug in REM, and a change made by hand that nobody would notice.
-- The owner of the database can always switch a trigger off. The hash chains then show the change, unless
-- the whole chain is recomputed too: that is why archives carry their own checksums and are kept elsewhere.

BEGIN;
-- Triggers lock the tables for an instant: give up rather than block the tills.
SET LOCAL lock_timeout = '5s';

-- A closed company keeps its row: it owns the records that are kept. Nobody can sign in to it any more.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS closed_at timestamptz;

-- No foreign key to companies in the tables below, on purpose: their rows never depend on what happens to the company.
CREATE TABLE IF NOT EXISTS fiscal_audit_log (
  company_id     uuid NOT NULL,
  sequence       bigint NOT NULL CHECK (sequence > 0),
  occurred_at    timestamptz NOT NULL,
  event          varchar(40) NOT NULL,
  actor_id       text,                    -- NULL: nobody signed in (scheduler, migration, direct access)
  actor_name     text,
  actor_role     text,
  entity_type    varchar(20) NOT NULL,
  entity_id      text,
  entity_label   text,
  before         jsonb,
  after          jsonb,
  previous_hash  char(64) NOT NULL,
  hash           char(64) NOT NULL,
  PRIMARY KEY (company_id, sequence)
);
CREATE INDEX IF NOT EXISTS fiscal_audit_log_event_idx ON fiscal_audit_log (company_id, event, occurred_at);
CREATE INDEX IF NOT EXISTS fiscal_audit_log_entity_idx ON fiscal_audit_log (company_id, entity_id);

-- Last link of each log: its row lock makes concurrent writers wait, and it reveals a log cut at its end.
CREATE TABLE IF NOT EXISTS fiscal_audit_heads (
  company_id     uuid PRIMARY KEY,
  last_sequence  bigint NOT NULL DEFAULT 0,
  last_hash      char(64) NOT NULL DEFAULT repeat('0', 64),
  closed         boolean NOT NULL DEFAULT false
);

-- One row per company and period; the figures are given per currency in totals. Numbers run across currencies,
-- so invoice_from/to and credit_note_from/to describe the whole period and leave no document out.
CREATE TABLE IF NOT EXISTS fiscal_closings (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL,
  sequence          bigint NOT NULL,
  kind              varchar(5) NOT NULL CHECK (kind IN ('DAY', 'MONTH', 'YEAR')),
  period_start      date NOT NULL,
  period_end        date NOT NULL CHECK (period_end >= period_start),
  time_zone         text NOT NULL,
  closed_at         timestamptz NOT NULL,
  closed_by         text,                    -- NULL: automatic
  final             boolean NOT NULL DEFAULT false, -- made when the company closed, before the end of the period
  invoice_count     integer NOT NULL,
  invoice_to        integer NOT NULL,        -- last number covered so far, even when the period has no invoice
  credit_note_count integer NOT NULL,
  credit_note_to    integer NOT NULL,
  totals            jsonb NOT NULL,
  previous_hash     char(64) NOT NULL,
  hash              char(64) NOT NULL,
  UNIQUE (company_id, sequence),
  UNIQUE (company_id, kind, period_start)
);

-- ---------------------------------------------------------------------------------------------------------
-- Hashes. Each link is the SHA-256 of a JSON text that anyone can recompute from an exported archive.
-- search_path is fixed when the function is created: a trigger must find these tables whoever fires it.
-- ---------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rem_sha256(p text) RETURNS text LANGUAGE sql IMMUTABLE
AS $$ SELECT encode(sha256(convert_to(p, 'UTF8')), 'hex') $$;

CREATE OR REPLACE FUNCTION rem_utc(p timestamptz) RETURNS text LANGUAGE sql STABLE
AS $$ SELECT to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') $$;

CREATE OR REPLACE FUNCTION rem_audit_content(l fiscal_audit_log) RETURNS text LANGUAGE sql STABLE SET search_path FROM CURRENT
AS $$ SELECT jsonb_build_array(l.company_id, l.sequence, rem_utc(l.occurred_at), l.event, l.actor_id, l.actor_name, l.actor_role,
                               l.entity_type, l.entity_id, l.entity_label, l.before, l.after, l.previous_hash)::text $$;

CREATE OR REPLACE FUNCTION rem_closing_content(c fiscal_closings) RETURNS text LANGUAGE sql STABLE SET search_path FROM CURRENT
AS $$ SELECT jsonb_build_array(c.id, c.company_id, c.sequence, c.kind, to_char(c.period_start, 'YYYY-MM-DD'), to_char(c.period_end, 'YYYY-MM-DD'),
                               c.time_zone, rem_utc(c.closed_at), c.closed_by, c.final, c.invoice_count, c.invoice_to,
                               c.credit_note_count, c.credit_note_to, c.totals, c.previous_hash)::text $$;

-- Everything an issued document must keep for ever. The columns are listed one by one: a column added later
-- does not change the fingerprint of older documents.
CREATE OR REPLACE FUNCTION rem_invoice_content(p_id uuid) RETURNS text LANGUAGE sql STABLE SET search_path FROM CURRENT
AS $$
  SELECT jsonb_build_array(d.id, d.company_id, d.type, d.number, d.invoice_number, to_char(d.invoice_date, 'YYYY-MM-DD'),
           rem_utc(d.invoice_issued_at), d.currency, d.prices_include_vat, d.vat_liable, d.net_amount, d.vat_amount, d.total_amount,
           d.vat_breakdown, d.issuer_snapshot, d.customer_snapshot,
           (SELECT jsonb_agg(jsonb_build_array(i.id, i.product_id, i.product_name, i.quantity, i.unit_price, i.total_price,
                                               i.vat_rate, i.net_amount, i.vat_amount, i.gross_amount) ORDER BY i.id)
              FROM document_items i WHERE i.document_id = d.id))::text
    FROM documents d WHERE d.id = p_id
$$;
CREATE OR REPLACE FUNCTION rem_invoice_digest(p_id uuid) RETURNS text LANGUAGE sql STABLE SET search_path FROM CURRENT
AS $$ SELECT rem_sha256(rem_invoice_content(p_id)) $$;

CREATE OR REPLACE FUNCTION rem_credit_note_content(p_id uuid) RETURNS text LANGUAGE sql STABLE SET search_path FROM CURRENT
AS $$
  SELECT jsonb_build_array(n.id, n.company_id, n.document_id, n.sequence, n.number, to_char(n.credit_date, 'YYYY-MM-DD'),
           rem_utc(n.issued_at), n.invoice_number, to_char(n.invoice_date, 'YYYY-MM-DD'), n.reason, n.restocked, n.currency,
           n.prices_include_vat, n.vat_liable, n.net_amount, n.vat_amount, n.gross_amount, n.vat_breakdown, n.issuer_snapshot,
           n.customer_snapshot, n.created_by,
           (SELECT jsonb_agg(jsonb_build_array(i.id, i.document_item_id, i.position, i.product_name, i.quantity, i.vat_rate,
                                               i.net_amount, i.vat_amount, i.gross_amount) ORDER BY i.id)
              FROM credit_note_items i WHERE i.credit_note_id = n.id))::text
    FROM credit_notes n WHERE n.id = p_id
$$;
CREATE OR REPLACE FUNCTION rem_credit_note_digest(p_id uuid) RETURNS text LANGUAGE sql STABLE SET search_path FROM CURRENT
AS $$ SELECT rem_sha256(rem_credit_note_content(p_id)) $$;

-- ---------------------------------------------------------------------------------------------------------
-- Writing the log. Triggers do it, so no path can forget it: till, back office, mobile sync, older code
-- still running, a statement typed by hand. The application only says who acts (rem.actor_*, see transaction.ts).
-- ---------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rem_audit_append(p_company uuid, p_event text, p_type text, p_id text, p_label text, p_before jsonb, p_after jsonb)
RETURNS void LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  head fiscal_audit_heads;
  entry fiscal_audit_log;
BEGIN
  SELECT * INTO head FROM fiscal_audit_heads WHERE company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO fiscal_audit_heads (company_id) VALUES (p_company) ON CONFLICT DO NOTHING;
    SELECT * INTO head FROM fiscal_audit_heads WHERE company_id = p_company FOR UPDATE;
  END IF;
  -- A sale still running when its company closes stops here, and is undone as a whole.
  IF head.closed AND p_event <> 'ARCHIVE_EXPORTED' THEN
    RAISE EXCEPTION 'REM: company % is closed', p_company USING ERRCODE = 'RF002';
  END IF;

  entry.company_id := p_company;
  entry.sequence := head.last_sequence + 1;
  entry.occurred_at := clock_timestamp(); -- read after the lock, so dates follow the sequence
  entry.event := p_event;
  entry.actor_id := NULLIF(current_setting('rem.actor_id', true), '');
  entry.actor_name := NULLIF(current_setting('rem.actor_name', true), '');
  entry.actor_role := NULLIF(current_setting('rem.actor_role', true), '');
  entry.entity_type := p_type;
  entry.entity_id := p_id;
  entry.entity_label := p_label;
  entry.before := p_before;
  entry.after := p_after;
  entry.previous_hash := head.last_hash;
  entry.hash := rem_sha256(rem_audit_content(entry));
  INSERT INTO fiscal_audit_log SELECT entry.*;
  UPDATE fiscal_audit_heads SET last_sequence = entry.sequence, last_hash = entry.hash WHERE company_id = p_company;
END $$;

CREATE OR REPLACE FUNCTION rem_log_invoice(p_id uuid, p_event text) RETURNS void LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE d documents;
BEGIN
  SELECT * INTO d FROM documents WHERE id = p_id;
  PERFORM rem_audit_append(d.company_id, p_event, 'INVOICE', d.id::text, d.invoice_number, NULL, jsonb_build_object(
    'number', d.invoice_number, 'date', to_char(d.invoice_date, 'YYYY-MM-DD'), 'status', d.status, 'currency', d.currency,
    'net', d.net_amount::text, 'vat', d.vat_amount::text, 'gross', d.total_amount::text, 'digest', rem_invoice_digest(d.id)));
END $$;

CREATE OR REPLACE FUNCTION rem_log_credit_note(p_id uuid, p_event text) RETURNS void LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE n credit_notes;
BEGIN
  SELECT * INTO n FROM credit_notes WHERE id = p_id;
  PERFORM rem_audit_append(n.company_id, p_event, 'CREDIT_NOTE', n.id::text, n.number, NULL, jsonb_build_object(
    'number', n.number, 'date', to_char(n.credit_date, 'YYYY-MM-DD'), 'invoice_number', n.invoice_number, 'reason', n.reason, 'currency', n.currency,
    'net', n.net_amount::text, 'vat', n.vat_amount::text, 'gross', n.gross_amount::text, 'digest', rem_credit_note_digest(n.id)));
END $$;

CREATE OR REPLACE FUNCTION rem_audit_documents() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.invoice_number IS NOT NULL THEN
    IF OLD.invoice_number IS NULL THEN
      PERFORM rem_log_invoice(NEW.id, 'INVOICE_ISSUED');
    ELSIF NEW.status = 'PAID' AND OLD.status <> 'PAID' THEN
      PERFORM rem_audit_append(NEW.company_id, 'INVOICE_PAID', 'INVOICE', NEW.id::text, NEW.invoice_number,
        jsonb_build_object('status', OLD.status),
        jsonb_build_object('status', NEW.status, 'currency', NEW.currency, 'amount', (NEW.total_amount
          - (SELECT COALESCE(SUM(n.gross_amount), 0) FROM credit_notes n WHERE n.document_id = NEW.id))::text));
    END IF;
    RETURN NULL;
  END IF;
  -- Sales recorded without an invoice are not frozen, but what happens to them once recorded leaves a trace.
  IF NEW.type = 'QUOTE' OR upper(NEW.type) LIKE '%RESTOCK%' THEN RETURN NULL; END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND 'CANCELLED' IN (OLD.status, NEW.status) THEN
    PERFORM rem_audit_append(NEW.company_id, CASE WHEN NEW.status = 'CANCELLED' THEN 'SALE_CANCELLED' ELSE 'SALE_REOPENED' END,
      'SALE', NEW.id::text, NEW.number, jsonb_build_object('status', OLD.status), jsonb_build_object('status', NEW.status, 'total', NEW.total_amount::text));
  END IF;
  IF NEW.total_amount IS DISTINCT FROM OLD.total_amount AND OLD.status = 'PAID' THEN
    PERFORM rem_audit_append(NEW.company_id, 'SALE_CHANGED', 'SALE', NEW.id::text, NEW.number,
      jsonb_build_object('total', OLD.total_amount::text), jsonb_build_object('total', NEW.total_amount::text));
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION rem_audit_credit_notes() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  PERFORM rem_log_credit_note(NEW.id, 'CREDIT_NOTE_ISSUED');
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION rem_audit_companies() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE was jsonb; now_is jsonb;
BEGIN
  SELECT jsonb_object_agg(o.key, o.value), jsonb_object_agg(o.key, n.value) INTO was, now_is
    FROM jsonb_each(to_jsonb(OLD)) o JOIN jsonb_each(to_jsonb(NEW)) n USING (key)
   WHERE o.value IS DISTINCT FROM n.value
     AND (o.key IN ('name', 'country', 'currency', 'prices_include_vat') OR o.key LIKE 'legal\_%' OR o.key LIKE 'vat\_%');
  IF was IS NOT NULL THEN
    PERFORM rem_audit_append(NEW.id, 'SETTINGS_CHANGED', 'COMPANY', NEW.id::text, NEW.name, was, now_is);
  END IF;
  IF OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL THEN
    PERFORM rem_audit_append(NEW.id, 'COMPANY_CLOSED', 'COMPANY', NEW.id::text, NEW.name, NULL, jsonb_build_object(
      'invoices', (SELECT count(*) FROM documents WHERE company_id = NEW.id AND invoice_number IS NOT NULL),
      'credit_notes', (SELECT count(*) FROM credit_notes WHERE company_id = NEW.id),
      'closings', (SELECT count(*) FROM fiscal_closings WHERE company_id = NEW.id)));
    UPDATE fiscal_audit_heads SET closed = true WHERE company_id = NEW.id;
  ELSIF NEW.closed_at IS DISTINCT FROM OLD.closed_at THEN
    RAISE EXCEPTION 'REM: a closed company cannot be reopened' USING ERRCODE = 'RF002';
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION rem_audit_products() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  now_is jsonb := jsonb_build_object('name', NEW.name, 'selling_price', NEW.selling_price::text, 'currency', NEW.currency, 'vat_rate', NEW.vat_rate::text);
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM rem_audit_append(NEW.company_id, 'PRODUCT_CREATED', 'PRODUCT', NEW.id::text, NEW.name, NULL, now_is);
  ELSE
    PERFORM rem_audit_append(NEW.company_id, 'PRODUCT_CHANGED', 'PRODUCT', NEW.id::text, NEW.name,
      jsonb_build_object('name', OLD.name, 'selling_price', OLD.selling_price::text, 'currency', OLD.currency, 'vat_rate', OLD.vat_rate::text), now_is);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS rem_audit ON documents;
CREATE TRIGGER rem_audit AFTER UPDATE ON documents FOR EACH ROW
  WHEN (NEW.company_id IS NOT NULL AND (NEW.invoice_number IS DISTINCT FROM OLD.invoice_number OR NEW.status IS DISTINCT FROM OLD.status
        OR NEW.total_amount IS DISTINCT FROM OLD.total_amount))
  EXECUTE FUNCTION rem_audit_documents();

-- At the end of the transaction, when the lines of the credit note are there too.
DROP TRIGGER IF EXISTS rem_audit ON credit_notes;
CREATE CONSTRAINT TRIGGER rem_audit AFTER INSERT ON credit_notes DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION rem_audit_credit_notes();

DROP TRIGGER IF EXISTS rem_audit ON companies;
CREATE TRIGGER rem_audit AFTER UPDATE ON companies FOR EACH ROW EXECUTE FUNCTION rem_audit_companies();

DROP TRIGGER IF EXISTS rem_audit_new ON products;
CREATE TRIGGER rem_audit_new AFTER INSERT ON products FOR EACH ROW WHEN (NEW.company_id IS NOT NULL) EXECUTE FUNCTION rem_audit_products();
DROP TRIGGER IF EXISTS rem_audit ON products;
CREATE TRIGGER rem_audit AFTER UPDATE ON products FOR EACH ROW -- not for a stock movement
  WHEN (NEW.company_id IS NOT NULL AND (NEW.name, NEW.selling_price, NEW.currency, NEW.vat_rate) IS DISTINCT FROM (OLD.name, OLD.selling_price, OLD.currency, OLD.vat_rate))
  EXECUTE FUNCTION rem_audit_products();

-- ---------------------------------------------------------------------------------------------------------
-- Closings: number, chain and log entry of each one.
-- ---------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rem_chain_closing() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE last fiscal_closings;
BEGIN
  SELECT * INTO last FROM fiscal_closings WHERE company_id = NEW.company_id ORDER BY sequence DESC LIMIT 1;
  NEW.sequence := COALESCE(last.sequence, 0) + 1;
  NEW.previous_hash := COALESCE(last.hash, repeat('0', 64));
  NEW.hash := rem_sha256(rem_closing_content(NEW));
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION rem_audit_closings() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  PERFORM rem_audit_append(NEW.company_id, 'CLOSING_CREATED', 'CLOSING', NEW.id::text,
    NEW.kind || ' ' || to_char(NEW.period_start, 'YYYY-MM-DD'), NULL,
    jsonb_build_object('sequence', NEW.sequence, 'kind', NEW.kind, 'period_start', to_char(NEW.period_start, 'YYYY-MM-DD'),
                       'period_end', to_char(NEW.period_end, 'YYYY-MM-DD'), 'hash', NEW.hash));
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS rem_chain ON fiscal_closings;
CREATE TRIGGER rem_chain BEFORE INSERT ON fiscal_closings FOR EACH ROW EXECUTE FUNCTION rem_chain_closing();
DROP TRIGGER IF EXISTS rem_audit ON fiscal_closings;
CREATE TRIGGER rem_audit AFTER INSERT ON fiscal_closings FOR EACH ROW EXECUTE FUNCTION rem_audit_closings();

-- ---------------------------------------------------------------------------------------------------------
-- Frozen records.
-- ---------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rem_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'REM: % on % is not allowed, these records are kept', TG_OP, TG_TABLE_NAME USING ERRCODE = 'RF001';
END $$;

-- Reserved DGI columns: empty, then written once.
CREATE OR REPLACE FUNCTION rem_only_once(p_old jsonb, p_new jsonb, VARIADIC p_keys text[]) RETURNS boolean LANGUAGE sql IMMUTABLE
AS $$ SELECT bool_and(COALESCE(p_old->k, 'null') = 'null' OR p_old->k = p_new->k) FROM unnest(p_keys) k $$;

-- An issued invoice: only its payment, and the link to a customer or reseller record that no longer exists.
CREATE OR REPLACE FUNCTION rem_freeze_documents() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  free CONSTANT text[] := ARRAY['status', 'updated_at', 'reseller_id', 'client_id', 'fiscal_device_data', 'invoice_type_code'];
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  IF (n - free) IS DISTINCT FROM (o - free)
     OR (NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status IN ('DRAFT', 'SENT') AND NEW.status = 'PAID'))
     OR (NEW.reseller_id IS DISTINCT FROM OLD.reseller_id AND NEW.reseller_id IS NOT NULL)
     OR (NEW.client_id IS DISTINCT FROM OLD.client_id AND NEW.client_id IS NOT NULL)
     OR NOT rem_only_once(o, n, 'fiscal_device_data', 'invoice_type_code') THEN
    RAISE EXCEPTION 'REM: invoice % is issued and cannot change', OLD.invoice_number USING ERRCODE = 'RF001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS rem_freeze ON documents;
CREATE TRIGGER rem_freeze BEFORE UPDATE ON documents FOR EACH ROW WHEN (OLD.invoice_number IS NOT NULL) EXECUTE FUNCTION rem_freeze_documents();

CREATE OR REPLACE FUNCTION rem_freeze_document_items() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
BEGIN
  IF EXISTS (SELECT 1 FROM documents d WHERE d.id IN ((o->>'document_id')::uuid, (n->>'document_id')::uuid) AND d.invoice_number IS NOT NULL)
     AND NOT (TG_OP = 'UPDATE' AND (n - 'tax_group') = (o - 'tax_group') AND rem_only_once(o, n, 'tax_group')) THEN
    RAISE EXCEPTION 'REM: the lines of an issued invoice cannot change' USING ERRCODE = 'RF001';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS rem_freeze ON document_items;
CREATE TRIGGER rem_freeze BEFORE INSERT OR UPDATE ON document_items FOR EACH ROW EXECUTE FUNCTION rem_freeze_document_items();

CREATE OR REPLACE FUNCTION rem_freeze_credit_notes() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE free CONSTANT text[] := ARRAY['fiscal_device_data', 'invoice_type_code'];
BEGIN
  IF (to_jsonb(NEW) - free) IS DISTINCT FROM (to_jsonb(OLD) - free) OR NOT rem_only_once(to_jsonb(OLD), to_jsonb(NEW), 'fiscal_device_data', 'invoice_type_code') THEN
    RAISE EXCEPTION 'REM: credit note % is issued and cannot change', OLD.number USING ERRCODE = 'RF001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS rem_freeze ON credit_notes;
CREATE TRIGGER rem_freeze BEFORE UPDATE ON credit_notes FOR EACH ROW EXECUTE FUNCTION rem_freeze_credit_notes();

CREATE OR REPLACE FUNCTION rem_freeze_credit_note_items() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Lines are written in the transaction that issues the credit note, never later.
    IF EXISTS (SELECT 1 FROM credit_notes n WHERE n.id = NEW.credit_note_id AND n.issued_at >= transaction_timestamp()) THEN RETURN NEW; END IF;
  ELSIF (to_jsonb(NEW) - 'tax_group') = (to_jsonb(OLD) - 'tax_group') AND rem_only_once(to_jsonb(OLD), to_jsonb(NEW), 'tax_group') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'REM: the lines of a credit note cannot change' USING ERRCODE = 'RF001';
END $$;
DROP TRIGGER IF EXISTS rem_freeze ON credit_note_items;
CREATE TRIGGER rem_freeze BEFORE INSERT OR UPDATE ON credit_note_items FOR EACH ROW EXECUTE FUNCTION rem_freeze_credit_note_items();

-- Numbers only go up, one by one.
CREATE OR REPLACE FUNCTION rem_freeze_counter() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.company_id <> OLD.company_id OR NEW.last_number <> OLD.last_number + 1 THEN
    RAISE EXCEPTION 'REM: a number is never skipped nor used twice' USING ERRCODE = 'RF001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS rem_freeze ON company_invoice_counters;
CREATE TRIGGER rem_freeze BEFORE UPDATE ON company_invoice_counters FOR EACH ROW EXECUTE FUNCTION rem_freeze_counter();
DROP TRIGGER IF EXISTS rem_freeze ON company_credit_note_counters;
CREATE TRIGGER rem_freeze BEFORE UPDATE ON company_credit_note_counters FOR EACH ROW EXECUTE FUNCTION rem_freeze_counter();

-- The log and the closings are append-only from the start: no older code writes them.
DROP TRIGGER IF EXISTS rem_refuse ON fiscal_audit_log;
CREATE TRIGGER rem_refuse BEFORE UPDATE OR DELETE OR TRUNCATE ON fiscal_audit_log FOR EACH STATEMENT EXECUTE FUNCTION rem_refuse();
DROP TRIGGER IF EXISTS rem_refuse ON fiscal_closings;
CREATE TRIGGER rem_refuse BEFORE UPDATE OR DELETE OR TRUNCATE ON fiscal_closings FOR EACH STATEMENT EXECUTE FUNCTION rem_refuse();
DROP TRIGGER IF EXISTS rem_refuse ON fiscal_audit_heads;
CREATE TRIGGER rem_refuse BEFORE DELETE OR TRUNCATE ON fiscal_audit_heads FOR EACH STATEMENT EXECUTE FUNCTION rem_refuse();

-- ---------------------------------------------------------------------------------------------------------
-- Check of everything a company keeps. No row: nothing was changed, removed or added behind REM's back.
-- ---------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rem_verify_fiscal_records(p_company uuid)
RETURNS TABLE (area text, reference text, problem text) LANGUAGE sql STABLE SET search_path FROM CURRENT AS $$
  WITH zero AS (SELECT repeat('0', 64) AS hash),
  entries AS (
    SELECT l.sequence, l.previous_hash, l.hash, rem_sha256(rem_audit_content(l)) AS expected,
           COALESCE(lag(l.sequence) OVER w, 0) AS last_sequence, COALESCE(lag(l.hash) OVER w, (SELECT hash FROM zero)) AS last_hash
      FROM fiscal_audit_log l WHERE l.company_id = p_company WINDOW w AS (ORDER BY l.sequence)),
  closings AS (
    SELECT c.id, c.sequence, c.previous_hash, c.hash, rem_sha256(rem_closing_content(c)) AS expected,
           COALESCE(lag(c.sequence) OVER w, 0) AS last_sequence, COALESCE(lag(c.hash) OVER w, (SELECT hash FROM zero)) AS last_hash
      FROM fiscal_closings c WHERE c.company_id = p_company WINDOW w AS (ORDER BY c.sequence)),
  logged AS (
    SELECT l.event, l.entity_type, l.entity_id, l.entity_label, l.after FROM fiscal_audit_log l
     WHERE l.company_id = p_company AND l.event IN ('INVOICE_ISSUED', 'INVOICE_BASELINE', 'CREDIT_NOTE_ISSUED', 'CREDIT_NOTE_BASELINE', 'CLOSING_CREATED'))
  SELECT 'LOG', sequence::text, CASE WHEN sequence <> last_sequence + 1 THEN 'MISSING_BEFORE' WHEN hash <> expected THEN 'ALTERED' ELSE 'BROKEN_CHAIN' END
    FROM entries WHERE sequence <> last_sequence + 1 OR hash <> expected OR previous_hash <> last_hash
  UNION ALL
  SELECT 'LOG', h.last_sequence::text, 'MISSING_AT_END' FROM fiscal_audit_heads h
   WHERE h.company_id = p_company
     AND (h.last_sequence <> COALESCE((SELECT max(sequence) FROM entries), 0)
          OR h.last_hash::text <> COALESCE((SELECT e.hash::text FROM entries e ORDER BY e.sequence DESC LIMIT 1), (SELECT hash FROM zero)))
  UNION ALL
  SELECT 'LOG', '0', 'MISSING_AT_END' WHERE NOT EXISTS (SELECT 1 FROM fiscal_audit_heads WHERE company_id = p_company) AND EXISTS (SELECT 1 FROM entries)
  UNION ALL
  SELECT 'CLOSING', sequence::text, CASE WHEN sequence <> last_sequence + 1 THEN 'MISSING_BEFORE' WHEN hash <> expected THEN 'ALTERED' ELSE 'BROKEN_CHAIN' END
    FROM closings WHERE sequence <> last_sequence + 1 OR hash <> expected OR previous_hash <> last_hash
  UNION ALL
  SELECT 'CLOSING', g.entity_label, CASE WHEN c.id IS NULL THEN 'MISSING' ELSE 'ALTERED' END
    FROM logged g LEFT JOIN closings c ON c.id::text = g.entity_id
   WHERE g.entity_type = 'CLOSING' AND g.after->>'hash' IS DISTINCT FROM c.hash::text
  UNION ALL
  SELECT 'CLOSING', c.sequence::text, 'UNLOGGED' FROM closings c WHERE NOT EXISTS (SELECT 1 FROM logged g WHERE g.entity_type = 'CLOSING' AND g.entity_id = c.id::text)
  UNION ALL
  SELECT 'INVOICE', g.entity_label, CASE WHEN d.id IS NULL THEN 'MISSING' ELSE 'ALTERED' END
    FROM logged g LEFT JOIN documents d ON d.id = g.entity_id::uuid AND d.company_id = p_company
   WHERE g.entity_type = 'INVOICE' AND g.after->>'digest' IS DISTINCT FROM rem_invoice_digest(d.id)
  UNION ALL
  SELECT 'INVOICE', d.invoice_number, 'UNLOGGED' FROM documents d
   WHERE d.company_id = p_company AND d.invoice_number IS NOT NULL AND NOT EXISTS (SELECT 1 FROM logged g WHERE g.entity_type = 'INVOICE' AND g.entity_id = d.id::text)
  UNION ALL
  SELECT 'CREDIT_NOTE', g.entity_label, CASE WHEN n.id IS NULL THEN 'MISSING' ELSE 'ALTERED' END
    FROM logged g LEFT JOIN credit_notes n ON n.id = g.entity_id::uuid AND n.company_id = p_company
   WHERE g.entity_type = 'CREDIT_NOTE' AND g.after->>'digest' IS DISTINCT FROM rem_credit_note_digest(n.id)
  UNION ALL
  SELECT 'CREDIT_NOTE', n.number, 'UNLOGGED' FROM credit_notes n
   WHERE n.company_id = p_company AND NOT EXISTS (SELECT 1 FROM logged g WHERE g.entity_type = 'CREDIT_NOTE' AND g.entity_id = n.id::text)
  UNION ALL
  SELECT 'INVOICE', 'F', 'NUMBER_GAP'
   WHERE (SELECT count(*) FROM documents WHERE company_id = p_company AND invoice_number IS NOT NULL)
         <> COALESCE((SELECT last_number FROM company_invoice_counters WHERE company_id = p_company), 0)
  UNION ALL
  SELECT 'CREDIT_NOTE', 'A', 'NUMBER_GAP'
   WHERE (SELECT count(*) FROM credit_notes WHERE company_id = p_company)
         <> COALESCE((SELECT last_number FROM company_credit_note_counters WHERE company_id = p_company), 0)
$$;

-- ---------------------------------------------------------------------------------------------------------
-- Documents issued before the log existed. Tables are locked by the triggers above until COMMIT: none can slip through.
-- ---------------------------------------------------------------------------------------------------------
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT d.id FROM documents d
            WHERE d.invoice_number IS NOT NULL AND d.company_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM fiscal_audit_log l WHERE l.company_id = d.company_id AND l.entity_id = d.id::text AND l.event IN ('INVOICE_ISSUED', 'INVOICE_BASELINE'))
            ORDER BY d.company_id, d.invoice_issued_at, d.invoice_number LOOP
    PERFORM rem_log_invoice(r.id, 'INVOICE_BASELINE');
  END LOOP;
  FOR r IN SELECT n.id FROM credit_notes n
            WHERE NOT EXISTS (SELECT 1 FROM fiscal_audit_log l WHERE l.company_id = n.company_id AND l.entity_id = n.id::text AND l.event IN ('CREDIT_NOTE_ISSUED', 'CREDIT_NOTE_BASELINE'))
            ORDER BY n.company_id, n.sequence LOOP
    PERFORM rem_log_credit_note(r.id, 'CREDIT_NOTE_BASELINE');
  END LOOP;
END $$;

COMMIT;
