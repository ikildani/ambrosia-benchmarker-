-- 214: four data rules behind S&E forward-test misses and top-of-feed errors (Dec 24 2026).
--
-- Every number below was measured read-only on production on Dec 24 2026 (SELECT-only replicas of the
-- rules; hand checks listed). Each patch edits the live function body in place and raises if its
-- anchor is missing, the way migrations 198 and 202 did. Idempotent: a patched body is left alone.
--
-- R1. Combination rows are not a program's representative when a single-agent row of the same phase
--     exists (radar_refresh_programs, primary ordering). The representative row's target, indication,
--     score and name feed the ranking; "LONCASTUXIMAB TESIRINE (ADCT-402) / TRUXIMA / GEMCITABINE /
--     OXALIPLATIN" and "HS-20122+Adbrelimab+Platinum-based Chemo" are what the model scored.
--     Ordering is now phase first (a phase 3 combination still beats a phase 1 single-agent row, so the
--     program's phase never drops), then single-agent before combination, then the old keys.
--     radar_is_combination_named() is the old is_combo test with dose units removed first
--     ("150 µg/kg", "5 mg/mL" are not combinations).
--     Measured: 2,434 primaries are combination-named; 690 have a single-agent row at the same phase
--     and change representative (235 of them feed programs; 1,241 if phase were ignored, not done).
--     Hand check of 15 changed programs: 15 of 15 new representatives are a single-agent row of the
--     same drug (OMP-54F28, HRS5580, IK-175, SHR-1210 for camrelizumab + chemo, apatinib, ...).
--
-- R3. Code <-> INN duplicates (radar_refresh_programs, alias step). A row whose name carries no
--     identifier but whose CT.gov "other names" (asset_aliases) carry exactly one coded identifier
--     joins that code's program in the same family when the pairing is explicit or corroborated:
--       a. the alias is "<the row's own name> (<CODE>)"   ("CLASEPRUBART (DNTH103)"), or
--       b. a row of the code's program has the same target ("nexiguran ziclumeran" + NTLA-2001, TTR).
--     Gene / target symbols that radar_asset_identifiers() lets through (CLDN18, GPRC5D, TROP2, ...)
--     never count. Rows keyed by an INN get a weight-3 INN-code edge; rows with no key take the code.
--     Measured: 543 program pairs share such an alias; the rule merges 356 (163 by a, 282 by b).
--     Hand check: 23 of 24 sampled merges are the same drug (CYT107 / rhIL-7, AOC 1001 / del-desiran,
--     BMS-986503 / adagrasib, FK463 / micafungin, NT 201 / incobotulinumtoxinA ...); the miss
--     (TORL "CLDN18") is removed by the target-symbol guard. Without a or b the rule was 15 of 20
--     (QMF149 on a mometasone row, SB-773812 on an olanzapine comparator row), so it is not shipped.
--     Top of feed: Claseprubart (#1) and DNTH103 (#12) become one program.
--
-- R2. Approved molecules (radar_refresh_availability). approved_molecule required
--     drug_master.max_phase = 'approved', which is stale for recent approvals (plozasiran, approved
--     Nov 18 2025, max_phase phase_3) and empty for brand-suffixed preferred names
--     ("Lonapegsomatropin [SKYTROFA ]"). A drug now also counts as approved when its INN or its
--     preferred name (brackets, parentheses, (R)/(TM) marks removed) is a Drugs@FDA single ingredient in
--     fda_ingredients (migration 179), salt words and the four-letter biologic suffix removed
--     ("lonapegsomatropin-tcgd", "plozasiran sodium").
--     Measured: 501 drugs, 1,598 feed programs gain approved_molecule (rank -1.5). Hand check of the 15
--     highest-ranked and 15 random: 30 of 30 molecules are FDA-approved (plozasiran, lonapegsomatropin,
--     tividenofusp alfa, relacorilant, sepiapterin, olezarsen, ...). End to end 28 of 30: two rows carry
--     a wrong drug_master link (AVE1642 -> veligrotug, megestrol -> medroxyprogesterone), an upstream
--     drug-resolution error the max_phase rule shares.
--
-- R5. Licensee rows (radar_refresh_availability). A program whose family is the licensee on a ledger
--     deal (license / option / collaboration / co-development, canonical, not rejected / flagged),
--     whose licensor family holds its own primary program on the same drug_master, gets 'licensee'
--     and 'originator_elsewhere' (it is the licensee's copy of the originator's program).
--     Measured: 7 feed programs; hand check 7 of 7 real in-licenses (TJ107 / Genexine, UX111 / Abeona,
--     ulotaront / Sunovion, AXS-12 / Pfizer, lemzoparlimab / I-Mab, ridaforolimus / ARIAD,
--     sonelokimab / Merck KGaA). The wider rule (licensee on any ledger deal, 125 feed programs) was
--     88 % on a full hand check of the 125 (platform / delivery-technology deals and reversed parties),
--     so it is not shipped.
--
-- R4. Ledger deals and the unpartnered stamp (radar_partnership_stamp_unpartnered). radar_link_deals
--     clears partnership_checked_at on programs that gain a ledger link so partnership detection
--     re-derives them; the stamp then marked them 'unpartnered / no_evidence' at once whenever the
--     row's own company_id was not the deal's licensor_id (family members, licensor recorded under a
--     second company row) -- the TypeScript derivation, which reads the ledger, never saw them.
--     The stamp now skips rows whose program has a ledger link. The 607 rows already stamped this way
--     (133 primaries, 98 feed programs) are re-queued by 214b.
--     Hand check of 10 stamped feed programs: 10 of 10 have a real out-license on the ledger deal
--     (HPN217 / AbbVie, NCX 470 / Ocumension + Kowa, GH31 / Gilead, CM336 / Platina, 9MW3811 / Calico,
--     MIL62 / Hengrui, HSK51155 / AbbVie, SYSA1801 / Elevation, JJP-1008 / Elephas, DAX-044 / Astellas).

CREATE OR REPLACE FUNCTION public.radar_is_combination_named(p text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
AS $function$
  SELECT regexp_replace(coalesce(p, ''),
           '\d\s*(mg|µg|μg|mcg|ug|g|ml|iu|units?|kg|m2|m²|cells?|vg|copies|pfu|tcid50)\s*/\s*(kg|m2|m²|ml|dl|day|d|week|wk|h|hr|dose|eye|vial|l)\M',
           '', 'gi')
         ~* '[+,/;&]| and | plus | with |combin|followed by| or |together'
$function$;
COMMENT ON FUNCTION public.radar_is_combination_named(text) IS
  'True when an asset name reads as a combination or regimen (+ , / ; &, and, plus, with, combination, followed by, or). Dose units such as mg/kg are removed first. Migration 214; mirrors lib/radar/drug-name.ts isCombinationName.';

-- R1 + R3: radar_refresh_programs.
DO $patch$
DECLARE
  d text := pg_get_functiondef('public.radar_refresh_programs()'::regprocedure);
  patched text;
  alias_step text := $step$-- migration 214 (R3): code <-> INN pairs from CT.gov other names. A row with no identifier in its
  --     name whose aliases carry exactly one coded identifier joins that code's program in the same
  --     family when the alias is "<own name> (<CODE>)" or a row of the code's program has the same target.
  DROP TABLE IF EXISTS tmp_alias214;
  CREATE TEMP TABLE tmp_alias214 ON COMMIT DROP AS
  SELECT DISTINCT b.id, b.company_id, b.tok, al.t
  FROM tmp_pb b
  JOIN public.clinical_assets ca ON ca.id = b.id
  CROSS JOIN LATERAL (
    SELECT x, (public.radar_asset_identifiers(x))[1] AS t
    FROM unnest(b.asset_aliases) x
    WHERE x !~* '[+,/;&]| and | plus | with |combin'
      AND cardinality(public.radar_asset_identifiers(x)) = 1
  ) al
  WHERE cardinality(b.toks) = 0 AND NOT b.is_combo
    AND cardinality(b.asset_aliases) > 0
    AND al.t ~ '\d'
    AND al.t !~ '^(CLDN|GPRC|TROP|FOLR|NECTIN|SLC|ADAM|KLK|LRRC|ROR|FCGR|GUCY|CEACAM|TNFRSF|ANGPTL|APOC|PNPLA|HSD|SIGLEC|CD|IL|HER|CCR|CXCR|TLR|HLA|KRAS)[1-9]\d?[A-Z]?\d?$'
    AND b.tok IS DISTINCT FROM al.t
    AND EXISTS (SELECT 1 FROM tmp_pb o WHERE o.company_id = b.company_id AND o.tok = al.t)
    AND (
      (al.x ~ '[(（]' AND lower(btrim(regexp_replace(al.x, '\s*[(（].*$', ''))) = lower(btrim(b.asset_name)))
      OR EXISTS (
        SELECT 1 FROM tmp_pb o JOIN public.clinical_assets oa ON oa.id = o.id
        WHERE o.company_id = b.company_id AND o.tok = al.t
          AND length(regexp_replace(coalesce(ca.target, ''), '[^A-Za-z0-9]', '', 'g')) >= 2
          AND lower(regexp_replace(oa.target, '[^A-Za-z0-9]', '', 'g')) = lower(regexp_replace(ca.target, '[^A-Za-z0-9]', '', 'g')))
    );
  -- Rows keyed by an INN: an INN-code edge as strong as a parenthetical. Rows with no key take the code
  -- (one code only: a row whose aliases name two different programs keeps its own key).
  INSERT INTO tmp_ev
  SELECT company_id, tok, t, 3 FROM tmp_alias214 WHERE tok IS NOT NULL AND tok !~ '\d';
  UPDATE tmp_pb b SET tok = s.t
    FROM (SELECT id, min(t) AS t FROM tmp_alias214 WHERE tok IS NULL GROUP BY id HAVING count(DISTINCT t) = 1) s
   WHERE b.id = s.id AND b.tok IS NULL;

  $step$;
BEGIN
  IF position('migration 214' IN d) > 0 THEN
    RETURN;  -- already patched
  END IF;
  patched := replace(d, 'DROP TABLE IF EXISTS tmp_pw;', alias_step || 'DROP TABLE IF EXISTS tmp_pw;');
  IF patched = d THEN
    RAISE EXCEPTION 'radar_refresh_programs tmp_pw anchor not found; patch by hand (migration 214)';
  END IF;
  d := patched;
  patched := replace(d,
    'ORDER BY phase_rank DESC, (member_id = company_id) DESC,',
    'ORDER BY phase_rank DESC, public.radar_is_combination_named(asset_name), (member_id = company_id) DESC,');
  IF patched = d THEN
    RAISE EXCEPTION 'radar_refresh_programs primary ORDER BY anchor not found; patch by hand (migration 214)';
  END IF;
  EXECUTE patched;
END
$patch$;

-- R2 + R5: radar_refresh_availability.
DO $patch$
DECLARE
  d text := pg_get_functiondef('public.radar_refresh_availability()'::regprocedure);
  patched text;
  pre text := $step$-- migration 214 (R2): drugs approved per Drugs@FDA (single ingredients), by INN or preferred name.
  DROP TABLE IF EXISTS tmp_fda214;
  CREATE TEMP TABLE tmp_fda214 ON COMMIT DROP AS
  WITH k AS (
    SELECT DISTINCT public.fda_ingredient_key(regexp_replace(ingredient, '-[a-z]{4}$', '')) AS k
    FROM public.fda_ingredients WHERE ingredient !~ '[;,]'
  ), dk AS (
    SELECT dm.id, public.fda_ingredient_key(dm.inn) AS k FROM public.drug_master dm WHERE dm.inn IS NOT NULL
    UNION ALL
    SELECT dm.id, public.fda_ingredient_key(regexp_replace(dm.preferred_name, '\[[^]]*\]|\([^)]*\)|[®™]', '', 'g'))
    FROM public.drug_master dm WHERE dm.preferred_name IS NOT NULL
  )
  SELECT DISTINCT dk.id FROM dk JOIN k ON k.k = dk.k WHERE dk.k IS NOT NULL;
  CREATE INDEX ON tmp_fda214 (id);

  -- migration 214 (R5): the licensee's copy of a program the licensor's family holds on the same drug.
  DROP TABLE IF EXISTS tmp_lic214;
  CREATE TEMP TABLE tmp_lic214 ON COMMIT DROP AS
  SELECT DISTINCT a.id
  FROM public.clinical_assets a
  LEFT JOIN public.companies c ON c.id = a.company_id
  JOIN public.radar_deal_program_links l ON l.program_key = a.program_key
  JOIN public.deals d ON d.id = l.deal_id
  LEFT JOIN public.companies ec ON ec.id = d.licensee_id
  LEFT JOIN public.companies lc ON lc.id = d.licensor_id
  WHERE a.program_primary AND a.drug_master_id IS NOT NULL
    AND coalesce(d.is_canonical, true) AND NOT coalesce(d.is_synthetic, false)
    AND lower(coalesce(d.verification_status, '')) NOT IN ('rejected', 'flagged')
    AND d.deal_type IN ('license', 'option', 'collaboration', 'co_development')
    AND coalesce(ec.family_id, d.licensee_id) = coalesce(c.family_id, a.company_id)
    AND coalesce(lc.family_id, d.licensor_id) IS DISTINCT FROM coalesce(c.family_id, a.company_id)
    AND EXISTS (
      SELECT 1 FROM public.clinical_assets o LEFT JOIN public.companies oc ON oc.id = o.company_id
      WHERE o.program_primary AND o.drug_master_id = a.drug_master_id
        AND coalesce(oc.family_id, o.company_id) = coalesce(lc.family_id, d.licensor_id));

  DROP TABLE IF EXISTS tmp_avail;$step$;
BEGIN
  IF position('migration 214' IN d) > 0 THEN
    RETURN;  -- already patched
  END IF;
  patched := replace(d, 'DROP TABLE IF EXISTS tmp_avail;', pre);
  IF patched = d THEN RAISE EXCEPTION 'radar_refresh_availability tmp_avail anchor not found (migration 214)'; END IF;
  d := patched;
  patched := replace(d, 'dm.max_phase, dm.originator_company_id,',
    'CASE WHEN fd.id IS NOT NULL THEN ''approved'' ELSE dm.max_phase END AS max_phase, dm.originator_company_id,');
  IF patched = d THEN RAISE EXCEPTION 'radar_refresh_availability max_phase anchor not found (migration 214)'; END IF;
  d := patched;
  patched := replace(d, 'LEFT JOIN public.drug_master dm ON dm.id = a.drug_master_id',
    'LEFT JOIN public.drug_master dm ON dm.id = a.drug_master_id' || chr(10) || '    LEFT JOIN tmp_fda214 fd ON fd.id = a.drug_master_id');
  IF patched = d THEN RAISE EXCEPTION 'radar_refresh_availability drug_master join anchor not found (migration 214)'; END IF;
  d := patched;
  patched := replace(d, 'OR b.ownership_rule = ''later_sponsor'' THEN ''originator_elsewhere'' END',
    'OR b.ownership_rule = ''later_sponsor''' || chr(10) || '                       OR b.id IN (SELECT id FROM tmp_lic214) THEN ''originator_elsewhere'' END');
  IF patched = d THEN RAISE EXCEPTION 'radar_refresh_availability originator_elsewhere anchor not found (migration 214)'; END IF;
  d := patched;
  patched := replace(d, 'CASE WHEN b.ownership_status = ''licensee'' THEN ''licensee'' END',
    'CASE WHEN b.ownership_status = ''licensee'' OR b.id IN (SELECT id FROM tmp_lic214) THEN ''licensee'' END');
  IF patched = d THEN RAISE EXCEPTION 'radar_refresh_availability licensee anchor not found (migration 214)'; END IF;
  EXECUTE patched;
END
$patch$;

-- R4: radar_partnership_stamp_unpartnered skips rows whose program has a ledger link.
DO $patch$
DECLARE
  d text := pg_get_functiondef('public.radar_partnership_stamp_unpartnered(integer)'::regprocedure);
  patched text;
BEGIN
  IF position('migration 214' IN d) > 0 THEN
    RETURN;  -- already patched
  END IF;
  patched := replace(d, 'SELECT ca.id, ca.company_id, ca.company_name, ca.nct_ids, ca.partnership_status',
    'SELECT ca.id, ca.company_id, ca.company_name, ca.nct_ids, ca.partnership_status, ca.program_key');
  IF patched = d THEN RAISE EXCEPTION 'radar_partnership_stamp_unpartnered scan anchor not found (migration 214)'; END IF;
  d := patched;
  patched := replace(d, 'WHERE NOT EXISTS (SELECT 1 FROM public.clinical_assets x WHERE x.id = s.id',
    '-- migration 214: a program on the deal ledger goes to the TypeScript derivation, which reads the ledger.' || chr(10) ||
    '  WHERE NOT EXISTS (SELECT 1 FROM public.radar_deal_program_links l WHERE s.program_key IS NOT NULL AND l.program_key = s.program_key)' || chr(10) ||
    '    AND NOT EXISTS (SELECT 1 FROM public.clinical_assets x WHERE x.id = s.id');
  IF patched = d THEN RAISE EXCEPTION 'radar_partnership_stamp_unpartnered eligibility anchor not found (migration 214)'; END IF;
  EXECUTE patched;
END
$patch$;
