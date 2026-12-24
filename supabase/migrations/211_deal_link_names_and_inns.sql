-- 211: deal -> program links for deals named by INN, brand or whole asset name (Dec 6 2026).
--
-- The forward test (migration 200) only sees a deal once radar_link_deals() links it to a program.
-- On Dec 6 2026, 22 of the 92 deals the Dec 3 press catch-up added were linked; the drug deals among
-- the rest failed on three gaps, none of them a matching ambiguity:
--
--   1. radar_asset_identifiers() emits coded names ("LB54640") and INNs with a known stem, not other
--      INNs or brands: "bivamelagon", "Aqneursa", "CAMCEVI", "olorofim", "BEOVU (brolucizumab-dbll)"
--      (the FDA four-letter suffix hides -mab) all give an empty array, and the deal was dropped
--      before drug_aliases was consulted. The function is not changed (radar_refresh_programs groups
--      programs with it; changing it would re-key the universe). Instead each asset-name word of 6+
--      letters, FDA suffix removed, is looked up in drug_aliases, limited to drugs with an INN, ChEMBL
--      id or UNII (the free-text trial synonyms "Medical", "Second", "Synthetic" have none), not a
--      stopword, not a word of either party's name. It feeds the existing family-scoped tiers only:
--      a program of the licensor's family on that drug ('inn_alias'), else the licensee's.
--   2. A program of the licensor's family whose whole asset name is the deal's ('asset_name':
--      "Fertilo", "ARO-AAT", "MEK162", "Sparsentan"), for names the identifier rules skip.
--   3. The licensor as the deal names it is a second company row holding the coded asset
--      ('licensor_name': "ADvantage" / "ADvantage Therapeutics", AD04). Coded identifiers only, the
--      name's first word (5+ characters, not a place or generic word) must be a whole word of the
--      holder's name.
--
-- Measured Dec 6 2026 with a read-only replica of these rules over the 2,797 link-eligible deals
-- (1,033 linked, 1,764 not):
--   asset_name        agrees with the existing link on 434 of 434 linked deals; newly links 164.
--   inn_alias         on linked deals the word proposes the existing program for 350 of 377 (the rest
--                     are another program of the same drug in the family); newly links 183. Spot check
--                     of 25 new links: 23 right; the two wrong ones ("second", "glucagon") fail the
--                     drug_master and stopword guards above.
--   licensee (word)   newly links 18 (43 before the generic-molecule guard below; spot check of 20:
--                     the wrong one was "estradiol", which the guard drops).
--   licensor_name     newly links 2 (ADvantage / AD04, Galapagos / MOR106), both right.
-- Forward window (announced >= 2026-10-10): 8 more deals linked, each to a program scored before
-- the deal's embargo date (announced - 14 days), so forward_n 11 -> 19 (see the PR for the list).
--
-- The tiers are renumbered (10/15/20/30/40/50) and only the first-tier rule (program_identifier)
-- may add to a deal that is already linked, as before. Links are never removed. The ledger also
-- feeds partnership detection, backtest labels and target fill: these deals now count there too.

