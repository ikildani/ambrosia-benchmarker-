-- 208: deal intake repair (Dec 2 2026).
--
-- 1. radar_link_deals() links acquisition and co_development deals to programs, not only
--    license / option / collaboration. The model's positive label (lib/radar/backtest/labels.ts
--    POSITIVE_DEAL_TYPES) and the forward test (migration 200, fwd_deals) both count acquisitions
--    and co-development deals as the event the ranking predicts, but the ledger never linked them,
--    so an acquired program (Merck KGaA / Silence divesiran, J&J / Ollin OLN324, Shionogi / F2G
--    olorofim) could never enter the forward test. Measured Dec 2 2026: 118 acquisition and 4
--    co-development deals in the last 365 days (canonical, not rejected / flagged), 0 linked; 39
--    carry a drug identifier and a licensor company, so they become link candidates. Deal recall
--    (scorecard) still counts license / option / collaboration only; this does not change it.
--    The function body is otherwise identical to the live definition (migration 196, verified by
--    md5 of the whitespace-stripped pg_get_functiondef on Dec 2 2026).
--
-- 2. Re-open deals the flag-fixer rejected only because the verbatim-evidence check failed faithful
--    quotes (lib/ingestion/flag-fixer.ts evidenceKey: curly quotes, HTML entities in SEC filings,
--    line-wrap spaces in HKEX / CNINFO / TDnet PDF text). 8 rows on Dec 2 2026, among them three
--    current deals: Hansoh / Bayer HS-20122 (HKEX), Qyuns / Caldera (HKEX), Minghui / ASKA MHB018A
--    (TDnet). They go back to flagged; the fixer retries them with the fixed matcher, and attempts
--    that failed only the old matcher no longer count toward the three-attempt limit
--    (countedAttempts). No human queue: each row ends verified, duplicate or rejected again.
--
-- Idempotent; every UPDATE has a WHERE.

CREATE OR REPLACE FUNCTION public.radar_link_deals()
 RETURNS jsonb
 LANGUAGE plpgsql
 SET statement_timeout TO '300s'
AS $function$
DECLARE
  v_t1 integer := 0;
  v_t2 integer := 0;
  v_t3 integer := 0;
  v_t4 integer := 0;
  v_created integer := 0;
  -- Words that name many drugs: ADC payloads, cell / gene therapy suffixes, PEG, radioisotopes.
  c_generic text := '(TECAN|DOTIN|TANSINE|TESIRINE|OZOGAMICIN|TEMCEL|LEUCEL|PEGOL)$|^(AC225|PB212|PB203|LU177|GA68|CU64|CU67|ZR89|TB161|RA223|TH227|AT211|IN111|Y90|I131|I124|I125|F18|TC99M?)$';
