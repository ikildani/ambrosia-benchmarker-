-- 202: two duplicate sources in the ranked feed (Nov 30 2026 scorecard: 7 duplicates in the top 1,000).
--
-- The 7 pairs, measured read-only on Nov 30:
--   Maia THIO / 6-Thio-2'-Deoxyguanosine     same company, same drug (ateganosine), two name keys   -> A
--   Verastem VS-7375 / GenFleet GFH375       licensee renamed the drug into its own VS series       -> B
--   Verdiva VRB-101 / Sciwind XW003          licensee; later_sponsor already applies, but the row    -> backfill
--                                            was last checked Nov 24, before 199b put Sciwind's rows
--                                            in one family (first posted 2021)
--   Immunovant / Harbour BioMed batoclimab   two territorial licensees of HanAll, sponsored 140 days apart: left
--   Lantheus / Radiopharm LNTH-2403          44 days apart, no deal on record: left
--   BrightGene / 博瑞新创 BGM0504             Chinese-name subsidiary not yet in the family: family backlog
--   Parabilis / Oncolytics trifluridine+tipiracil   Lonsurf as backbone; combination node lacks approval: left
-- A + B + backfill remove 3, leaving 4 (target 5 = full points). Rows that drop out of the top 1,000 make room
-- for others, so the final count is measured after the backfill, not promised here.
--
-- A. radar_refresh_programs, step 6c: one program per drug within a corporate family.
--    199's 6b folds dose and formulation rows only when the name keys share a head. Programs of one family
--    whose rows all carry the same drug_master link (confidence >= 80, not a combination node, no
--    combination wording in any row name) now fold into the family's strongest program for that drug.
--    The strongest program keeps its key. Deal-ledger links of a folded key move to the surviving key so
--    labels and the forward check stay attached.
--    Measured before applying: 1,077 programs fold across the universe, 183 of them feed primaries.
--    Hand check of 40 folded pairs: 37 the same drug (BIIB017 / peginterferon beta-1a, AMD070 / AMD11070,
--    LDLL600 / AOP200704, SCH 900636 / Org 34517 ...). The 3 misses ride on drug_master links that were
--    already wrong (ETO linked to doxorubicin; Ypeginterferon alfa-2b to albinterferon), so they were
--    already mis-resolved; the fold makes that visible on one row instead of two.
--
-- B. radar_apply_ownership: code_prefix_match no longer beats a trusted foreign originator when another
--    family sponsored the drug >= 180 days earlier and holds it as originator (the later_sponsor test).
--    Such a row falls to originator_mismatch ('unknown', availability originator_elsewhere).
--    Measured before applying: 39 feed rows. Spot check: NBI-921352 (Xenon XEN901), AZD3480 (Targacept
--    TC-1734), MEDI0457 (Inovio INO-3112), TG-1701 (Hengrui), IBI376 (Incyte parsaclisib), TV-45070
--    (Xenon XEN402), PRV-015 (Amgen AMG 714), MP-424 (Vertex telaprevir), UGN-301 (Agenus), BRII-835 (Vir):
--    all real in-licensed drugs. Mirrors lib/radar/ownership.ts deriveOwnership.
--    A cross-script variant (licensee in Latin script, originator family with a Chinese name) was measured
--    too (4 rows, at least one a Chinese-name twin of the originator) and is not included.
--
-- Rollout: see the PR. Both patches edit the live function bodies in place and raise if their anchor is
-- missing, the way migration 198 patched the scorecard.

DO $patch$
DECLARE
  d text := pg_get_functiondef('public.radar_apply_ownership(integer, integer)'::regprocedure);
  patched text;
BEGIN
  IF position('code_prefix_originators >= 2 AND NOT later_sponsor' IN d) > 0 THEN
    RETURN;  -- already patched
  END IF;
  patched := replace(d,
    'WHEN trusted_originator AND code_prefix_originators >= 2 THEN ''code_prefix_match''',
    'WHEN trusted_originator AND code_prefix_originators >= 2 AND NOT later_sponsor THEN ''code_prefix_match''');
  IF patched = d THEN
    RAISE EXCEPTION 'radar_apply_ownership code_prefix_match anchor not found; patch by hand (migration 202)';
  END IF;
  EXECUTE patched;
END
$patch$;

DO $patch$
DECLARE
  d text := pg_get_functiondef('public.radar_refresh_programs()'::regprocedure);
  patched text;
  step_6c text := $step$-- 6c. migration 202: one program per drug within a family. Programs whose rows all carry one
  --     drug_master link (confidence >= 80, not a combination node, no combination wording) fold into
  --     the family's strongest program for that drug; the strongest keeps its key.
  DROP TABLE IF EXISTS tmp_fold;
  CREATE TEMP TABLE tmp_fold ON COMMIT DROP AS
  WITH pk AS (
    SELECT k.company_id, k.program_key,
           count(DISTINCT k.drug_master_id) AS ndm,
           min(k.drug_master_id::text) AS dm,
           max(k.phase_rank) AS pr,
           sum(k.trials) AS tr,
           bool_and(k.drug_master_id IS NULL OR (k.dmc >= 80 AND NOT coalesce(d.is_combination, false))) AS ok,
           bool_or(pa.is_combo) AS anycombo
    FROM tmp_k k
    JOIN tmp_pa pa ON pa.id = k.id
    LEFT JOIN public.drug_master d ON d.id = k.drug_master_id
    WHERE k.company_id IS NOT NULL
    GROUP BY 1, 2
  ), el AS (
    SELECT * FROM pk WHERE ndm = 1 AND ok AND NOT anycombo
  ), ld AS (
    SELECT company_id, dm, program_key,
           row_number() OVER (PARTITION BY company_id, dm ORDER BY pr DESC, tr DESC, program_key) AS rn
    FROM el
  )
  SELECT l.program_key AS from_key, x.program_key AS to_key
  FROM ld l JOIN ld x ON x.company_id = l.company_id AND x.dm = l.dm AND x.rn = 1
  WHERE l.rn > 1;
  UPDATE tmp_k k SET program_key = f.to_key FROM tmp_fold f WHERE k.program_key = f.from_key;

  $step$;
  relink text := $step$GET DIAGNOSTICS v_changed = ROW_COUNT;
  -- migration 202: deal-ledger links of folded programs follow the surviving key.
  INSERT INTO public.radar_deal_program_links (deal_id, company_id, program_key, identifier, method)
  SELECT l.deal_id, l.company_id, f.to_key, l.identifier, l.method
  FROM public.radar_deal_program_links l JOIN tmp_fold f ON f.from_key = l.program_key
  ON CONFLICT (deal_id, program_key) DO NOTHING;
  DELETE FROM public.radar_deal_program_links l USING tmp_fold f WHERE l.program_key = f.from_key;$step$;
BEGIN
  IF position('migration 202' IN d) > 0 THEN
    RETURN;  -- already patched
  END IF;
  patched := replace(d, 'DROP TABLE IF EXISTS tmp_programs;', step_6c || 'DROP TABLE IF EXISTS tmp_programs;');
  IF patched = d THEN
    RAISE EXCEPTION 'radar_refresh_programs tmp_programs anchor not found; patch by hand (migration 202)';
  END IF;
  d := patched;
  patched := replace(d, 'GET DIAGNOSTICS v_changed = ROW_COUNT;', relink);
  IF patched = d THEN
    RAISE EXCEPTION 'radar_refresh_programs ROW_COUNT anchor not found; patch by hand (migration 202)';
  END IF;
  EXECUTE patched;
END
$patch$;
