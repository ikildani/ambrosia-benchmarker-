-- 200: honest forward test (out-of-sample ranking of programs that were then licensed).
--
-- Nov 30 2026 the scorecard read forward_n = 0 next to forward_linked_programs_180d = 67. The deal
-- ledger was already in use (migration 196); the zero was real, for three reasons, and the 196 query
-- also had three measurement faults this migration fixes.
--
-- Why zero: (1) snapshots with a logit start 2026-09-26 and the target must be scored at least 14 days
-- before the deal, so only deals announced on or after 2026-10-10 can count; (2) the deals table
-- holds very few licensing deals since then (2-3 per week, most of them 'flagged' or 'pending',
-- against ~10-15 per week before September 28); (3) the two verified, linked licensing deals in that
-- window (RECCE 327, Oct 22; RC298, Nov 12) are programs that entered the universe only after the
-- deal (Nov 26 and Nov 28): a coverage gap, not a ranking result.
--
-- Faults fixed:
--   a. Population. 196 ranked the target against a single day's snapshots of all industry rows.
--      The scoring queue rotates: one day holds ~25k of ~120k industry rows and ~10k of ~40k feed
--      rows, so that was a different random slice every day and mostly not the feed. Now: each feed
--      program's latest snapshot in the 7 days up to the target's day (~86 % of the feed).
--   b. Model version. Logits of different model versions are not comparable; the cross-section is
--      now restricted to the target snapshot's model version.
--   c. Survivorship. A program that was in the universe before the embargo date but never scored
--      was silently dropped; it now counts as a miss. Programs that entered the universe after the
--      embargo date are reported (forward_new_to_universe_n) and excluded from the ranking share.
-- Alignment: deal types are the model's label set (license, option, collaboration, acquisition,
-- co_development; lib/radar/backtest/labels.ts) and the window is 365 days (the label horizon is
-- 12 months), so the measure fills as deals arrive instead of rolling off at 180 days.
--
-- Measured on apply day: forward_n 0 (2 eligible deal-programs, both new to the universe), so the
-- metric stays unmeasured until 20 deal-programs qualify. Nothing here can make it look better than
-- it is: an unscored-but-present program is a miss.
--
-- New keys: forward_scored_n, forward_unscored_n, forward_new_to_universe_n,
-- forward_median_frac_above, forward_linked_programs_365d (replaces forward_linked_programs_180d),
-- forward_before_window_n.

CREATE OR REPLACE FUNCTION public.radar_qa_scorecard_stats()
 RETURNS jsonb
 LANGUAGE plpgsql
 SET statement_timeout TO '120s'
AS $function$
DECLARE
  v_out jsonb;
  v_signal_cos integer := 0;
  v_feed_cos integer := 0;
