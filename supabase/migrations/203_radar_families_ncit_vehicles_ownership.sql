-- 203: duplicate programs, ownership and drug identity: four root causes behind the Dec 1 2026 scorecard
--      (9 duplicates in the top 1,000, target 5; top-500 originator share 96.8%, target 98%).
--
-- The 9 duplicates, measured read-only on Dec 1 (definition: radar_qa_scorecard_stats top1k_duplicates):
--   Adarx / Generate / Alnylam "0.9% sodium chloride", "Sterile normal saline"   placebo vehicle as a program -> B
--   BrightGene BGM0504 / 博瑞新创 BGM0504          subsidiary; relations exist, family never formed      -> A
--   Telix 4-L-[131I]iodo-phenylalanine / 131I-IPA  two drug_master rows for one NCIt concept (C171348)   -> D
--   Verastem VS-7375 / GenFleet GFH375             licensee; later_sponsor blocked by the script test    -> C1
--   Verdiva VRB-101 / Sciwind ecnoglutide          licensee; later_sponsor blocked by its own VRB series -> C2
--   Immunovant / Harbour BioMed batoclimab         two territorial licensees of HanAll: left (distinct programs)
--   Lantheus / Radiopharm LNTH-2403                co-development, no deal on record: left
--   Parabilis / Oncolytics trifluridine+tipiracil  Lonsurf as backbone, combination node lacks approval: left
--
-- A. radar_refresh_company_families dropped every relation whose two companies both had company_type NULL:
--    NOT (source IN (...) AND NULL = 'large_pharma' AND NULL = 'large_pharma') is NULL, and WHERE drops
--    NULL. The guard was meant to stop only two large-pharma rows fusing on a model / domain inference.
--    656 of 801 accepted email_domain + model relations never reached a family (263 / 271 email_domain,
--    393 / 530 model). This was fixed live on Nov 19 (193d_company_families_null_guard, PR #129, never
--    merged) and regressed when 199b re-created the function from the unfixed 193 body; the root order
--    (NULL company_type sorting first under DESC) regressed with it. Both are patched again here. With the fix: 821 company rows join a family, 2,397 -> 2,659 families, largest
--    family 49 (Sanofi), none over the 150 cap. Families formed: Sinopharm subsidiaries (国药集团 x15),
--    China Resources Double-Crane (华润双鹤 x11), Kelun, Yangtze River, CR Sanjiu + Kunming Pharma,
--    Simcere, Tasly, Sinovac, CSPC, BrightGene ...; every family sampled was one corporate group.
--    Families feed programs (one program per family), ownership (the originator's family is the
--    originator), availability and company signals (a family parent's financials count).
--
-- B. radar_is_comparator_named: saline / sodium chloride / water-for-injection / isotonic-solution
--    vehicles. 59 feed programs match today (49 of them unclassified or needs_review); all 59 are
--    diluents or placebo vehicles ("0.9% Sodium Chloride Injection BP", "Natriumklorid Fresenius Kabi",
--    "sterile isotonic solution", "Dextrose, 5% in Water"). Hypertonic saline is not matched.
--    Mirrored in lib/radar/ownership.ts (VEHICLE_NAME_RE).
--
-- C. radar_apply_ownership:
--    C1. later_sponsor compared scripts per family with bool_or: a family with one Chinese-name row
--        (GenFleet + 劲方医药) counted as Chinese, so a Latin-script licensee never matched it. Migration
--        202 kept the script test to avoid treating a Chinese-name twin of the originator as a licensee;
--        a family that already holds a Latin-script row is not that case. A Latin candidate now matches
--        a family that has any Latin-script row; a Chinese-name candidate still needs a Chinese-name row.
--    C2. later_sponsor gave way to two or more originator rows with the candidate's code prefix. A
--        licensee that renames in-licensed drugs into its own series (Verdiva VRB-101/-102 = Sciwind
--        ecnoglutide) creates that count itself. When the drug is a registry identity (node confidence
--        >= 80, i.e. GSRS / ChEMBL / NCIt, not an internal node keyed on a name), the earlier sponsor
--        family wins over the prefix count, as 202 already did for trusted originators.
--    C3. sponsor_unknown_arm required a matched intervention with an unknown arm role. A code-named
--        program whose trial interventions did not match its name key (dose suffixes, "Monoclonal
--        antibody JST-010", "ACI-7104.056 at Dose A") fell to no_arm_evidence ('unknown') although
--        nothing else touches the drug. Same rule now also applies when no intervention matched, if
--        the row sits on a single-agent drug node (so "no other family holds it" is testable) whose
--        recorded originator, even below the trust threshold, is absent or the holder's own family.
--    Dry run on the top 2,000 feed rows (Dec 1): C1+C2 move 10 rows to later_sponsor, 7 of them real
--    in-licensed drugs (Viking VK2809 <- Ligand, Vor telitacicept <- RemeGen, ArriVent furmonertinib
--    <- Allist, Acrivon ACR-368 <- Lilly, Axsome AXS-12 <- Pfizer, Lantern LP-300 <- BioNumerik,
--    Verdiva VRB-101 <- Sciwind); the 3 misses ride on errors elsewhere (SAB-176 node also holds a
--    Cinclus "X842" row; Hemay subsidiaries outside one family; methotrexate node without approval).
--    C3 moves 11 rows to originator: AC Immune ACI-7104 / ACI-19764, Legend LCAR-HL30 / LUCAR-20SP /
--    LUCAR-G39D, Evotec JST-010 / JST-018, Tenax TNX-103, Parabilis FOG-001, BioMarin INZ-701 (owned
--    since the Inozyme acquisition); 1 miss, a second "Verdiva Bio" company row on an internal VRB-101
--    node. The filters keep out Lantheus [18F]PI-2620 (no drug node; in-licensed from Life Molecular
--    Imaging), Innovent IBI351 + cetuximab (combination node) and BioNTech DB-1303/BNT323.
--    Mirrors lib/radar/ownership.ts deriveOwnership.
--
-- D. drug_master: 1,447 NCIt codes carry two or more rows (2,920 rows): the resolver's external-id
--    lookup checked UNII / ChEMBL / PubChem but not the NCIt code, so an NCIt-only hit inserted a new
--    row each time. Names agree in every group (one differs by a space); no group has conflicting UNII
--    or ChEMBL ids; no combination node is involved. radar_merge_ncit_duplicates() folds each group
--    into its strongest row (confidence, then linked assets, then oldest) and repoints assets, aliases,
--    owners, patents and combination components; when the group's originators sit in different
--    families (38 groups, e.g. Kelun vs Merck for SKB315) the merged originator is left NULL rather
--    than guessed. Links are kept as they are (an 'ambiguous' row keeps its node; the resolver's own
--    stale-ambiguous pass re-decides it against the single node). Migration 203b then adds a unique
--    index on ncit_code, and lib/radar/drug-master.ts looks the code up before inserting.
--    Dry run (Dec 1): 1,447 groups, 1,475 rows merged, 2,038 assets repointed (1,621 feed programs
--    touched), 431 combination nodes with a merged component, 1,876 'ambiguous' rows in the groups.
--
-- Rollout (see the PR): apply; select radar_merge_ncit_duplicates(false); select
-- radar_refresh_company_families(); then the ownership pass and the program refresh (cron or manual).
-- Patches edit live function bodies in place and raise if an anchor is missing (pattern of 198 / 202).

-- ── A. families ──────────────────────────────────────────────────────────

DO $patch$
DECLARE
  d text := pg_get_functiondef('public.radar_refresh_company_families(integer)'::regprocedure);
  patched text;
BEGIN
  IF position('migration 203' IN d) > 0 THEN
    RETURN;
  END IF;
  patched := replace(d,
    'AND c1.company_type = ''large_pharma'' AND c2.company_type = ''large_pharma'');',
    'AND coalesce(c1.company_type, '''') = ''large_pharma'' AND coalesce(c2.company_type, '''') = ''large_pharma'');
  -- migration 203: company_type NULL no longer drops the relation (NOT (... NULL ...) is NULL).');
  IF patched = d THEN
    RAISE EXCEPTION 'radar_refresh_company_families large_pharma anchor not found; patch by hand (migration 203)';
  END IF;
  d := patched;
  -- Root choice: NULL company_type sorted first under DESC, so an untyped row outranked the major.
  patched := replace(d, '(c.company_type = ''large_pharma'') DESC,', '(c.company_type = ''large_pharma'') DESC NULLS LAST,');
  IF patched = d THEN
    RAISE EXCEPTION 'radar_refresh_company_families root-order anchor not found; patch by hand (migration 203)';
  END IF;
  EXECUTE patched;
END
$patch$;

-- ── B. vehicles ──────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.radar_is_vehicle_named(p_name text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $function$
  SELECT coalesce(p_name, '') ~* '^\s*(sterile\s+|locally sourced\s+)?((normal|isotonic|physiologic(al)?|phosphate[- ]buffered|buffered)\s+)?(saline|sodium chloride|nacl|natriumklorid|natriumchlorid|cloruro de sodio|chlorure de sodium)\M'
      OR coalesce(p_name, '') ~* '^\s*(sterile\s+|locally sourced\s+)?(0[.,]9\s*%|isotonic)\s*(\(?w/v\)?\s*)?(sodium chloride|saline|nacl|natrium|solution)'
      OR coalesce(p_name, '') ~* '^\s*(sterile\s+)?(isotonic|sterile)\s+(solution|saline|diluent|water)\M'
      OR coalesce(p_name, '') ~* '^\s*(sterile\s+)?water for injections?\M'
      OR coalesce(p_name, '') ~* '^\s*(dextrose|glucose)\s*,?\s*(5|10)\s*%';
$function$;
COMMENT ON FUNCTION public.radar_is_vehicle_named(text) IS
  'Saline / sodium chloride / water-for-injection / isotonic / 5-10% dextrose vehicles (migration 203). Mirrors VEHICLE_NAME_RES in lib/radar/ownership.ts.';

CREATE OR REPLACE FUNCTION public.radar_is_comparator_named(p_name text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $function$
  SELECT coalesce(p_name, '') ~* '^(comparators?\M|placebo\M|standard[- ]of[- ]care|soc\M|control\M|vehicle\M|sham\M|best supportive care|no intervention|usual care|background therapy|watchful waiting|active surveillance|observation\M)'
      OR coalesce(p_name, '') ~* '(matching placebo|placebo[- ]matching|placebo to match|matched placebo|^the placebo\M|placebo presentation|^(tablets?|capsules?|injections?|solution|vials?) matching\M)'
      OR public.radar_is_vehicle_named(p_name)
      OR public.radar_is_placeholder_named(p_name);
$function$;

-- ── C. ownership ─────────────────────────────────────────────────────────

DO $patch$
DECLARE
  d text := pg_get_functiondef('public.radar_apply_ownership(integer, integer)'::regprocedure);
  patched text;
  step text;
BEGIN
  IF position('migration 203' IN d) > 0 THEN
    RETURN;
  END IF;
  -- C1: per-family Latin-script presence next to the existing Chinese-name flag.
  step := replace(d,
    E'AS cjk\n  FROM public.clinical_assets o',
    E'AS cjk,\n         bool_or(coalesce(oc.name, o.company_name, '''') !~ ''[一-鿿]'') AS latin  -- migration 203\n  FROM public.clinical_assets o');
  IF step = d THEN RAISE EXCEPTION 'radar_apply_ownership tmp_dm_fam anchor not found (migration 203)'; END IF;
  patched := replace(step, 'AND o.cjk = c.cjk', 'AND (o.cjk = c.cjk OR (NOT c.cjk AND o.latin))');
  IF patched = step THEN RAISE EXCEPTION 'radar_apply_ownership script anchor not found (migration 203)'; END IF;
  -- C2: a registry-identity drug's earlier sponsor family beats the candidate's own prefix count.
  step := patched;
  patched := replace(step,
    'WHEN later_sponsor AND code_prefix_originators < 2 THEN ''later_sponsor''',
    'WHEN later_sponsor AND (code_prefix_originators < 2 OR coalesce(originator_confidence, 0) >= 80) THEN ''later_sponsor''');
  IF patched = step THEN RAISE EXCEPTION 'radar_apply_ownership later_sponsor anchor not found (migration 203)'; END IF;
  -- C3: a code-named program with no matched intervention and nothing shared is the sponsor's, when
  --     it sits on a single-agent drug node (so "shared" could be tested) whose recorded originator,
  --     if any, is the holder's own family.
  step := patched;
  patched := replace(step,
    '(dm.max_phase = ''approved'' AND NOT COALESCE(dm.is_combination, false)) AS approved_single,',
    '(dm.max_phase = ''approved'' AND NOT COALESCE(dm.is_combination, false)) AS approved_single,
      COALESCE(dm.is_combination, false) AS dm_combination,  -- migration 203');
  IF patched = step THEN RAISE EXCEPTION 'radar_apply_ownership approved_single anchor not found (migration 203)'; END IF;
  step := patched;
  patched := replace(step,
    'WHEN unknown_arms > 0 AND experimental = 0 AND comparator = 0 AND has_code AND NOT shared THEN ''sponsor_unknown_arm''',
    'WHEN (unknown_arms > 0
              OR (matched = 0 AND drug_master_id IS NOT NULL AND NOT dm_combination
                  AND (coalesce(same_family, false) OR originator_company_id IS NULL)))
             AND experimental = 0 AND comparator = 0 AND has_code AND NOT shared THEN ''sponsor_unknown_arm''');
  IF patched = step THEN RAISE EXCEPTION 'radar_apply_ownership sponsor_unknown_arm anchor not found (migration 203)'; END IF;
  EXECUTE patched;
END
$patch$;

-- ── D. one drug_master row per NCIt code ────────────────────────────────

CREATE OR REPLACE FUNCTION public.radar_merge_ncit_duplicates(p_dry_run boolean DEFAULT true)
RETURNS jsonb
LANGUAGE plpgsql
SET statement_timeout TO '600s'
AS $function$
DECLARE
  v_groups integer;
  v_rows integer;
  v_assets integer;
  v_ambiguous integer;
  v_orig_conflicts integer;
BEGIN
  DROP TABLE IF EXISTS tmp_ncit_rank;
  CREATE TEMP TABLE tmp_ncit_rank ON COMMIT DROP AS
  SELECT d.id, d.ncit_code,
         row_number() OVER (PARTITION BY d.ncit_code
                            ORDER BY d.confidence DESC NULLS LAST,
                                     (SELECT count(*) FROM public.clinical_assets a WHERE a.drug_master_id = d.id) DESC,
                                     d.created_at, d.id) AS rn
  FROM public.drug_master d
  WHERE d.ncit_code IS NOT NULL AND NOT coalesce(d.is_combination, false)
    AND d.ncit_code IN (SELECT ncit_code FROM public.drug_master
                        WHERE ncit_code IS NOT NULL AND NOT coalesce(is_combination, false)
                        GROUP BY 1 HAVING count(*) > 1
                           AND count(DISTINCT unii) <= 1 AND count(DISTINCT chembl_id) <= 1);

  DROP TABLE IF EXISTS tmp_ncit_map;
  CREATE TEMP TABLE tmp_ncit_map ON COMMIT DROP AS
  SELECT r.id AS from_id, k.id AS to_id, r.ncit_code
  FROM tmp_ncit_rank r JOIN tmp_ncit_rank k ON k.ncit_code = r.ncit_code AND k.rn = 1
  WHERE r.rn > 1;
  CREATE INDEX ON tmp_ncit_map (from_id);

  -- What the keeper inherits: gaps filled from the merged rows; the originator only when every
  -- non-null originator in the group sits in one family.
  DROP TABLE IF EXISTS tmp_ncit_fill;
  CREATE TEMP TABLE tmp_ncit_fill ON COMMIT DROP AS
  SELECT r.ncit_code, k.id AS keeper,
         (array_agg(d.inn ORDER BY r.rn) FILTER (WHERE d.inn IS NOT NULL))[1] AS inn,
         (array_agg(d.unii ORDER BY r.rn) FILTER (WHERE d.unii IS NOT NULL))[1] AS unii,
         (array_agg(d.chembl_id ORDER BY r.rn) FILTER (WHERE d.chembl_id IS NOT NULL))[1] AS chembl_id,
         (array_agg(d.pubchem_cid ORDER BY r.rn) FILTER (WHERE d.pubchem_cid IS NOT NULL))[1] AS pubchem_cid,
         (array_agg(d.drugbank_id ORDER BY r.rn) FILTER (WHERE d.drugbank_id IS NOT NULL))[1] AS drugbank_id,
         (array_agg(d.cas_number ORDER BY r.rn) FILTER (WHERE d.cas_number IS NOT NULL))[1] AS cas_number,
         (array_agg(d.modality ORDER BY r.rn) FILTER (WHERE d.modality IS NOT NULL))[1] AS modality,
         (array_agg(d.target ORDER BY r.rn) FILTER (WHERE d.target IS NOT NULL))[1] AS target,
         (array_agg(d.mechanism ORDER BY r.rn) FILTER (WHERE d.mechanism IS NOT NULL))[1] AS mechanism,
         (array_agg(d.max_phase ORDER BY r.rn) FILTER (WHERE d.max_phase IS NOT NULL))[1] AS max_phase,
         CASE WHEN count(DISTINCT coalesce(oc.family_id, d.originator_company_id)) <= 1
              THEN (array_agg(d.originator_company_id ORDER BY r.rn) FILTER (WHERE d.originator_company_id IS NOT NULL))[1]
         END AS originator_company_id,
         count(DISTINCT coalesce(oc.family_id, d.originator_company_id)) > 1 AS originator_conflict,
         max(d.confidence) AS confidence
  FROM tmp_ncit_rank r
  JOIN tmp_ncit_rank k ON k.ncit_code = r.ncit_code AND k.rn = 1
  JOIN public.drug_master d ON d.id = r.id
  LEFT JOIN public.companies oc ON oc.id = d.originator_company_id
  GROUP BY r.ncit_code, k.id;

  SELECT count(*) INTO v_groups FROM tmp_ncit_fill;
  SELECT count(*) INTO v_rows FROM tmp_ncit_map;
  SELECT count(*) FILTER (WHERE originator_conflict) INTO v_orig_conflicts FROM tmp_ncit_fill;
  SELECT count(*) INTO v_assets FROM public.clinical_assets a JOIN tmp_ncit_map m ON m.from_id = a.drug_master_id;
  SELECT count(*) INTO v_ambiguous FROM public.clinical_assets a
  WHERE a.drug_resolution_status = 'ambiguous'
    AND a.drug_master_id IN (SELECT from_id FROM tmp_ncit_map UNION SELECT to_id FROM tmp_ncit_map);

  IF p_dry_run THEN
    RETURN jsonb_build_object('dry_run', true, 'groups', v_groups, 'rows_merged', v_rows,
                              'assets_repointed', v_assets, 'ambiguous_in_groups', v_ambiguous,
                              'originator_conflicts', v_orig_conflicts);
  END IF;

  INSERT INTO public.drug_aliases (drug_id, alias, alias_normalized, alias_type, source)
  SELECT m.to_id, al.alias, al.alias_normalized, al.alias_type, al.source
  FROM public.drug_aliases al JOIN tmp_ncit_map m ON m.from_id = al.drug_id
  ON CONFLICT (alias_normalized, drug_id) DO NOTHING;

  INSERT INTO public.drug_owners (drug_id, company_id, role, territory, evidence_type, evidence_id)
  SELECT m.to_id, o.company_id, o.role, o.territory, o.evidence_type, o.evidence_id
  FROM public.drug_owners o JOIN tmp_ncit_map m ON m.from_id = o.drug_id
  ON CONFLICT (drug_id, company_id, role, territory) DO NOTHING;

  -- drug_resolved_at moves so radar_apply_ownership re-derives these rows against the merged node.
  UPDATE public.clinical_assets a SET drug_master_id = m.to_id, drug_resolved_at = now()
  FROM tmp_ncit_map m WHERE a.drug_master_id = m.from_id;
  UPDATE public.clinical_assets a SET drug_resolved_at = now()
  WHERE a.drug_master_id IN (SELECT DISTINCT to_id FROM tmp_ncit_map);

  UPDATE public.company_patents p SET drug_master_id = m.to_id
  FROM tmp_ncit_map m WHERE p.drug_master_id = m.from_id;

  UPDATE public.drug_master d
     SET component_drug_ids = ARRAY(SELECT DISTINCT coalesce(m.to_id, x)
                                    FROM unnest(d.component_drug_ids) x
                                    LEFT JOIN tmp_ncit_map m ON m.from_id = x ORDER BY 1)
  WHERE d.component_drug_ids && ARRAY(SELECT from_id FROM tmp_ncit_map);

  DELETE FROM public.drug_master d USING tmp_ncit_map m WHERE d.id = m.from_id;

  UPDATE public.drug_master d
     SET inn = coalesce(d.inn, f.inn),
         unii = coalesce(d.unii, f.unii),
         chembl_id = coalesce(d.chembl_id, f.chembl_id),
         pubchem_cid = coalesce(d.pubchem_cid, f.pubchem_cid),
         drugbank_id = coalesce(d.drugbank_id, f.drugbank_id),
         cas_number = coalesce(d.cas_number, f.cas_number),
         modality = coalesce(d.modality, f.modality),
         target = coalesce(d.target, f.target),
         mechanism = coalesce(d.mechanism, f.mechanism),
         max_phase = coalesce(d.max_phase, f.max_phase),
         originator_company_id = CASE WHEN f.originator_conflict THEN NULL
                                      ELSE coalesce(d.originator_company_id, f.originator_company_id) END,
         confidence = greatest(d.confidence, f.confidence),
         updated_at = now()
  FROM tmp_ncit_fill f WHERE d.id = f.keeper;

  RETURN jsonb_build_object('dry_run', false, 'groups', v_groups, 'rows_merged', v_rows,
                            'assets_repointed', v_assets, 'ambiguous_in_groups', v_ambiguous,
                            'originator_conflicts', v_orig_conflicts);
END;
$function$;

COMMENT ON FUNCTION public.radar_merge_ncit_duplicates(boolean) IS
  'Folds drug_master rows that share an NCIt code into one (migration 203). Dry run by default.';
REVOKE ALL ON FUNCTION public.radar_merge_ncit_duplicates(boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.radar_merge_ncit_duplicates(boolean) TO service_role;
