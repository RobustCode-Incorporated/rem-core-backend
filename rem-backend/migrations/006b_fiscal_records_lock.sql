-- 006b: an issued invoice, a credit note and the company that owns them can no longer be deleted.
-- Applied AFTER the backend that closes a company instead of deleting it is live EVERYWHERE (Vercel and any
-- fallback host). Applied too early, nothing is lost, but the older code answers "La suppression a échoué"
-- to a company that has invoices. It needs 006. Re-runnable.
-- To go back to the older code: DROP TRIGGER rem_keep on the seven tables below.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS rem_keep ON documents;
CREATE TRIGGER rem_keep BEFORE DELETE ON documents FOR EACH ROW WHEN (OLD.invoice_number IS NOT NULL) EXECUTE FUNCTION rem_refuse();
DROP TRIGGER IF EXISTS rem_keep ON document_items;
CREATE TRIGGER rem_keep BEFORE DELETE ON document_items FOR EACH ROW EXECUTE FUNCTION rem_freeze_document_items();
DROP TRIGGER IF EXISTS rem_keep ON credit_notes;
CREATE TRIGGER rem_keep BEFORE DELETE ON credit_notes FOR EACH ROW EXECUTE FUNCTION rem_refuse();
DROP TRIGGER IF EXISTS rem_keep ON credit_note_items;
CREATE TRIGGER rem_keep BEFORE DELETE ON credit_note_items FOR EACH ROW EXECUTE FUNCTION rem_refuse();
DROP TRIGGER IF EXISTS rem_keep ON company_invoice_counters;
CREATE TRIGGER rem_keep BEFORE DELETE ON company_invoice_counters FOR EACH ROW EXECUTE FUNCTION rem_refuse();
DROP TRIGGER IF EXISTS rem_keep ON company_credit_note_counters;
CREATE TRIGGER rem_keep BEFORE DELETE ON company_credit_note_counters FOR EACH ROW EXECUTE FUNCTION rem_refuse();

-- A logo printed on an issued invoice belongs to it.
DROP TRIGGER IF EXISTS rem_keep ON company_logos;
CREATE TRIGGER rem_keep BEFORE UPDATE OR DELETE ON company_logos FOR EACH ROW EXECUTE FUNCTION rem_refuse();

-- TRUNCATE skips row triggers.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['documents', 'document_items', 'credit_notes', 'credit_note_items', 'company_logos'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS rem_keep_all ON %I', t);
    EXECUTE format('CREATE TRIGGER rem_keep_all BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION rem_refuse()', t);
  END LOOP;
END $$;

COMMIT;
