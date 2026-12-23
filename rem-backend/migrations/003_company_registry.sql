-- 003 — Registre officiel des entreprises : suggestions de noms à la création d'une entreprise.
-- Belgique : BCE/KBO Open Data (SPF Économie). RDC : sources publiques en attente d'un flux officiel.
-- Voir docs/COMPANY-REGISTRY.md.
-- Additive only and re-runnable: the backend already in production keeps working after it runs.
-- Numbered 003 because PR #7 (finance credits) adds 002_finance_credits.sql.

BEGIN;

-- Trigram search (accent-insensitive matching is done by storing an already normalized name).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS company_registry (
  id                bigserial PRIMARY KEY,
  country           char(2)      NOT NULL,            -- ISO 3166-1 alpha-2: BE, CD
  source            varchar(20)  NOT NULL,            -- KBO, DGI-SFE, …
  registry_id       varchar(40)  NOT NULL,            -- n° d'entreprise BCE, NIF, RCCM…
  name              text         NOT NULL,            -- dénomination principale, telle que publiée
  -- Nom principal + autres dénominations (abréviation, nom commercial), en minuscules,
  -- sans accents ni ponctuation (voir src/services/company-registry/normalize.ts).
  -- COLLATE "C": byte order, so the B-tree below serves both LIKE 'abc%' and ORDER BY name_norm.
  name_norm         text COLLATE "C" NOT NULL,
  alt_names         text[],
  legal_form        varchar(80),
  city              varchar(120),
  postal_code       varchar(20),
  status            varchar(20),
  started_on        date,
  source_updated_at date,                             -- date de mise à jour de la source (mention exigée par la licence BCE)
  imported_at       timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (country, source, registry_id)
);

-- "Contains / looks like" search.
CREATE INDEX IF NOT EXISTS company_registry_name_trgm_idx
  ON company_registry USING gin (name_norm gin_trgm_ops);
-- "Starts with" search, per country (prefix matches are ranked first), read in index order.
CREATE INDEX IF NOT EXISTS company_registry_country_name_idx
  ON company_registry (country, name_norm);

-- The registry number a company picked from the suggestions when it signed up (optional).
ALTER TABLE companies ADD COLUMN IF NOT EXISTS registry_id varchar(40);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS registry_source varchar(20);

COMMIT;
