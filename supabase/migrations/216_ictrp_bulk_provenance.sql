-- 216: WHO ICTRP weekly full export — provenance columns + import batches.
--
-- Why (Dec 24 2026): WHO ICTRP is granting Ambrosia Ventures the weekly full data
-- export under signed commercial-user terms. It reaches registries we cannot fetch
-- directly (ChiCTR, CTRI, ANZCTR, JPRN/UMIN, TCTR, LBCTR, ITMCTR, SLCTR, RPCEC, …).
-- scripts/ictrp-import.ts maps the export through the shared registry mapper
-- (lib/ingestion/registries/index.ts), so rows land in registry_trials and
-- company_trials exactly like a direct adapter fetch. Migration 108 said ICTRP is
-- never stored (non-commercial terms); that no longer holds under the signed terms.
--
-- WHO terms this schema serves:
--   (b) attribute the source as WHO ICTRP, keep data current, and clearly display the
--       date the data were processed by WHO ICTRP → data_source, source_register,
--       ictrp_processed_date on both tables; company_trials.source_url links the
--       original registry record (the export's web_address).
--   (d) no resale / standalone redistribution of the raw data → registry_trials stays
--       service-role only (RLS from 108); ictrp_import_batches likewise.
--   (e) no use of WHO's name/emblem beyond attribution → text attribution only, no logo.
--
-- data_source is NULL for rows fetched directly by our adapters. The mapper writes it on
-- every upsert, so a later direct fetch of a trial first loaded from ICTRP takes over
-- the row (same (registry, registry_id) / company_trials key) and its attribution.
--
-- Nothing here rewrites existing rows: ADD COLUMN without defaults is metadata-only.
-- Rollout: apply → merge → when the export arrives: dry run → review → import →
-- `npx tsx scripts/universe-coverage-backfill.ts index --apply` → percentiles cron.

BEGIN;

CREATE TABLE IF NOT EXISTS public.ictrp_import_batches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_name       text,
  -- Export_date carried by the rows (latest seen), and the WHO processed date used for
  -- attribution when a row has no Last_Refreshed_on.
  export_date     date,
  processed_date  date,
  status          text NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running', 'completed', 'completed_with_errors', 'failed')),
  rows_read       integer,
  counts          jsonb,
  errors          jsonb,
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz
);

COMMENT ON TABLE public.ictrp_import_batches IS
  'One row per WHO ICTRP export import (scripts/ictrp-import.ts): export/processed date and per-registry counts. Service role only.';

ALTER TABLE public.ictrp_import_batches ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access ictrp import batches" ON public.ictrp_import_batches;
CREATE POLICY "Service role full access ictrp import batches"
  ON public.ictrp_import_batches FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

ALTER TABLE public.registry_trials
  ADD COLUMN IF NOT EXISTS data_source          text,
  ADD COLUMN IF NOT EXISTS source_register      text,
  ADD COLUMN IF NOT EXISTS ictrp_processed_date date,
  ADD COLUMN IF NOT EXISTS ictrp_batch_id       uuid REFERENCES public.ictrp_import_batches(id) ON DELETE SET NULL;

ALTER TABLE public.company_trials
  ADD COLUMN IF NOT EXISTS source_url           text,
  ADD COLUMN IF NOT EXISTS data_source          text,
  ADD COLUMN IF NOT EXISTS source_register      text,
  ADD COLUMN IF NOT EXISTS ictrp_processed_date date,
  ADD COLUMN IF NOT EXISTS ictrp_batch_id       uuid REFERENCES public.ictrp_import_batches(id) ON DELETE SET NULL;

-- Only one value today; NULL = fetched directly by our own adapter / CT.gov sweep.
-- The new columns are all NULL, so validation is one quick scan per table.
ALTER TABLE public.registry_trials DROP CONSTRAINT IF EXISTS registry_trials_data_source_check;
ALTER TABLE public.registry_trials
  ADD CONSTRAINT registry_trials_data_source_check CHECK (data_source IS NULL OR data_source IN ('ictrp'));

ALTER TABLE public.company_trials DROP CONSTRAINT IF EXISTS company_trials_data_source_check;
ALTER TABLE public.company_trials
  ADD CONSTRAINT company_trials_data_source_check CHECK (data_source IS NULL OR data_source IN ('ictrp'));

-- Attribution must carry a processed date.
ALTER TABLE public.registry_trials DROP CONSTRAINT IF EXISTS registry_trials_ictrp_attribution;
ALTER TABLE public.registry_trials
  ADD CONSTRAINT registry_trials_ictrp_attribution CHECK (data_source IS DISTINCT FROM 'ictrp' OR ictrp_processed_date IS NOT NULL);

ALTER TABLE public.company_trials DROP CONSTRAINT IF EXISTS company_trials_ictrp_attribution;
ALTER TABLE public.company_trials
  ADD CONSTRAINT company_trials_ictrp_attribution CHECK (data_source IS DISTINCT FROM 'ictrp' OR ictrp_processed_date IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_registry_trials_ictrp
  ON public.registry_trials (registry, ictrp_processed_date)
  WHERE data_source = 'ictrp';

COMMENT ON COLUMN public.registry_trials.data_source IS
  'NULL = fetched from the registry by our adapter; ''ictrp'' = loaded from the WHO ICTRP weekly export (attribution required, see migration 216).';
COMMENT ON COLUMN public.registry_trials.ictrp_processed_date IS
  'Date the record was processed by WHO ICTRP (Last_Refreshed_on, else the export date). Displayed with the WHO ICTRP attribution.';
COMMENT ON COLUMN public.company_trials.source_url IS
  'Public page of the registry record (direct adapters and WHO ICTRP web_address). NULL for CT.gov rows (link built from nct_id).';
COMMENT ON COLUMN public.company_trials.data_source IS
  'NULL = CT.gov sweep or a direct registry adapter; ''ictrp'' = WHO ICTRP weekly export (show "Source: WHO ICTRP (processed <date>)").';

COMMENT ON TABLE public.registry_trials IS
  'Raw store for trials from non-ClinicalTrials.gov registries, fetched directly (data_source NULL) or from the WHO ICTRP weekly export (data_source = ''ictrp'', migration 216). One row per (registry, registry_id); mapped into company_trials by lib/ingestion/registries/index.ts. Service role only; never exported in bulk.';

COMMIT;
