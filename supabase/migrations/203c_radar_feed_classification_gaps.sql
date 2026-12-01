-- 203c: why 2,272 feed programs are not 'classified' and 2,161 have no therapeutic area (Dec 1 2026,
--       feed classified 94.2%, TA 94.5%, target 98% each).
--
-- Measured read-only on Dec 1, feed rows not 'classified': needs_review 1,941 (every one parked by the
-- model at confidence < 40), unclassified 275 (new rows from the historical ingest, 70-90 a day, which
-- the cron drains), skipped 35. The needs_review rows by the model's own rationale: healthy-volunteer
-- Phase 1 with undisclosed target or indication 549 (honestly unknown; left), diagnostics and imaging
-- 422, non-drug products 337 (toothpaste, PRP, parenteral nutrition, skin prep, prick tests ...),
-- other 362, comparator / generic arm text 157, saline and other vehicles 110 (handled by 203's
-- radar_is_comparator_named). The classifier spends ~$1-2 a day and is budget-blocked most runs.
--
-- 1. radar_mark_non_programs(): a feed row the model already declined (needs_review or skipped) whose
--    name is a non-drug product is not a program: oral-care products, platelet-rich plasma and fillers,
--    parenteral nutrition, skin antiseptics and surgical prep, breath / prick / skin tests, blood draws
--    and biospecimens, medical gases and propellants, sunscreen. Two independent signals (the model's
--    refusal and the name), no development code, and no drug word that makes it a formulation program
--    (dexamethasone mouth rinse, amphotericin B lipid emulsion stay). Same rule / evidence shape as
--    197b ('not_a_program', kept by the migration 181 trigger). Called by the asset-classify cron each
--    hour after radar_infer_ta so new rows from the historical ingest get the same treatment.
--    Dry run Dec 1: 77 feed rows (129 primary rows universe-wide), every one a non-drug product.
-- 2. Diagnostic radiopharmaceuticals: prompt rule 7 declared every imaging agent "not a drug", so
--    licensable tracers ([18F]PSMA-1007, flurpiridaz F18, [18F]PI-2620, 99mTc-tilmanocept, 68Ga-ABY-025)
--    sat in needs_review. classify-v2 (lib/radar/classify-prompt.ts) classifies a named radiolabeled
--    imaging agent by the disease imaged, modality radiopharm. The 173 feed rows the model parked with
--    an imaging rationale and a radiolabel in the name go back to 'unclassified' (flag
--    requeued_for_prompt 'classify-v2', plus rule_skip_overridden so the name rules' "imaging" skip does
--    not pre-empt the model); the cron drains them under the spend guard (~9 requests).
-- 3. radar_ta_keywords: conditions with an area in the vocabulary that no keyword caught: MeSH tree
--    labels ("nervous system diseases", "mental disorders", "immune system diseases"), allergy (TA guide:
--    immunology), substance use disorders, osteoporosis, common cold, glabellar lines, 实体瘤 (solid
--    tumor). Urology, ENT and dental have no area in the vocabulary and stay empty.
-- Apply after 203. Idempotent.