BEGIN
  -- The default feed: industry programs, one row per program, hidden ownership/phase states excluded.
  CREATE TEMP TABLE IF NOT EXISTS tmp_sc_feed ON COMMIT DROP AS
  SELECT a.id, a.company_id, coalesce(fc.family_id, a.company_id) AS family_key,
         a.drug_master_id, a.program_name, a.asset_name, a.ownership_status,
         a.partnership_basis, a.classification_status, a.therapeutic_area, a.originator_region,
         a.nct_ids, a.disclosure_url, a.score_rank
  FROM public.clinical_assets a
  LEFT JOIN public.companies fc ON fc.id = a.company_id
  WHERE a.program_primary AND a.owner_type = 'industry'
    AND a.phase NOT IN ('phase_4', 'not_applicable', 'unknown')
    AND a.ownership_status NOT IN ('comparator_or_background', 'marketed_other', 'duplicate_program', 'not_a_program');

  SELECT count(DISTINCT company_id) INTO v_feed_cos FROM tmp_sc_feed;

  -- migration 198 coverage definition
  SELECT count(DISTINCT f.company_id) FROM tmp_sc_feed f WHERE public.company_signal_covered(f.company_id)
  INTO v_signal_cos;

  WITH top1k AS (SELECT * FROM tmp_sc_feed ORDER BY score_rank DESC NULLS LAST, id DESC LIMIT 1000),
  top500 AS (SELECT * FROM top1k ORDER BY score_rank DESC NULLS LAST, id DESC LIMIT 500),
  bt AS (
    SELECT b.* FROM public.radar_score_backtests b
    JOIN public.radar_score_models m ON m.version = b.model_version AND m.is_active
    ORDER BY b.created_at DESC LIMIT 1
  ),
  deals12 AS (
    SELECT d.id FROM public.deals d
    WHERE coalesce(d.is_canonical, true) AND NOT coalesce(d.is_synthetic, false)
      -- Rejected / flagged deals are never linked (radar_link_deals); counting them capped recall (migration 196).
      AND lower(coalesce(d.verification_status, '')) NOT IN ('rejected', 'flagged')
      AND d.announced_date >= current_date - 365
      AND d.deal_type IN ('license', 'option', 'collaboration')
      -- Only deals that name a drug can link to a program (platform and undisclosed-target deals cannot).
      AND cardinality(public.radar_asset_identifiers(d.asset_name)) > 0
  ),
  -- Forward check (migration 200). Out-of-sample: every program a positive deal (the model's own
  -- label types, lib/radar/backtest/labels.ts POSITIVE_DEAL_TYPES) touched in the last 365 days,
  -- through the deal ledger or clinical_assets.deal_ids, whose embargo date (announced - 14 days)
  -- falls on or after the first scored day. Snapshots are only ever written for the day they are
  -- scored (upsert on asset_id + today), so a stored logit is the model's view at that time.
  fwd_first AS (SELECT min(snapshot_date) AS d FROM public.asset_signal_snapshots WHERE logit IS NOT NULL),
  fwd_deals AS (
    SELECT d.id, d.announced_date
    FROM public.deals d
    WHERE coalesce(d.is_canonical, true) AND NOT coalesce(d.is_synthetic, false)
      AND lower(coalesce(d.verification_status, '')) NOT IN ('rejected', 'flagged')
      AND d.announced_date >= current_date - 365
      AND d.deal_type IN ('license', 'option', 'collaboration', 'acquisition', 'co_development')
  ),
  -- deal_ids has no GIN index: unnest it once instead of one scan of clinical_assets per deal.
  fwd_links AS (
    SELECT d.id AS deal_id, d.announced_date, l.program_key
    FROM fwd_deals d JOIN public.radar_deal_program_links l ON l.deal_id = d.id
    UNION
    SELECT d.id, d.announced_date, x.program_key
    FROM fwd_deals d
    JOIN (SELECT a.program_key, unnest(a.deal_ids) AS deal_id FROM public.clinical_assets a
           WHERE a.program_key IS NOT NULL AND cardinality(a.deal_ids) > 0) x ON x.deal_id = d.id
  ),
  fwd_elig AS (
    SELECT f.*, f.announced_date - 14 AS embargo_date,
           (SELECT min(a.created_at)::date FROM public.clinical_assets a WHERE a.program_key = f.program_key) AS program_first_seen
    FROM fwd_links f
    WHERE f.announced_date - 14 >= (SELECT d FROM fwd_first)
  ),
  -- The program's best row on its latest scored day on or before the embargo date.
  fwd AS (
    SELECT e.deal_id, e.program_key, e.embargo_date, e.program_first_seen, s.snapshot_date, s.model_version, s.logit
    FROM fwd_elig e
    LEFT JOIN LATERAL (
      SELECT s.snapshot_date, s.model_version, s.logit
      FROM public.clinical_assets a
      JOIN public.asset_signal_snapshots s ON s.asset_id = a.id
      WHERE a.program_key = e.program_key AND s.snapshot_date <= e.embargo_date AND s.logit IS NOT NULL
      ORDER BY s.snapshot_date DESC, s.logit DESC
      LIMIT 1
    ) s ON true
  ),
  -- The cross-section a scored program is ranked against: the scoring queue rotates (each day
  -- scores ~25k of ~120k industry rows, ~10k of them feed rows), so one day's snapshots are a
  -- slice, not the feed. Use each feed program's latest snapshot in the 7 days up to and
  -- including the target's day (~86 % of the feed), scored by the same model version, so logits
  -- are comparable. Migration 196 ranked against a single day's slice of all industry rows.
  fwd_days AS (SELECT DISTINCT snapshot_date, model_version FROM fwd WHERE logit IS NOT NULL),
  fwd_xs AS (
    SELECT d.snapshot_date, d.model_version, z.logit
    FROM fwd_days d
    JOIN LATERAL (
      SELECT DISTINCT ON (s.asset_id) s.logit
      FROM public.asset_signal_snapshots s
      JOIN tmp_sc_feed f ON f.id = s.asset_id
      WHERE s.snapshot_date BETWEEN d.snapshot_date - 6 AND d.snapshot_date
        AND s.model_version IS NOT DISTINCT FROM d.model_version AND s.logit IS NOT NULL
      ORDER BY s.asset_id, s.snapshot_date DESC
    ) z ON true
  ),
  -- Outcome per (deal, program):
  --   scored    ranked against the cross-section; hit when fewer than 10 % of feed programs ranked above it
  --   unscored  the program was in the universe before the embargo date but never scored: a miss
  --   new       the program entered the universe after the embargo date: a coverage gap, not a
  --             ranking result, so it is reported but not counted
  fwd_pct AS (
    SELECT f.deal_id, f.program_key,
           CASE WHEN f.logit IS NOT NULL THEN 'scored'
                WHEN f.program_first_seen <= f.embargo_date THEN 'unscored'
                ELSE 'new' END AS outcome,
           CASE WHEN f.logit IS NULL THEN NULL ELSE
             (SELECT count(*) FILTER (WHERE x.logit > f.logit)::numeric / NULLIF(count(*), 0)
                FROM fwd_xs x WHERE x.snapshot_date = f.snapshot_date AND x.model_version IS NOT DISTINCT FROM f.model_version)
           END AS frac_above
    FROM fwd f
  ),
  audits AS (
    SELECT field, count(*) AS n, avg(agrees::int) AS share
    FROM public.radar_qa_human_reviews
    WHERE field IN ('owner', 'availability', 'duplicate') AND reviewed_at >= now() - interval '60 days' AND agrees IS NOT NULL
    GROUP BY field
  )
  SELECT jsonb_build_object(
    'generated_at', now(),
    'universe_programs', (SELECT count(*) FROM public.clinical_assets WHERE program_primary),
    'feed_programs', (SELECT count(*) FROM tmp_sc_feed),
    'feed_companies', v_feed_cos,
    -- accuracy
    'top500_originator_share', (SELECT avg((ownership_status = 'originator')::int) FROM top500),
    'top1k_duplicates', (SELECT (count(*) - count(DISTINCT coalesce(drug_master_id::text, id::text)))
                              -- same name within one corporate family (migration 193)
                              + (count(*) - count(DISTINCT family_key::text || lower(coalesce(program_name, asset_name)))) FROM top1k),
    'top1k_n', (SELECT count(*) FROM top1k),
    'feed_drug_resolved_share', (SELECT avg((drug_master_id IS NOT NULL)::int) FROM tmp_sc_feed),
    'audit_owner_n', coalesce((SELECT n FROM audits WHERE field = 'owner'), 0),
    'audit_owner_share', (SELECT share FROM audits WHERE field = 'owner'),
    'audit_availability_n', coalesce((SELECT n FROM audits WHERE field = 'availability'), 0),
    'audit_availability_share', (SELECT share FROM audits WHERE field = 'availability'),
    'audit_duplicate_n', coalesce((SELECT n FROM audits WHERE field = 'duplicate'), 0),
    'audit_duplicate_share', (SELECT share FROM audits WHERE field = 'duplicate'),
    -- ranking
    'backtest_model_version', (SELECT model_version FROM bt),
    'backtest_roc_auc', (SELECT roc_auc FROM bt),
    'backtest_precision_at_100', (SELECT precision_at_100 FROM bt),
    -- base_rate / lift_at_100 are stored by feed-protocol backtests (migration 196); older rows fall
    -- back to the unweighted share, which overstates the base rate of a subsampled test set.
    'backtest_base_rate', (SELECT coalesce(base_rate, positives_test::numeric / NULLIF(n_test, 0)) FROM bt),
    'backtest_lift_at_100', (SELECT lift_at_100 FROM bt),
    'backtest_eval_protocol', (SELECT eval_protocol FROM bt),
    'backtest_lift_top_decile', (SELECT lift_top_decile FROM bt),
    'forward_n', (SELECT count(*) FROM fwd_pct WHERE outcome = 'unscored' OR (outcome = 'scored' AND frac_above IS NOT NULL)),
    'forward_top_decile_share', (SELECT avg(CASE WHEN outcome = 'unscored' THEN 0 ELSE (frac_above < 0.10)::int END)
                                 FROM fwd_pct WHERE outcome = 'unscored' OR (outcome = 'scored' AND frac_above IS NOT NULL)),
    'forward_scored_n', (SELECT count(*) FROM fwd_pct WHERE outcome = 'scored' AND frac_above IS NOT NULL),
    'forward_unscored_n', (SELECT count(*) FROM fwd_pct WHERE outcome = 'unscored'),
    'forward_new_to_universe_n', (SELECT count(*) FROM fwd_pct WHERE outcome = 'new'),
    'forward_median_frac_above', (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY frac_above) FROM fwd_pct WHERE outcome = 'scored'),
    'forward_linked_programs_365d', (SELECT count(*) FROM fwd_links),
    'forward_before_window_n', (SELECT count(*) FROM fwd_links) - (SELECT count(*) FROM fwd_elig),
    'forward_first_scored_day', (SELECT min(snapshot_date) FROM public.asset_signal_snapshots WHERE logit IS NOT NULL),
    -- coverage
    'deals_12m', (SELECT count(*) FROM deals12),
    'deals_12m_all', (SELECT count(*) FROM public.deals d WHERE coalesce(d.is_canonical, true) AND NOT coalesce(d.is_synthetic, false)
                      AND d.announced_date >= current_date - 365 AND d.deal_type IN ('license', 'option', 'collaboration')),
    'deals_12m_linked', (SELECT count(*) FROM deals12 d
                         WHERE EXISTS (SELECT 1 FROM public.radar_deal_program_links l WHERE l.deal_id = d.id)
                            OR EXISTS (SELECT 1 FROM public.clinical_assets a WHERE a.deal_ids @> ARRAY[d.id])),
    'feed_classified_share', (SELECT avg((classification_status = 'classified')::int) FROM tmp_sc_feed),
    'feed_ta_share', (SELECT avg((therapeutic_area IS NOT NULL)::int) FROM tmp_sc_feed),
    'feed_region_share', (SELECT avg((originator_region IS NOT NULL)::int) FROM tmp_sc_feed),
    -- signals
    'signal_companies', v_signal_cos,
    -- freshness
    'hours_since_classify_ok', (SELECT extract(epoch FROM now() - max(completed_at)) / 3600 FROM public.data_ingestion_log
                                WHERE source = 'asset_universe' AND parameters->>'stage' = 'classify' AND status = 'completed'),
    'failed_runs_48h', (SELECT count(*) FROM public.data_ingestion_log WHERE started_at > now() - interval '48 hours' AND status = 'failed'),
    -- evidence
    'top500_sourced_share', (SELECT avg((cardinality(coalesce(nct_ids, '{}')) > 0 OR disclosure_url IS NOT NULL)::int) FROM top500),
    'top500_partnership_checked_share', (SELECT avg((partnership_basis IS NOT NULL)::int) FROM top500)
  ) INTO v_out;

  DROP TABLE IF EXISTS tmp_sc_feed;
  RETURN v_out;
END;
$function$;

COMMENT ON FUNCTION public.radar_qa_scorecard_stats() IS
  'Raw measures for lib/radar/qa/scorecard.ts. Forward check per migration 200: point-in-time feed cross-section, same model version, unscored-but-present programs count as misses.';
