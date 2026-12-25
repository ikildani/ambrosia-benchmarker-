-- 214f: forward test scope — rank only programs the feed ranks; report which model is measured.
--
-- Measured read-only on Dec 24 2026, after migration 211 (deal links by INN / brand / asset name)
-- raised forward_n from 20 to 35 and forward_top_decile_share fell from 0.35 to 0.229 (8 of 35).
-- 12 of the 35 deal-program pairs are programs the feed never shows, all of them misses:
--   - deals on already-approved or marketed products, linked through the new INN/brand aliases:
--     ENHANZE / Hylenex (Halozyme, 5 programs, 4 of them never scored because marketed rows are not
--     scored), Aqneursa (N-acetyl-L-leucine), Arikayce (amikacin), BEOVU (brolucizumab), MYQORZO
--     (aficamten), Ajovy (fremanezumab), Enblo (enavogliflozin);
--   - a hospital-owned program (MSK), reached by a wrong deal link (CD40 agonist mAb -> gemcitabine).
-- The feed ranks industry programs whose primary row is not phase_4 / marketed_other; asking whether
-- such a program was in the feed's top decile has no answer, and counting it as a miss measures
-- link coverage of commercial deals, not ranking. Those pairs are now 'out_of_scope': reported
-- (forward_out_of_scope_n), not counted. The old all-pairs share stays as forward_top_decile_share_all.
--
-- On Dec 24 data (this function's forward section run as a read-only SELECT): forward_n 35 -> 23,
-- forward_top_decile_share 0.229 -> 0.348 (8 of 23); forward_n_all 35 / forward_top_decile_share_all
-- 0.229 reproduce the pre-214f values exactly. forward_out_of_scope_n 24: the 12 above plus 12 pairs
-- that were already excluded as new-to-universe (out_of_scope takes precedence in the report).
-- Not a model change: the same 8 hits.
--
-- Residual risk (documented): scope uses today's primary row. A program that was in development at
-- the embargo date and approved between the deal and today would be excluded. Approval dates are
-- not filled on any of the 12 (clinical_assets.fda_approval_date / ema_approval_date are null);
-- the 12 were all approved years before their deals (Ajovy 2018, Arikayce 2018, Beovu 2019,
-- Hylenex 2005, Enblo 2022, Aqneursa 2024, MYQORZO 2025), so none is affected today.
--
-- Also new: forward_by_model {version: {n, top_decile}}. On Dec 24: v3.202609290644 16 (5 hits),
-- v3.202609180630 1 (0), v5.202611251442 6 (3); none by the active v6.202611271539 (activated Nov 27), because
-- the latest embargo date among canonical deals is Nov 26. Deals created since Dec 14 are not yet
-- canonical (dedupe recompute, migration 215); they will be the first v6 forward pairs.
--
-- Read-only function; idempotent. Rollback: re-apply the function from migration 200.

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
           (SELECT min(a.created_at)::date FROM public.clinical_assets a WHERE a.program_key = f.program_key) AS program_first_seen,
           -- migration 214f: the program the deal touched is one the feed ranks at all (an industry
           -- primary row that is not an approved or marketed product). See the header.
           EXISTS (SELECT 1 FROM public.clinical_assets a
                   WHERE a.program_key = f.program_key AND a.program_primary AND a.owner_type = 'industry'
                     AND a.phase <> 'phase_4' AND a.ownership_status <> 'marketed_other') AS in_scope
    FROM fwd_links f
    WHERE f.announced_date - 14 >= (SELECT d FROM fwd_first)
  ),
  -- The program's best row on its latest scored day on or before the embargo date.
  fwd AS (
    SELECT e.deal_id, e.program_key, e.embargo_date, e.program_first_seen, e.in_scope, s.snapshot_date, s.model_version, s.logit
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
  --   out_of_scope  (214f) the feed never ranks the program (approved/marketed product, or no
  --             industry owner): reported, not counted
  fwd_pct AS (
    SELECT f.deal_id, f.program_key, f.model_version,
           CASE WHEN NOT f.in_scope THEN 'out_of_scope'
                WHEN f.logit IS NOT NULL THEN 'scored'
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
      AND reviewer LIKE 'claude-review%'  -- 217: evidence-checked audits only (owner's Dec 24 decision)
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
    -- 214f: the pre-214f share over every linked program, out-of-scope ones included, kept for comparison.
    'forward_n_all', (SELECT count(*) FROM fwd_pct p JOIN fwd f USING (deal_id, program_key)
                      WHERE f.logit IS NULL AND f.program_first_seen <= f.embargo_date
                         OR (f.logit IS NOT NULL AND p.frac_above IS NOT NULL)),
    'forward_top_decile_share_all', (SELECT avg(CASE WHEN f.logit IS NULL THEN 0 ELSE (p.frac_above < 0.10)::int END)
                                     FROM fwd_pct p JOIN fwd f USING (deal_id, program_key)
                                     WHERE f.logit IS NULL AND f.program_first_seen <= f.embargo_date
                                        OR (f.logit IS NOT NULL AND p.frac_above IS NOT NULL)),
    'forward_out_of_scope_n', (SELECT count(*) FROM fwd_pct WHERE outcome = 'out_of_scope'),
    -- 214f: logits of different model versions are ranked separately; this shows which model the
    -- forward share is actually measuring (the active model only counts once its own embargo dates arrive).
    'forward_by_model', (SELECT coalesce(jsonb_object_agg(model_version, jsonb_build_object('n', n, 'top_decile', hits)), '{}'::jsonb)
                         FROM (SELECT model_version, count(*) AS n, sum((frac_above < 0.10)::int) AS hits
                               FROM fwd_pct WHERE outcome = 'scored' AND frac_above IS NOT NULL GROUP BY model_version) m),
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
  'Raw measures for lib/radar/qa/scorecard.ts. Forward check per migrations 200 + 214f: point-in-time feed cross-section, same model version, unscored-but-present programs count as misses, programs the feed never ranks (approved/marketed, non-industry) are reported as out of scope.';