BEGIN
  DROP TABLE IF EXISTS tmp_dl_deals;
  CREATE TEMP TABLE tmp_dl_deals ON COMMIT DROP AS
  SELECT d.id, d.licensor_id,
         coalesce(lc.family_id, d.licensor_id) AS licensor_family,
         coalesce(ec.family_id, d.licensee_id) AS licensee_family,
         lc.owner_type AS licensor_owner, lc.merged_into AS licensor_merged, lc.name AS licensor_company,
         d.asset_name, d.announced_date, d.source_url, d.press_release_url,
         d.phase_at_signing, d.modality, d.therapeutic_area, d.indication_specific, d.target,
         coalesce(nullif(d.raw_text_excerpt, ''), nullif(d.asset_description, ''), d.asset_name) AS excerpt,
         public.radar_asset_identifiers(d.asset_name) AS ids
  FROM public.deals d
  LEFT JOIN public.companies lc ON lc.id = d.licensor_id
  LEFT JOIN public.companies ec ON ec.id = d.licensee_id
  WHERE coalesce(d.is_canonical, true) AND NOT coalesce(d.is_synthetic, false)
    AND lower(coalesce(d.verification_status, '')) NOT IN ('rejected', 'flagged')
    -- 208: acquisitions and co-development deals link too (lib/radar/backtest/labels.ts POSITIVE_DEAL_TYPES;
    -- the forward test in radar_qa_scorecard_stats already counts them as positives).
    AND d.deal_type IN ('license', 'option', 'collaboration', 'acquisition', 'co_development')
    AND d.licensor_id IS NOT NULL;
  DELETE FROM tmp_dl_deals WHERE cardinality(ids) = 0;

  DROP TABLE IF EXISTS tmp_dl_tok;
  CREATE TEMP TABLE tmp_dl_tok ON COMMIT DROP AS
  SELECT DISTINCT d.id, t.tok, (t.tok ~ c_generic) AS generic
  FROM tmp_dl_deals d CROSS JOIN LATERAL unnest(d.ids) AS t(tok);
  CREATE INDEX ON tmp_dl_tok (tok);

  -- Every identifier in every keyed row's name, mapped to the row's program.
  DROP TABLE IF EXISTS tmp_dl_pid;
  CREATE TEMP TABLE tmp_dl_pid ON COMMIT DROP AS
  SELECT DISTINCT a.program_key, a.company_id, coalesce(c.family_id, a.company_id) AS family_key,
         coalesce(c.owner_type, 'unknown') AS owner_type, t.tok
  FROM public.clinical_assets a
  LEFT JOIN public.companies c ON c.id = a.company_id
  CROSS JOIN LATERAL unnest(public.radar_asset_identifiers(a.asset_name)) AS t(tok)
  WHERE a.company_id IS NOT NULL AND a.program_key IS NOT NULL;
  CREATE INDEX ON tmp_dl_pid (tok);
  CREATE INDEX ON tmp_dl_pid (family_key, tok);

  -- Deal identifiers that resolve through drug_aliases to a drug some program is on.
  DROP TABLE IF EXISTS tmp_dl_alias;
  CREATE TEMP TABLE tmp_dl_alias ON COMMIT DROP AS
  SELECT DISTINCT t.tok, a.program_key, a.company_id, coalesce(c.family_id, a.company_id) AS family_key
  FROM (SELECT DISTINCT tok FROM tmp_dl_tok WHERE NOT generic) t
  JOIN public.drug_aliases da ON da.alias_normalized = lower(t.tok)
  JOIN public.clinical_assets a ON a.drug_master_id = da.drug_id AND a.program_key IS NOT NULL AND a.company_id IS NOT NULL
  LEFT JOIN public.companies c ON c.id = a.company_id;
  CREATE INDEX ON tmp_dl_alias (tok);

  -- Re-key existing links whose program was regrouped (same as migration 193e).
  DROP TABLE IF EXISTS tmp_dl_rekey;
  CREATE TEMP TABLE tmp_dl_rekey ON COMMIT DROP AS
  SELECT DISTINCT ON (l2.id) l2.id, l2.deal_id, l2.program_key AS old_key, a.program_key AS new_key
  FROM public.radar_deal_program_links l2
  JOIN public.clinical_assets a
    ON a.company_id = l2.company_id AND a.program_key IS NOT NULL
   AND (a.program_key = l2.program_key
        OR a.deal_ids @> ARRAY[l2.deal_id]
        OR public.radar_asset_identifiers(a.asset_name) @> ARRAY[l2.identifier])
  ORDER BY l2.id, (a.program_key = l2.program_key) DESC, a.program_primary DESC;

  DELETE FROM public.radar_deal_program_links l
  USING (SELECT id, row_number() OVER (PARTITION BY deal_id, new_key ORDER BY (old_key = new_key) DESC, id) AS rn
         FROM tmp_dl_rekey) d
  WHERE l.id = d.id AND d.rn > 1;

  UPDATE public.radar_deal_program_links l
     SET program_key = r.new_key
    FROM tmp_dl_rekey r
   WHERE l.id = r.id AND r.old_key <> r.new_key
     AND NOT EXISTS (SELECT 1 FROM public.radar_deal_program_links o
                     WHERE o.deal_id = l.deal_id AND o.program_key = r.new_key AND o.id <> l.id);

  DROP TABLE IF EXISTS tmp_dl_new;
  CREATE TEMP TABLE tmp_dl_new (program_key text) ON COMMIT DROP;

  -- Candidate links per tier.
  DROP TABLE IF EXISTS tmp_dl_hit;
  CREATE TEMP TABLE tmp_dl_hit ON COMMIT DROP AS
  WITH dt AS (SELECT d.id, d.licensor_id, d.licensor_family, d.licensee_family, d.phase_at_signing, t.tok, t.generic
              FROM tmp_dl_deals d JOIN tmp_dl_tok t ON t.id = d.id),
  holders AS (SELECT tok, count(DISTINCT family_key) AS fams FROM tmp_dl_pid WHERE owner_type = 'industry' GROUP BY tok)
  SELECT dt.id, p.program_key, p.company_id, dt.tok, 1 AS tier, 'program_identifier'::text AS method, (p.company_id = dt.licensor_id) AS own_row
  FROM dt JOIN tmp_dl_pid p ON p.family_key = dt.licensor_family AND p.tok = dt.tok
  UNION ALL
  SELECT dt.id, p.program_key, p.company_id, dt.tok, 2, 'drug_alias', (p.company_id = dt.licensor_id)
  FROM dt JOIN tmp_dl_alias p ON p.family_key = dt.licensor_family AND p.tok = dt.tok
  WHERE NOT dt.generic
  UNION ALL
  SELECT dt.id, p.program_key, p.company_id, dt.tok, 3, 'licensee_program', false
  FROM dt JOIN (SELECT program_key, company_id, family_key, tok FROM tmp_dl_pid
                UNION SELECT program_key, company_id, family_key, tok FROM tmp_dl_alias) p
    ON p.family_key = dt.licensee_family AND p.tok = dt.tok
  WHERE NOT dt.generic AND dt.licensee_family IS NOT NULL AND dt.licensee_family <> dt.licensor_family
  UNION ALL
  SELECT dt.id, p.program_key, p.company_id, dt.tok, 4, 'unique_identifier', false
  FROM dt
  JOIN holders h ON h.tok = dt.tok AND h.fams = 1
  JOIN tmp_dl_pid p ON p.tok = dt.tok AND p.owner_type = 'industry'
  WHERE NOT dt.generic
    AND (dt.tok ~ '[0-9]' OR coalesce(dt.phase_at_signing, '') <> 'approved');

  -- First tier per deal wins; within it, prefer the licensor's own row.
  WITH best AS (SELECT id, min(tier) AS tier FROM tmp_dl_hit GROUP BY id),
  ins AS (
    INSERT INTO public.radar_deal_program_links (deal_id, company_id, program_key, identifier, method)
    SELECT DISTINCT ON (h.id, h.program_key) h.id, h.company_id, h.program_key, h.tok, h.method
    FROM tmp_dl_hit h JOIN best b ON b.id = h.id AND b.tier = h.tier
    -- A fallback tier never adds to a deal the ledger already links (links are never removed here).
    WHERE h.tier = 1 OR NOT EXISTS (SELECT 1 FROM public.radar_deal_program_links l WHERE l.deal_id = h.id)
    ORDER BY h.id, h.program_key, h.own_row DESC, h.company_id
    ON CONFLICT (deal_id, program_key) DO NOTHING
    RETURNING program_key, method
  ),
  noted AS (INSERT INTO tmp_dl_new SELECT program_key FROM ins RETURNING 1)
  SELECT count(*) FILTER (WHERE method = 'program_identifier'),
         count(*) FILTER (WHERE method = 'drug_alias'),
         count(*) FILTER (WHERE method = 'licensee_program'),
         count(*) FILTER (WHERE method = 'unique_identifier')
    INTO v_t1, v_t2, v_t3, v_t4
  FROM ins;

  -- Deal-only programs: no company holds any of the deal's identifiers under any name.
  WITH candidates AS (
    SELECT d.*, t.tok
    FROM tmp_dl_deals d
    JOIN tmp_dl_tok t ON t.id = d.id AND NOT t.generic
    WHERE coalesce(d.licensor_owner, 'unknown') IN ('industry', 'unknown')
      AND d.licensor_merged IS NULL
      AND cardinality(d.ids) <= 3
      AND (cardinality(d.ids) = 1 OR t.tok ~ '[0-9]')
      AND coalesce(d.source_url, d.press_release_url) ~ '^https?://'
      AND d.announced_date IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM tmp_dl_hit h WHERE h.id = d.id)
      AND NOT EXISTS (SELECT 1 FROM public.radar_deal_program_links l WHERE l.deal_id = d.id)
      -- Join through tmp_dl_tok so the tok indexes are used (= ANY (array) scans the whole table).
      AND NOT EXISTS (SELECT 1 FROM tmp_dl_tok t2 JOIN tmp_dl_pid p ON p.tok = t2.tok WHERE t2.id = d.id)
      AND NOT EXISTS (SELECT 1 FROM tmp_dl_tok t2 JOIN tmp_dl_alias p ON p.tok = t2.tok WHERE t2.id = d.id)
  ),
  created AS (
    INSERT INTO public.clinical_assets (
      company_id, company_name, asset_name, asset_origin, phase, modality, therapeutic_area,
      indication_specific, target, deal_ids, disclosure_source_type, disclosure_url, disclosure_date,
      disclosure_excerpt, classification_status, ownership_status, ownership_evidence, confidence_score)
    SELECT DISTINCT ON (c.licensor_id, c.tok)
           c.licensor_id, c.licensor_company,
           CASE WHEN cardinality(c.ids) = 1 THEN btrim(c.asset_name) ELSE c.tok END,
           'deal',
           CASE c.phase_at_signing
             WHEN 'discovery' THEN 'preclinical' WHEN 'preclinical' THEN 'preclinical'
             WHEN 'phase_1' THEN 'phase_1' WHEN 'phase_2' THEN 'phase_2' WHEN 'phase_3' THEN 'phase_3'
             WHEN 'approved' THEN 'phase_4' ELSE 'unknown' END,
           c.modality, c.therapeutic_area, c.indication_specific, c.target,
           ARRAY[c.id], 'deal', coalesce(c.source_url, c.press_release_url), c.announced_date,
           left(c.excerpt, 1000), 'unclassified', 'unknown',
           jsonb_build_object('rule', 'deal_licensor', 'deal_id', c.id),
           45
    FROM candidates c
    WHERE c.licensor_company IS NOT NULL
    ORDER BY c.licensor_id, c.tok, c.announced_date DESC
    ON CONFLICT (company_name, asset_name) DO NOTHING
    RETURNING id, company_id, asset_name, deal_ids
  )
  INSERT INTO public.radar_deal_program_links (deal_id, company_id, program_key, identifier, method)
  SELECT c.deal_ids[1], c.company_id, c.company_id::text || ':t:' || (public.radar_asset_identifiers(c.asset_name))[1],
         (public.radar_asset_identifiers(c.asset_name))[1], 'deal_created'
  FROM created c
  WHERE cardinality(public.radar_asset_identifiers(c.asset_name)) > 0
  ON CONFLICT (deal_id, program_key) DO NOTHING;
  GET DIAGNOSTICS v_created = ROW_COUNT;

  -- Re-check partnership on the programs that just gained a deal (next refresh run takes them as backlog).
  UPDATE public.clinical_assets a
     SET partnership_checked_at = NULL
   WHERE a.program_key IN (SELECT program_key FROM tmp_dl_new)
     AND a.partnership_checked_at IS NOT NULL;

  RETURN jsonb_build_object(
    'linked_existing', v_t1 + v_t2 + v_t3 + v_t4,
    'program_identifier', v_t1, 'drug_alias', v_t2, 'licensee_program', v_t3, 'unique_identifier', v_t4,
    'programs_created', v_created);
END;
$function$;


COMMENT ON FUNCTION public.radar_link_deals() IS
  'Links deals (license, option, collaboration, acquisition, co_development; canonical, not rejected/flagged) to Radar programs in four tiers, first hit wins: program_identifier, drug_alias, licensee_program, unique_identifier; creates deal-only programs when no company holds the identifier. Migrations 192/193/196/208.';

UPDATE public.deals
   SET verification_status = 'flagged',
       verified = false,
       verify_attempted_at = NULL,
       verification_notes = coalesce(verification_notes, '') || ' | [2026-12-03 migration 208: re-opened; rejected only because the evidence check failed faithful quotes (curly quotes / entities / PDF spacing). The flag-fixer retries it.]'
 WHERE verification_status = 'rejected'
   AND duplicate_of IS NULL
   AND NOT coalesce(is_synthetic, false)
   AND verification_notes ~ 'flag-and-fix: rejected, no primary document after [0-9]+ attempts \(extraction from \S+ was not supported by the document text\)'
   AND verification_notes !~ 'migration 208: re-opened';
