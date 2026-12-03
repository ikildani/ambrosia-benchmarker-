-- 209b: same definition as 209, rewritten in plpgsql (applied to prod Dec 3 2026 02:50 UTC).
-- The 209 SQL body nested two calls to company_signal_covered_own inside a non-inlined SQL function,
-- which re-planned the inner function on every row (5.8 s per 1,500 companies vs 0.08 s) and pushed
-- radar_qa_scorecard_stats past its 120 s statement timeout. plpgsql caches the plans and
-- short-circuits. Verified identical on 3,000 companies (0 mismatches).
CREATE OR REPLACE FUNCTION public.company_signal_covered(p_company_id uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE
AS $$
DECLARE m uuid;
BEGIN
  IF public.company_signal_covered_own(p_company_id) THEN RETURN true; END IF;
  SELECT c.merged_into INTO m FROM public.companies c
   WHERE c.id = p_company_id AND c.merged_into IS NOT NULL AND c.merged_into <> c.id;
  IF m IS NULL THEN RETURN false; END IF;
  RETURN public.company_signal_covered_own(m);
END $$;
COMMENT ON FUNCTION public.company_signal_covered(uuid) IS
  'Scorecard company_signal_coverage definition (migrations 198, 207, 209, 209b plpgsql): company_signal_covered_own(company), or, for a merged row (companies.merged_into), company_signal_covered_own(the row it was merged into). Mirrored in lib/ingestion/signal-coverage.ts for dry runs.';
