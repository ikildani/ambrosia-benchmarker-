-- 203b: one drug_master row per NCIt code. Apply after select radar_merge_ncit_duplicates(false)
-- (migration 203) has folded the existing duplicates; fails loudly if any are left.
-- lib/radar/drug-master.ts findDrugByExternalIds now matches on ncit_code before inserting.
CREATE UNIQUE INDEX IF NOT EXISTS idx_drug_master_ncit
  ON public.drug_master (ncit_code)
  WHERE ncit_code IS NOT NULL AND NOT coalesce(is_combination, false);
