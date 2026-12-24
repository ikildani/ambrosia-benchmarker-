-- 217: the scorecard's audit metrics count evidence-checked audits only (Dec 24 2026).
--
-- Why: on Dec 24 2026 the owner did a quick keypress pass over the audit queue (24 programs,
-- 1-2 s each, every row marked correct). An evidence-checked re-audit of the same queue
-- (reviewer 'claude-review (requested by ikildani)', each owner / availability call checked
-- against the deals ledger and the cited primary sources) found several of those rows wrong
-- (batoclimab, ribupatide, safusidenib, briquilimab, SPY001/SPY003, ...). Counting both sets
-- would have lifted the scorecard ~5 points on numbers known to be wrong. The owner chose
-- (Dec 24 2026): count only the evidence-checked audits; quick-pass rows stay stored, unused.
--
-- The metric is relabeled in lib/radar/qa/scorecard.ts ("independent audit, cited evidence").
--
-- Change: the audits CTE of radar_qa_scorecard_stats() gains `AND reviewer LIKE 'claude-review%'`.
-- Patched in place (string replace on the live definition) so the rest of the function, last
-- replaced by 209b, is untouched; fails loudly if the expected text is not there.

DO $mig$
DECLARE
  v_def text := pg_get_functiondef('public.radar_qa_scorecard_stats()'::regprocedure);
  v_old text := $q$WHERE field IN ('owner', 'availability', 'duplicate') AND reviewed_at >= now() - interval '60 days' AND agrees IS NOT NULL$q$;
  v_new text := $q$WHERE field IN ('owner', 'availability', 'duplicate') AND reviewed_at >= now() - interval '60 days' AND agrees IS NOT NULL
      AND reviewer LIKE 'claude-review%'$q$;
BEGIN
  IF position(v_new IN v_def) > 0 THEN
    RAISE NOTICE '217 already applied';
    RETURN;
  END IF;
  IF position(v_old IN v_def) = 0 THEN
    RAISE EXCEPTION '217: audits filter text not found in radar_qa_scorecard_stats()';
  END IF;
  EXECUTE replace(v_def, v_old, v_new);
END
$mig$;