-- ── 1. non-drug products ─────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.radar_is_non_drug_product_named(p_name text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $function$
  SELECT (
      coalesce(p_name, '') ~* '\m(toothpastes?|dentifrices?|mouth ?wash(es)?|mouth ?rinses?|toothbrush(es)?|platelet[- ]rich (plasma|fibrin)|dermal fillers?|hyaluronic acid filler|parenteral nutrition|kabiven|smofkabiven|olimel|nutriflex|numeta|clinimix|antiseptic|skin prep(aration)?|surgical scrub|breath test|prick[- ]test|skin[- ]prick|biospecimens?|blood (draw|sampling|sample collection)|medicinal gas|medical gas|propellant|ctdna surveillance|sunscreen|polymerase chain reaction)'
      OR coalesce(p_name, '') ~* '^\s*[\[(]?\s*(autologous\s+)?(leukocyte[- ](rich|poor)\s+)?prp\M(?!\s*[~-]?\s*t)'
    )
    AND coalesce(p_name, '') !~* '(steroid|dexamethasone|hydrocortisone|prednisol|lidocaine|morphine|doxepin|amphotericin|ecraprost|curcumin|vaccin|mab\M)'
    AND NOT public.radar_has_dev_code(p_name);
$function$;

CREATE OR REPLACE FUNCTION public.radar_mark_non_programs(p_limit integer DEFAULT 5000)
RETURNS jsonb
LANGUAGE plpgsql
SET statement_timeout TO '120s'
AS $function$
DECLARE
  v_marked integer := 0;
BEGIN
  WITH c AS (
    SELECT a.id
    FROM public.clinical_assets a
    WHERE a.program_primary
      AND a.classification_status IN ('needs_review', 'skipped')
      AND a.ownership_status NOT IN ('comparator_or_background', 'marketed_other', 'duplicate_program', 'not_a_program')
      AND public.radar_is_non_drug_product_named(a.asset_name)
    LIMIT GREATEST(coalesce(p_limit, 5000), 1)
  )
  UPDATE public.clinical_assets a
     SET ownership_status = 'not_a_program',
         ownership_evidence = jsonb_build_object('rule', 'not_a_program', 'reason', 'non_drug_product',
                                                 'previous', a.ownership_evidence, 'migration', '203c'),
         ownership_checked_at = now()
    FROM c WHERE a.id = c.id;
  GET DIAGNOSTICS v_marked = ROW_COUNT;
  RETURN jsonb_build_object('marked', v_marked);
END;
$function$;

COMMENT ON FUNCTION public.radar_mark_non_programs(integer) IS
  'Primary rows the classifier declined whose name is a non-drug product leave the feed as not_a_program (migration 203c); asset-classify cron, hourly.';
REVOKE ALL ON FUNCTION public.radar_mark_non_programs(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.radar_mark_non_programs(integer) TO service_role;

SELECT public.radar_mark_non_programs(5000);

-- ── 2. imaging agents back to the classifier (prompt classify-v2) ───────

UPDATE public.clinical_assets a
   SET classification_status = 'unclassified',
       classification_evidence = coalesce(a.classification_evidence, '{}'::jsonb)
                                 || jsonb_build_object('requeued_for_prompt', 'classify-v2', 'previous_status', 'needs_review',
                                                      'rule_skip_overridden', true)
 WHERE a.program_primary
   AND a.owner_type = 'industry'
   AND a.classification_status = 'needs_review'
   AND a.phase NOT IN ('phase_4', 'not_applicable', 'unknown')
   AND a.ownership_status NOT IN ('comparator_or_background', 'marketed_other', 'duplicate_program', 'not_a_program')
   AND lower(coalesce(a.classification_evidence->'suggestion'->>'rationale', '')) ~ '(\mpet\M|spect|imaging|tracer|radiolabel|radioligand|scintigra|diagnostic agent)'
   AND a.asset_name ~* '(\[\s*\d{1,3}\s*[a-z]{1,2}\s*\]|\m(18|68|64|99m|111|89|123|124|131|177|11|13|15|82|201)\s*-?\s*(f|ga|cu|tc|in|zr|i|lu|c|n|o|rb|tl)\M|\m(f|ga|cu|tc|in|zr|i|lu|c|rb)\s*-?\s*(18|68|64|99m|111|89|123|124|131|177|11|82)\M|gallium|technetium|zirconium|indium|fluorine|florbeta|flortau|flutemet|fluciclovine|piflufolastat|tracer|radioligand)'
   AND a.asset_name !~* '(contrast|gadolin|iodixanol|iohexol|iopamidol|kit for urea|breath test)';

-- ── 3. therapeutic-area keywords ─────────────────────────────────────────

DO $kw$
DECLARE
  adds constant jsonb := jsonb_build_object(
    'oncology', '实体瘤',
    'infectious_disease', 'common cold',
    'neurology', 'nervous system diseases|mental disorders|brain diseases|spinal cord diseases|psychiatr|substance use|substance abuse|use disorder|methamphetamine|cocaine',
    'immunology', 'allerg|immune system diseases|osteoporosis',
    'dermatology', 'glabellar|wrinkle');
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

SELECT public.radar_infer_ta(20000);
