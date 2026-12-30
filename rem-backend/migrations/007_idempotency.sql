-- 007: protection against requests sent twice (slow or cut network, double click).
-- Additive only and re-runnable. Apply it BEFORE the new backend is deployed.
-- The old table idempotency_keys (key alone as primary key, shared by all companies) is left in place:
-- nothing was ever saved in it, and the new code no longer uses it.
-- Independent of 002, 003 and 006.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- A key belongs to one company and one kind of request. The row is written in the same transaction as the
-- sale it protects: both exist, or neither does.
CREATE TABLE IF NOT EXISTS idempotency_requests (
  company_id      uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  route           varchar(60) NOT NULL,
  key             varchar(100) NOT NULL,
  request_hash    char(64) NOT NULL,        -- SHA-256 of the author and the content; the content is not kept
  response_status smallint,
  response_body   jsonb,                    -- document id, number, total or the new product; no secret, no customer data
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, route, key)
);
CREATE INDEX IF NOT EXISTS idempotency_requests_created_idx ON idempotency_requests (created_at);

COMMIT;