ALTER TABLE public.radar_deal_program_links DROP CONSTRAINT IF EXISTS radar_deal_program_links_method_check;
ALTER TABLE public.radar_deal_program_links ADD CONSTRAINT radar_deal_program_links_method_check
  CHECK (method IN ('program_identifier', 'drug_alias', 'licensee_program', 'unique_identifier', 'deal_created',
                    'asset_name', 'inn_alias', 'licensor_name'));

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
  v_t5 integer := 0;
  v_t6 integer := 0;
  v_t7 integer := 0;
  v_created integer := 0;
  -- 211: asset-name words that are drug aliases but say nothing about which drug.
  c_stopword text := '^(compound|compounds|combination|combinations|selected|second|antibody|antibodies|peptide|peptides|protein|proteins|vaccine|vaccines|platform|product|products|program|programs|candidate|candidates|multiple|therapy|therapies|molecule|molecules|inhibitor|inhibitors|agonist|agonists|antagonist|antagonists|bispecific|conjugate|conjugates|formulation|injection|tablet|tablets|capsule|capsules|cream|solution|generic|biosimilar|oncology|medical|synthetic|macrocyclic|oligonucleotide|immunoglobulin|influenza|insulin|crispr|portfolio|business|rights|license|assets)$';
  -- 211: first words of a company name that do not identify the company.
  c_stopstem text := '^(china|shanghai|beijing|guangzhou|shenzhen|suzhou|hangzhou|jiangsu|zhejiang|nanjing|sichuan|national|international|global|american|united|university|pharma|pharmaceutical|pharmaceuticals|biotech|therapeutics|medical|first|korea|japan|british|general|advanced|applied|integrated|innovative|genetic|molecular|clinical|health|healthcare|laboratories|institute)$';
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
         public.radar_asset_identifiers(d.asset_name) AS ids,
         -- 211: the whole asset name, letters and digits only ("Fertilo", "ARO-AAT" -> "aroaat").
         lower(regexp_replace(coalesce(d.asset_name, ''), '[^A-Za-z0-9]', '', 'g')) AS name_norm,
         -- 211: the licensor's first name word as the deal states it ("ADvantage" -> "advantage").
         lower(substring(regexp_replace(coalesce(d.licensor_name, ''), '[^A-Za-z0-9 ]', '', 'g') FROM '^\s*([A-Za-z0-9]+)')) AS licensor_stem,
         lower(coalesce(d.licensor_name, '') || ' ' || coalesce(d.licensee_name, '') || ' ' || coalesce(lc.name, '') || ' ' || coalesce(ec.name, '')) AS party_names
  FROM public.deals d
  LEFT JOIN public.companies lc ON lc.id = d.licensor_id
  LEFT JOIN public.companies ec ON ec.id = d.licensee_id
  WHERE coalesce(d.is_canonical, true) AND NOT coalesce(d.is_synthetic, false)
    AND lower(coalesce(d.verification_status, '')) NOT IN ('rejected', 'flagged')
    -- 208: acquisitions and co-development deals link too (lib/radar/backtest/labels.ts POSITIVE_DEAL_TYPES;
    -- the forward test in radar_qa_scorecard_stats already counts them as positives).
    AND d.deal_type IN ('license', 'option', 'collaboration', 'acquisition', 'co_development')
    AND d.licensor_id IS NOT NULL;
  DROP TABLE IF EXISTS tmp_dl_tok;
  CREATE TEMP TABLE tmp_dl_tok ON COMMIT DROP AS
  SELECT DISTINCT d.id, t.tok, (t.tok ~ c_generic) AS generic
  FROM tmp_dl_deals d CROSS JOIN LATERAL unnest(d.ids) AS t(tok);
  CREATE INDEX ON tmp_dl_tok (tok);

  -- 211: drug names radar_asset_identifiers does not emit (an INN outside its stem list, a brand,
  -- an FDA four-letter suffix: "bivamelagon", "Aqneursa", "BEOVU (brolucizumab-dbll)"), kept only
  -- when the word is an alias of a drug_master row with an external identifier (INN, ChEMBL or
  -- UNII; the free-text trial synonyms "Medical", "Second", "Synthetic" have none), is not a word of
  -- either party's name, and is not a stopword. Used by the drug-alias and licensee tiers only, so a
  -- word links only to a program of the licensor's (or licensee's) own family on that drug.
  DROP TABLE IF EXISTS tmp_dl_walias;
  CREATE TEMP TABLE tmp_dl_walias ON COMMIT DROP AS
  WITH w AS (
    SELECT DISTINCT d.id, lower(x.w) AS w
    FROM tmp_dl_deals d
    CROSS JOIN LATERAL regexp_split_to_table(regexp_replace(coalesce(d.asset_name, ''), '-[a-z]{4}\M', '', 'g'), '[^A-Za-z]+') AS x(w)
    WHERE length(x.w) >= 6
      AND lower(x.w) !~ c_stopword
      AND upper(x.w) !~ c_generic
      AND position(lower(x.w) IN d.party_names) = 0
  )
  SELECT DISTINCT w.id, upper(w.w) AS tok, a.program_key, a.company_id, coalesce(c.family_id, a.company_id) AS family_key,
         coalesce(c.owner_type, 'unknown') AS owner_type
  FROM w
  JOIN public.drug_aliases da ON da.alias_normalized = w.w
  JOIN public.drug_master dm ON dm.id = da.drug_id
   AND (dm.inn IS NOT NULL OR dm.chembl_id IS NOT NULL OR dm.unii IS NOT NULL)
  JOIN public.clinical_assets a ON a.drug_master_id = da.drug_id AND a.program_key IS NOT NULL AND a.company_id IS NOT NULL
  LEFT JOIN public.companies c ON c.id = a.company_id;
  CREATE INDEX ON tmp_dl_walias (id);

  -- 211: a program of the licensor's family whose whole asset name is the deal's asset name
  -- ("Fertilo", "ARO-AAT", "MEK162", "Sparsentan"). Measured Dec 6 2026 on the 1,033 linked deals:
  -- every one of the 434 it matches agrees with the existing link.
  DROP TABLE IF EXISTS tmp_dl_name;
  CREATE TEMP TABLE tmp_dl_name ON COMMIT DROP AS
  SELECT DISTINCT d.id, d.name_norm AS tok, a.program_key, a.company_id, (a.company_id = d.licensor_id) AS own_row
  FROM tmp_dl_deals d
  JOIN public.companies fc ON coalesce(fc.family_id, fc.id) = d.licensor_family
  JOIN public.clinical_assets a ON a.company_id = fc.id AND a.program_key IS NOT NULL
  WHERE length(d.name_norm) >= 5
    AND lower(regexp_replace(a.asset_name, '[^A-Za-z0-9]', '', 'g')) = d.name_norm;
  CREATE INDEX ON tmp_dl_name (id);

  DELETE FROM tmp_dl_deals d
   WHERE cardinality(d.ids) = 0
     AND NOT EXISTS (SELECT 1 FROM tmp_dl_walias w WHERE w.id = d.id)
     AND NOT EXISTS (SELECT 1 FROM tmp_dl_name n WHERE n.id = d.id);

  -- Every identifier in every keyed row's name, mapped to the row's program.
  DROP TABLE IF EXISTS tmp_dl_pid;
  CREATE TEMP TABLE tmp_dl_pid ON COMMIT DROP AS
  SELECT DISTINCT a.program_key, a.company_id, coalesce(c.family_id, a.company_id) AS family_key,
         coalesce(c.owner_type, 'unknown') AS owner_type, t.tok, lower(c.name) AS company_name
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
  -- Tiers (211 renumbered them to make room; lower wins): 10 program_identifier, 15 asset_name,
  -- 20 drug_alias / inn_alias, 30 licensee_program, 40 unique_identifier, 50 licensor_name.
  WITH dt AS (SELECT d.id, d.licensor_id, d.licensor_family, d.licensee_family, d.phase_at_signing, d.licensor_stem, t.tok, t.generic
              FROM tmp_dl_deals d JOIN tmp_dl_tok t ON t.id = d.id),
  dw AS (SELECT d.id, d.licensor_id, d.licensor_family, d.licensee_family, w.tok, w.program_key, w.company_id, w.family_key
         FROM tmp_dl_deals d JOIN tmp_dl_walias w ON w.id = d.id),
  holders AS (SELECT tok, count(DISTINCT family_key) AS fams FROM tmp_dl_pid WHERE owner_type = 'industry' GROUP BY tok)
  SELECT dt.id, p.program_key, p.company_id, dt.tok, 10 AS tier, 'program_identifier'::text AS method, (p.company_id = dt.licensor_id) AS own_row
  FROM dt JOIN tmp_dl_pid p ON p.family_key = dt.licensor_family AND p.tok = dt.tok
  UNION ALL
  SELECT n.id, n.program_key, n.company_id, n.tok, 15, 'asset_name', n.own_row
  FROM tmp_dl_name n
  UNION ALL
  SELECT dt.id, p.program_key, p.company_id, dt.tok, 20, 'drug_alias', (p.company_id = dt.licensor_id)
  FROM dt JOIN tmp_dl_alias p ON p.family_key = dt.licensor_family AND p.tok = dt.tok
  WHERE NOT dt.generic
  UNION ALL
  SELECT dw.id, dw.program_key, dw.company_id, dw.tok, 20, 'inn_alias', (dw.company_id = dw.licensor_id)
  FROM dw WHERE dw.family_key = dw.licensor_family
  UNION ALL
  SELECT dt.id, p.program_key, p.company_id, dt.tok, 30, 'licensee_program', false
  FROM dt JOIN (SELECT program_key, company_id, family_key, tok FROM tmp_dl_pid
                UNION SELECT program_key, company_id, family_key, tok FROM tmp_dl_alias) p
    ON p.family_key = dt.licensee_family AND p.tok = dt.tok
  WHERE NOT dt.generic AND dt.licensee_family IS NOT NULL AND dt.licensee_family <> dt.licensor_family
  UNION ALL
  -- A word names a generic molecule when many families hold programs on it ("estradiol"): the
  -- licensee's program on it is then not evidence of this deal, so the licensee tier needs <= 5
  -- industry families on the drug (drops estradiol, budesonide, aldesleukin; keeps Doptelet, Comirnaty).
  SELECT dw.id, dw.program_key, dw.company_id, dw.tok, 30, 'licensee_program', false
  FROM dw
  JOIN (SELECT tok, count(DISTINCT family_key) FILTER (WHERE owner_type = 'industry') AS fams FROM tmp_dl_walias GROUP BY tok) wf
    ON wf.tok = dw.tok AND wf.fams <= 5
  WHERE dw.licensee_family IS NOT NULL AND dw.licensee_family <> dw.licensor_family AND dw.family_key = dw.licensee_family
  UNION ALL
  SELECT dt.id, p.program_key, p.company_id, dt.tok, 40, 'unique_identifier', false
  FROM dt
  JOIN holders h ON h.tok = dt.tok AND h.fams = 1
  JOIN tmp_dl_pid p ON p.tok = dt.tok AND p.owner_type = 'industry'
  WHERE NOT dt.generic
    AND (dt.tok ~ '[0-9]' OR coalesce(dt.phase_at_signing, '') <> 'approved')
  UNION ALL
  -- 211: the licensor as the deal names it is a second company row that holds the coded asset
  -- ("ADvantage" / "ADvantage Therapeutics", AD04, while Adial holds an unrelated AD04, so the
  -- unique-identifier tier cannot take it). Coded identifiers only, the name's first word whole.
  SELECT dt.id, p.program_key, p.company_id, dt.tok, 50, 'licensor_name', false
  FROM dt JOIN tmp_dl_pid p ON p.tok = dt.tok
  WHERE NOT dt.generic AND dt.tok ~ '[0-9]'
    AND length(dt.licensor_stem) >= 5 AND dt.licensor_stem !~ c_stopstem
    AND p.owner_type IN ('industry', 'unknown') AND p.family_key <> dt.licensor_family
    AND p.company_name ~ ('(^|[^a-z0-9])' || dt.licensor_stem || '($|[^a-z0-9])');

  -- First tier per deal wins; within it, prefer the licensor's own row.
  WITH best AS (SELECT id, min(tier) AS tier FROM tmp_dl_hit GROUP BY id),
  ins AS (
    INSERT INTO public.radar_deal_program_links (deal_id, company_id, program_key, identifier, method)
    SELECT DISTINCT ON (h.id, h.program_key) h.id, h.company_id, h.program_key, h.tok, h.method
    FROM tmp_dl_hit h JOIN best b ON b.id = h.id AND b.tier = h.tier
    -- A fallback tier never adds to a deal the ledger already links (links are never removed here).
    WHERE h.tier = 10 OR NOT EXISTS (SELECT 1 FROM public.radar_deal_program_links l WHERE l.deal_id = h.id)
    ORDER BY h.id, h.program_key, h.own_row DESC, h.company_id
    ON CONFLICT (deal_id, program_key) DO NOTHING
    RETURNING program_key, method
  ),
  noted AS (INSERT INTO tmp_dl_new SELECT program_key FROM ins RETURNING 1)
  SELECT count(*) FILTER (WHERE method = 'program_identifier'),
         count(*) FILTER (WHERE method = 'drug_alias'),
         count(*) FILTER (WHERE method = 'licensee_program'),
         count(*) FILTER (WHERE method = 'unique_identifier'),
         count(*) FILTER (WHERE method = 'asset_name'),
         count(*) FILTER (WHERE method = 'inn_alias'),
         count(*) FILTER (WHERE method = 'licensor_name')
    INTO v_t1, v_t2, v_t3, v_t4, v_t5, v_t6, v_t7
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
    'linked_existing', v_t1 + v_t2 + v_t3 + v_t4 + v_t5 + v_t6 + v_t7,
    'program_identifier', v_t1, 'drug_alias', v_t2, 'licensee_program', v_t3, 'unique_identifier', v_t4,
    'asset_name', v_t5, 'inn_alias', v_t6, 'licensor_name', v_t7,
    'programs_created', v_created);
END;
$function$;

COMMENT ON FUNCTION public.radar_link_deals() IS
  'Links deals (license, option, collaboration, acquisition, co_development; canonical, not rejected/flagged) to Radar programs, first tier wins: program_identifier, asset_name, drug_alias / inn_alias, licensee_program, unique_identifier, licensor_name; creates deal-only programs when no company holds the identifier. Migrations 192/193/196/208/211.';
