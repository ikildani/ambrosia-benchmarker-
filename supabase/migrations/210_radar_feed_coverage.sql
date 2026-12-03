-- 210: feed coverage (classified / therapeutic area) and wrong SEC CIKs (Dec 2 2026).
--
-- Measured read-only on Dec 2 2026 (feed = radar_qa_scorecard_stats tmp_sc_feed, 39,657 programs):
-- classified 37,351 (94.2%), therapeutic area 37,614 (94.8%), drug_master linked 35,190 (88.7%).
-- Not classified: needs_review 1,771 (every one parked by the model below confidence 40), unclassified 497,
-- skipped 38. Of the needs_review rows, 1,172 are confidence-0 refusals ("not a drug": devices,
-- procedures, questionnaires, supplements, arm labels, comparator descriptors, imaging agents under the
-- v1 prompt) and ~550 are healthy-volunteer Phase 1 code names whose indication and mechanism are not
-- disclosed anywhere we read (honestly unknown; left). The classifier has had no AI budget all day
-- (max_requests 0) and its no-budget queue is head-of-line blocked: see lib/radar/classify.ts.
--
-- 1. radar_mark_declined_programs(): a primary row the model refused at confidence 0 with every field
--    null, whose name carries no development code and no radiolabel and does not resolve to a trusted
--    registry drug, leaves the feed when the model's own rationale says what it is:
--      - comparator / backbone / background / rescue / probe-cocktail descriptors -> comparator_or_background
--        (rule background_or_placebo, kept by the migration 181 trigger);
--      - devices, procedures, questionnaires, supplements, foods, cosmetics, consumer products, assays,
--        biospecimens, placebo or arm labels -> not_a_program (rule not_a_program, as 197b / 203c).
--    Botanical / traditional Chinese medicine, contrast media, sealants, thrombin, plasma, tissue and
--    graft products, vaccines, antigens and imaging agents are NOT marked (licensable products the v1
--    prompt declined; they stay in needs_review). Dry run Dec 2: 377 not_a_program + 129 comparator, a
--    90-row random sample read by hand: toothpaste, scalp cooling, PGD, microneedling, bowel prep, CYP
--    probe cocktails, "Other anti-cancer therapy" ... Hourly from asset-classify after radar_mark_non_programs.
-- 2. Radiolabeled imaging agents the v1 prompt declined (confidence 0, prompt classify-v1, radiolabel in
--    the name) go back to 'unclassified' for classify-v2 (203c requeued only rows whose rationale said
--    "imaging"). Dry run: see PR. AI: ~10 requests ($0.07 each) once.
-- 3. radar_ta_keywords: 'candid' matched "candidate" (ART21934 -> infectious) and 'skin' matched
--    "dyskinesia" (BMY-14802 -> dermatology); both get word anchors. Conditions with an area in the
--    vocabulary that no keyword caught (long tail read from the TA-null feed rows' trial conditions):
--    warts, tinea, lice, tonsillitis, spasticity, tics, Tourette, restless legs, MCI, PSP, MSA, tobacco,
--    cannabis, venous insufficiency, orthostatic hypotension, sleep apnea, nasal polyps, melasma, facial
--    lines, colonoscopy prep, fecal incontinence, hemorrhoids, urea-cycle / OTC deficiency, porphyria,
--    glycogen storage, myotonic and muscular dystrophy, Chinese condition terms (瘤, 咽炎, 感冒, 疼痛 ...).
--    Urology (ED, BPH, LUTS, incontinence), ENT (hearing loss, tinnitus) and dental have no area in the
--    13-value vocabulary and stay empty (~150 feed rows): adding an area is a product decision.
-- 4. radar_infer_ta(): new last step 'disclosure_excerpt': a pipeline-page / filing excerpt of at most
--    200 characters that names the asset and matches exactly one area ("BEBT-730 URAT1 Hyperuricemia /
--    gout", "VNX-102 Multiple Myeloma 2026-Q1"). Longer abstracts are noisy and are not read.
-- 5. Wrong SEC CIKs: 44 companies whose stored CIK belongs to a non-health filer (SIC from SEC
--    submissions, Dec 2 2026; former names checked so renames such as EyePoint, Enlivex and Capstone stay),
--    plus Engrail Therapeutics -> GRAIL, Inc. The CIK, its sec_tickers listings, the XBRL financials and
--    Form D events written from it are removed. lib/ingestion/company-financials.ts matchCikEntry no
--    longer gives a life-science company name a non-life-science filer by name alone.
-- Apply after 207. Idempotent.

-- ── 1. model-declined rows that are not programs ─────────────────────────

CREATE OR REPLACE FUNCTION public.radar_is_radiolabel_named(p_name text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $function$
  SELECT coalesce(p_name, '') ~* '(\[\s*\d{1,3}\s*[a-z]{1,2}\s*\]|\m(18|68|64|99m|111|89|123|124|131|177|11|13|15|82|201)\s*-?\s*(f|ga|cu|tc|in|zr|i|lu|c|n|o|rb|tl)\M|\m(f|ga|cu|tc|in|zr|i|lu|c|rb)\.?\s*-?\s*(18|68|64|99m|111|89|123|124|131|177|11|82)\M|gallium|technetium|zirconium|indium|fluorine|florbeta|flortau|flutemet|fluciclovine|piflufolastat|tracer|radioligand|ioflupane|mibg)';
$function$;
COMMENT ON FUNCTION public.radar_is_radiolabel_named(text) IS
  'Radiolabeled diagnostic / imaging agent names (migration 210): [18F]X, 68Ga-X, X-Zr 89, tracers.';

CREATE OR REPLACE FUNCTION public.radar_mark_declined_programs(p_limit integer DEFAULT 5000)
RETURNS jsonb
LANGUAGE plpgsql
SET statement_timeout TO '120s'
AS $function$
DECLARE
  v_background integer := 0;
  v_non_program integer := 0;
BEGIN
  DROP TABLE IF EXISTS tmp_declined;
  CREATE TEMP TABLE tmp_declined ON COMMIT DROP AS
  SELECT a.id,
         coalesce(a.classification_evidence->'suggestion'->>'rationale', a.classification_evidence->>'rationale', '') AS r,
         (a.drug_resolution_status = 'resolved' AND EXISTS (
            SELECT 1 FROM public.drug_master d WHERE d.id = a.drug_master_id AND d.confidence >= 70)) AS trusted_drug
  FROM public.clinical_assets a
  WHERE a.program_primary
    AND a.classification_status IN ('needs_review', 'skipped')
    AND coalesce(a.classification_confidence, 0) = 0
    AND a.classification_model LIKE 'claude%'
    AND a.ownership_status NOT IN ('comparator_or_background', 'marketed_other', 'duplicate_program', 'not_a_program')
    AND NOT public.radar_has_dev_code(a.asset_name)
    AND NOT public.radar_is_radiolabel_named(a.asset_name)
  LIMIT GREATEST(coalesce(p_limit, 5000), 1);

  -- Licensable products the v1 prompt declined stay for the classifier.
  DELETE FROM tmp_declined
   WHERE r ~* '(botanical|herbal|traditional chinese|\mtcm\M|granule|decoction|kampo|ayurved|plant extract|contrast|gadolin|sealant|thrombin|plasma|tissue|acellular|allograft|amniotic|graft|vaccin|antigen|biologic|imaging|tracer|radiolabel|radiopharm|radioligand|radionuclide|radiotracer)';

  UPDATE public.clinical_assets a
     SET ownership_status = 'comparator_or_background',
         ownership_evidence = jsonb_build_object('rule', 'background_or_placebo', 'reason', 'model_declined_comparator',
                                                 'rationale', left(t.r, 200), 'previous', a.ownership_evidence, 'migration', '210'),
         ownership_checked_at = now()
    FROM tmp_declined t
   WHERE a.id = t.id
     AND t.r ~* '(concomitant|backbone|background|comparator|rescue|probe (drug|cocktail|substrate)|challenge agent|standard of care|supportive[- ]care)';
  GET DIAGNOSTICS v_background = ROW_COUNT;

  UPDATE public.clinical_assets a
     SET ownership_status = 'not_a_program',
         ownership_evidence = jsonb_build_object('rule', 'not_a_program', 'reason', 'model_declined_non_drug',
                                                 'rationale', left(t.r, 200), 'previous', a.ownership_evidence, 'migration', '210'),
         ownership_checked_at = now()
    FROM tmp_declined t
   WHERE a.id = t.id
     AND NOT t.trusted_drug
     AND a.ownership_status <> 'comparator_or_background'
     AND t.r ~* '(not a (specific |single |discrete |distinct |named |therapeutic |pharmaceutical |classifiable |pharmacologic(al)? |novel )?(drug|asset|program|therapeutic|investigational|intervention|medicine|product))|device|procedur|surg(ery|ical)|behavio|questionnaire|survey|dietary|supplement|\mfood|nutrition|cosmetic|consumer|toothpaste|oral hygiene|diagnostic (assay|test|kit|procedure|tool)|biomarker|sample|specimen|assay|software|exercise|digital|placebo|arm label|dose group|generic label|label for|study arm|cohort label|radiotherapy|radiation therapy';
  GET DIAGNOSTICS v_non_program = ROW_COUNT;

  RETURN jsonb_build_object('comparator_or_background', v_background, 'not_a_program', v_non_program);
END;
$function$;

COMMENT ON FUNCTION public.radar_mark_declined_programs(integer) IS
  'Primary rows the classifier refused at confidence 0 whose rationale says comparator / non-drug leave the feed (migration 210); asset-classify cron, hourly.';
REVOKE ALL ON FUNCTION public.radar_mark_declined_programs(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.radar_mark_declined_programs(integer) TO service_role;

SELECT public.radar_mark_declined_programs(5000);

-- ── 1b. classify from an already-classified same-drug sibling (no model) ─
-- The classifier only reuses a same-drug answer inside one model batch. With no AI budget (every run
-- on Dec 2 had max_requests 0) its 200-row no-model queue re-reads the same rows each hour and writes
-- nothing. 327 unclassified feed rows (15,330 primary rows universe-wide) share a resolved drug with a row the model classified at >= 60.
-- Drug-level fields (modality, target, class, mechanism) are filled where empty from the best such
-- sibling; area and indication only where empty; confidence capped at 75; model tag ':sibling'
-- (same contract as planSiblingPatch in lib/radar/classify.ts). Nothing is overwritten.

CREATE OR REPLACE FUNCTION public.radar_classify_from_siblings(p_limit integer DEFAULT 5000)
RETURNS jsonb
LANGUAGE plpgsql
SET statement_timeout TO '120s'
AS $function$
DECLARE
  v_n integer := 0;
BEGIN
  WITH q AS (
    SELECT a.id, a.drug_master_id
    FROM public.clinical_assets a
    WHERE a.classification_status = 'unclassified'
      AND a.program_primary
      AND a.drug_resolution_status = 'resolved'
      AND a.drug_master_id IS NOT NULL
      AND a.ownership_status NOT IN ('comparator_or_background', 'marketed_other', 'duplicate_program', 'not_a_program')
    ORDER BY (a.owner_type = 'industry') DESC, a.score_rank DESC NULLS LAST, a.id
    LIMIT GREATEST(coalesce(p_limit, 5000), 1)
  ),
  rep AS (
    SELECT DISTINCT ON (q.id) q.id AS target_id, s.id AS rep_id, s.asset_name AS rep_name, s.company_name AS rep_company,
           s.classification_model, s.classification_confidence, s.modality, s.target, s.target_class, s.moa_short,
           s.mechanism, s.therapeutic_area, s.indication_category, s.indication_specific
    FROM q
    JOIN public.clinical_assets s ON s.drug_master_id = q.drug_master_id AND s.id <> q.id
    WHERE s.classification_status = 'classified'
      AND s.classification_confidence >= 60
      AND s.classification_model LIKE 'claude%'
      AND s.classification_model NOT LIKE '%:sibling'
    ORDER BY q.id, s.classification_confidence DESC, coalesce(s.trial_count, 0) DESC, s.id
  )
  UPDATE public.clinical_assets a
     SET classification_status = 'classified',
         classified_at = now(),
         classification_confidence = LEAST(r.classification_confidence, 75),
         classification_model = r.classification_model || ':sibling',
         classification_evidence = jsonb_build_object(
           'version', 'classify-v2', 'model', r.classification_model || ':sibling', 'decided_by', 'sibling',
           'sibling_of', r.rep_id, 'rationale', left('same drug as ' || coalesce(r.rep_name, '') || ' (' || coalesce(r.rep_company, '') || ')', 160),
           'nct_ids', to_jsonb(coalesce(a.nct_ids, '{}')), 'previous', a.classification_evidence, 'migration', '210'),
         modality = CASE WHEN a.modality IS NULL OR lower(trim(a.modality)) IN ('other', 'unknown', '') THEN coalesce(r.modality, a.modality) ELSE a.modality END,
         target = coalesce(a.target, r.target),
         target_class = coalesce(a.target_class, r.target_class),
         moa_short = coalesce(a.moa_short, r.moa_short),
         mechanism = coalesce(a.mechanism, r.mechanism),
         therapeutic_area = coalesce(a.therapeutic_area, r.therapeutic_area),
         therapeutic_area_source = CASE WHEN a.therapeutic_area IS NULL AND r.therapeutic_area IS NOT NULL THEN 'drug_siblings' ELSE a.therapeutic_area_source END,
         indication_category = coalesce(a.indication_category, r.indication_category),
         indication_specific = coalesce(a.indication_specific, r.indication_specific),
         updated_at = now()
    FROM rep r
   WHERE a.id = r.target_id AND a.classification_status = 'unclassified';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('classified_from_sibling', v_n);
END;
$function$;

COMMENT ON FUNCTION public.radar_classify_from_siblings(integer) IS
  'Unclassified primary rows take drug-level fields from a same-drug row the model classified at >= 60 (migration 210); asset-classify cron, hourly, no AI.';
REVOKE ALL ON FUNCTION public.radar_classify_from_siblings(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.radar_classify_from_siblings(integer) TO service_role;

SELECT public.radar_classify_from_siblings(20000);

-- ── 2. imaging agents the v1 prompt declined go back to the classifier ───

UPDATE public.clinical_assets a
   SET classification_status = 'unclassified',
       classification_evidence = coalesce(a.classification_evidence, '{}'::jsonb)
                                 || jsonb_build_object('requeued_for_prompt', 'classify-v2', 'previous_status', a.classification_status,
                                                      'rule_skip_overridden', true, 'requeued_by', '210')
 WHERE a.program_primary
   AND a.owner_type = 'industry'
   AND a.classification_status = 'needs_review'
   AND coalesce(a.classification_confidence, 0) = 0
   AND coalesce(a.classification_evidence->>'version', '') = 'classify-v1'
   AND a.phase NOT IN ('phase_4', 'not_applicable', 'unknown')
   AND a.ownership_status NOT IN ('comparator_or_background', 'marketed_other', 'duplicate_program', 'not_a_program')
   AND public.radar_is_radiolabel_named(a.asset_name)
   AND a.asset_name !~* '(contrast|gadolin|iodixanol|iohexol|iopamidol|urea|breath test)';

-- ── 3. therapeutic-area keywords ─────────────────────────────────────────

UPDATE public.radar_ta_keywords SET pattern = replace(pattern, '|candid|', '|candid(a|iasis|emia)|')
 WHERE therapeutic_area = 'infectious_disease' AND position('|candid|' IN pattern) > 0;
UPDATE public.radar_ta_keywords SET pattern = replace(pattern, '|skin|', '|\mskin|')
 WHERE therapeutic_area = 'dermatology' AND position('|skin|' IN pattern) > 0;

DO $kw$
DECLARE
  adds constant jsonb := jsonb_build_object(
    'oncology', '瘤|恶性|malignant pleural effusion',
    'infectious_disease', 'onychomycosis|tinea|\mwarts?\M|verruca|condyloma|pediculosis|\mlice\M|louse|otomycosis|septic shock|tonsillitis|sore throat|咽炎|肝炎|感冒|\mvih\M|nasal colonisation',
    'hematology', 'blood loss|hypovolemi|plasma volume|止血|clonal hematopoiesis|thrombasthenia|贫血|hypoplasminogen',
    'neurology', 'spasticity|\mtics?\M|tic disorder|tourette|restless legs|sleep disorder|somnolence|cognitive (impairment|dysfunction)|\mmci\M|supranuclear palsy|multiple system atrophy|angelman|fragile x|neuromuscular block|sedation|tobacco|nicotine|cannabis|anorexia nervosa|facial paralysis|nerve (injur|lesion|discontinu)|偏头痛|疼痛|镇痛|三叉神经|cerebral edema|neuroinflammation',
    'cardiovascular', 'venous (insufficiency|disease|disorder)|varicose|thromboangiitis|orthostatic hypotension|iliac artery|aortoiliac|vascular diseases|arterial stenosis|ischemia reperfusion',
    'metabolic', '高脂血症|血脂异常|vitamin d (and calcium )?deficiency|维生素d|dislipid|sitosterolemia|nutritional and metabolic diseases',
    'immunology', 'synovitis|类风湿|complement[- ]mediated|immune system disorder|primary immunodeficiency|cryopyrin|interferonopath',
    'respiratory', 'sleep apn|nasal (congestion|obstruction|polyp)|咳嗽|哮喘|支气管|气管',
    'dermatology', 'hyperpigmentation|melasma|sunburn|facial lines|nasolabial|submental|rhytid|face-lift|mid face volume|baldness|grey hair|panniculopathy|cellulite',
    'ophthalmology', 'optic neur|眼科|dry eye',
    'gastroenterology', 'colonoscopy|fecal incontinen|anal fissure|hemorrhoid|haemorrhoid|痔|ascit|liver failure|肝衰竭|bloating|胃炎|胃食管|溃疡性结肠炎|digestive system',
    'womens_health', '阴道|uterine leiomyom|premature (birth|labou?r)|labou?r, premature|assisted reproduction',
    'rare_disease', 'urea cycle|ornithine transcarbamylase|protoporphyria|glycogen storage|myotonic dystrophy|muscular dystroph|mitochondrial disease|neurofibromatosis|alstr[oö]m|prader-willi|telomere biology|congenital, hereditary');
  k text;
BEGIN
  FOR k IN SELECT jsonb_object_keys(adds) LOOP
    UPDATE public.radar_ta_keywords t
       SET pattern = left(t.pattern, length(t.pattern) - 1) || '|' || (adds->>k) || ')'
     WHERE t.therapeutic_area = k
       AND right(t.pattern, 1) = ')'
       AND position(split_part(adds->>k, '|', 1) IN t.pattern) = 0;
  END LOOP;
END
$kw$;

-- ── 4. radar_infer_ta: disclosure-excerpt step ───────────────────────────

CREATE OR REPLACE FUNCTION public.radar_infer_ta(p_limit integer DEFAULT 20000)
RETURNS jsonb
LANGUAGE plpgsql
SET statement_timeout TO '240s'
AS $function$
DECLARE
  v_conditions integer := 0;
  v_indication integer := 0;
  v_siblings integer := 0;
  v_name integer := 0;
  v_excerpt integer := 0;
BEGIN
  DROP TABLE IF EXISTS tmp_ta_todo;
  CREATE TEMP TABLE tmp_ta_todo ON COMMIT DROP AS
  SELECT a.id, a.nct_ids, a.drug_master_id, a.indication_specific, a.indications_all, a.asset_name,
         a.program_name, a.moa_short, a.mechanism, a.disclosure_excerpt
  FROM public.clinical_assets a
  WHERE a.therapeutic_area IS NULL AND a.program_primary AND a.owner_type = 'industry'
    AND a.ownership_status NOT IN ('comparator_or_background', 'marketed_other', 'duplicate_program', 'not_a_program')
  ORDER BY a.score_rank DESC NULLS LAST, a.id
  LIMIT GREATEST(coalesce(p_limit, 20000), 1);

  DROP TABLE IF EXISTS tmp_ta_pick;
  CREATE TEMP TABLE tmp_ta_pick (id uuid PRIMARY KEY, therapeutic_area text, source text) ON COMMIT DROP;

  INSERT INTO tmp_ta_pick
  SELECT DISTINCT ON (v.id) v.id, v.therapeutic_area, 'trial_conditions'
  FROM (
    SELECT t.id, k.therapeutic_area, k.priority, count(*) AS n
    FROM tmp_ta_todo t
    JOIN public.company_trials ct ON ct.nct_id = ANY (t.nct_ids)
    CROSS JOIN LATERAL unnest(ct.conditions) c
    JOIN public.radar_ta_keywords k ON public.radar_ta_text(c) ~* k.pattern
    WHERE cardinality(coalesce(t.nct_ids, '{}')) > 0
    GROUP BY 1, 2, 3
  ) v
  ORDER BY v.id, v.n DESC, v.priority;
  GET DIAGNOSTICS v_conditions = ROW_COUNT;

  INSERT INTO tmp_ta_pick
  SELECT DISTINCT ON (v.id) v.id, v.therapeutic_area, 'indication_text'
  FROM (
    SELECT t.id, k.therapeutic_area, k.priority, count(*) AS n
    FROM tmp_ta_todo t
    CROSS JOIN LATERAL unnest(array_remove(ARRAY[t.indication_specific] || coalesce(t.indications_all, '{}'), NULL)) i
    JOIN public.radar_ta_keywords k ON public.radar_ta_text(i) ~* k.pattern
    WHERE NOT EXISTS (SELECT 1 FROM tmp_ta_pick p WHERE p.id = t.id)
    GROUP BY 1, 2, 3
  ) v
  ORDER BY v.id, v.n DESC, v.priority;
  GET DIAGNOSTICS v_indication = ROW_COUNT;

  INSERT INTO tmp_ta_pick
  SELECT v.id, v.therapeutic_area, 'drug_siblings'
  FROM (
    SELECT t.id, s.therapeutic_area, count(*) AS n,
           sum(count(*)) OVER (PARTITION BY t.id) AS total,
           row_number() OVER (PARTITION BY t.id ORDER BY count(*) DESC, s.therapeutic_area) AS rk
    FROM tmp_ta_todo t
    JOIN public.drug_master d ON d.id = t.drug_master_id AND coalesce(d.confidence, 0) >= 65
    JOIN public.clinical_assets s ON s.drug_master_id = t.drug_master_id AND s.id <> t.id
     AND s.therapeutic_area IS NOT NULL
     AND coalesce(s.therapeutic_area_source, 'trial_conditions') IN ('trial_conditions')
    WHERE NOT EXISTS (SELECT 1 FROM tmp_ta_pick p WHERE p.id = t.id)
    GROUP BY t.id, s.therapeutic_area
  ) v
  WHERE v.rk = 1 AND v.n >= 0.6 * v.total;
  GET DIAGNOSTICS v_siblings = ROW_COUNT;

  INSERT INTO tmp_ta_pick
  SELECT DISTINCT ON (t.id) t.id, k.therapeutic_area, 'program_name'
  FROM tmp_ta_todo t
  JOIN public.radar_ta_keywords k
    ON public.radar_ta_text(concat_ws(' ', t.asset_name, t.program_name, t.moa_short, t.mechanism)) ~* k.pattern
  WHERE NOT EXISTS (SELECT 1 FROM tmp_ta_pick p WHERE p.id = t.id)
  ORDER BY t.id, k.priority;
  GET DIAGNOSTICS v_name = ROW_COUNT;

  -- Migration 210: a short disclosure excerpt (pipeline-page row, filing line) that names the asset and
  -- matches exactly one area. Long abstracts mention other diseases and are not read.
  INSERT INTO tmp_ta_pick
  SELECT t.id, min(k.therapeutic_area), 'disclosure_excerpt'
  FROM tmp_ta_todo t
  JOIN public.radar_ta_keywords k ON public.radar_ta_text(t.disclosure_excerpt) ~* k.pattern
  WHERE t.disclosure_excerpt IS NOT NULL
    AND length(t.disclosure_excerpt) <= 200
    AND position(lower(t.asset_name) IN lower(t.disclosure_excerpt)) > 0
    AND NOT EXISTS (SELECT 1 FROM tmp_ta_pick p WHERE p.id = t.id)
  GROUP BY t.id
  HAVING count(DISTINCT k.therapeutic_area) = 1;
  GET DIAGNOSTICS v_excerpt = ROW_COUNT;

  UPDATE public.clinical_assets a
     SET therapeutic_area = p.therapeutic_area,
         therapeutic_area_source = p.source
    FROM tmp_ta_pick p
   WHERE a.id = p.id AND a.therapeutic_area IS NULL;

  RETURN jsonb_build_object(
    'candidates', (SELECT count(*) FROM tmp_ta_todo),
    'trial_conditions', v_conditions,
    'indication_text', v_indication,
    'drug_siblings', v_siblings,
    'program_name', v_name,
    'disclosure_excerpt', v_excerpt
  );
END;
$function$;

SELECT public.radar_infer_ta(20000);

-- ── 5. wrong SEC CIKs ────────────────────────────────────────────────────

DROP TABLE IF EXISTS tmp_bad_cik;
CREATE TEMP TABLE tmp_bad_cik (company_id uuid PRIMARY KEY, cik text NOT NULL);
INSERT INTO tmp_bad_cik (company_id, cik) VALUES
('0206677b-c693-40d2-8614-d480e4c486da'::uuid,'1985273'),('04520e28-69c0-49c0-971d-62442dc1ffcb'::uuid,'1783407'),('13a0e2c7-7531-4e5b-a1fa-8a94d1b78a37'::uuid,'1624517'),('13ccdf22-1461-46ed-b7ae-36c553dae4b3'::uuid,'1866692'),('2f6be13b-5149-4169-9d41-ce51e53d353f'::uuid,'1534708'),('34fb328a-ea04-45a3-b5bf-2d2b01969b21'::uuid,'1061069'),('37d032db-f2df-4297-845f-4c22494666a7'::uuid,'1783407'),('3b29cc88-ebf2-45f3-94df-687b7d376164'::uuid,'2028707'),('42d8db34-58f3-4bde-89ce-13301cee8840'::uuid,'1341766'),('44d39892-14e0-4804-acea-7de361544b5b'::uuid,'749098'),('5047c46f-55ba-466a-b9ce-a615c779d83c'::uuid,'1705843'),('53e50e60-c1f0-4ac4-a36a-1fd3748779f1'::uuid,'2020027'),('566b226d-da64-4e64-a23e-fd7baf37b338'::uuid,'1612630'),('57ed0530-2be7-4913-88ed-deaa4fa5b3d2'::uuid,'1095073'),('60cc89d0-3d5f-4441-9e99-f49708ab04f5'::uuid,'1666175'),('69af705d-1393-49bc-8d84-f295107429c1'::uuid,'2055116'),('73b79833-25cc-4b71-9cd4-620f2ebaa6ef'::uuid,'1953366'),('741d2124-c5c0-463f-955f-9b82df37927b'::uuid,'1499543'),('7611e275-223a-47f6-8e5e-7e12e6169e7a'::uuid,'2027360'),('83273d50-4bfb-4281-9183-21f933ce362b'::uuid,'1556739'),('8e513d09-515c-44a2-b24b-7ac720f3a075'::uuid,'1581804'),('91e21c7b-f4a0-42cb-9943-635bb95d229b'::uuid,'1477720'),('9768445a-2ae9-48d1-8c07-3c94b83ecc3c'::uuid,'913277'),('977a365f-1c7e-4c4a-be4f-48ad50761456'::uuid,'1116132'),('97f3ecba-875c-49f0-a0c5-fea9a04b5748'::uuid,'726854'),('9a803c67-e25f-404c-ba6a-9c59a239194c'::uuid,'726854'),('9a9769ed-1a0a-4ed0-8560-23c14c3d32d5'::uuid,'827052'),('9a9b877c-68bb-485a-8965-631fab933d8e'::uuid,'26780'),('9fa20ebd-1833-4343-868f-4f983fe0e7c9'::uuid,'1109345'),('b320822f-4dbb-4373-822f-18b1994c5099'::uuid,'1262823'),('c1481e7b-3263-48fe-b929-768c69603ba4'::uuid,'1699963'),('cbdaabea-096a-4532-961c-8ba163a812da'::uuid,'1971213'),('cf88563a-f009-4036-8665-0970ce547ef9'::uuid,'2028707'),('d2f29e8a-7571-4377-9a0a-c9372064395e'::uuid,'1670076'),('d4a55df5-54bb-4ac1-97d0-69d841c3c0b9'::uuid,'1069878'),('da99bd12-9edd-4042-8be0-32b182df28ed'::uuid,'1670076'),('e3c76c49-0490-4d45-9402-8a10e9b6fca5'::uuid,'899751'),('ea58dfae-a85e-47b1-8a50-104807116ec0'::uuid,'1903995'),('edb72ef4-8bb0-4355-991a-f09b612faa90'::uuid,'1903995'),('f00c649e-6f81-417e-a2ee-7834fdc25d5c'::uuid,'827052'),('f1222959-c8fd-40b3-ada6-b5083c0ce12f'::uuid,'5513'),('f265d188-9070-459e-bbe5-c5c652ecabf5'::uuid,'913277'),('fc7d0a60-aa0f-4651-9221-352489928e55'::uuid,'866374'),('52c04dee-87e1-413f-b350-410feeb05856'::uuid,'1699031');

DELETE FROM public.company_financials f USING tmp_bad_cik b
 WHERE f.company_id = b.company_id AND ltrim(coalesce(f.cik, b.cik), '0') = b.cik;
DELETE FROM public.company_financing_events e USING tmp_bad_cik b
 WHERE e.company_id = b.company_id AND ltrim(coalesce(e.filer_cik, ''), '0') = b.cik;
DELETE FROM public.company_listings l USING tmp_bad_cik b
 WHERE l.company_id = b.company_id AND l.source = 'sec_tickers';
UPDATE public.companies c
   SET cik = NULL
  FROM tmp_bad_cik b
 WHERE c.id = b.company_id AND ltrim(c.cik, '0') = b.cik;

DROP TABLE tmp_bad_cik;
