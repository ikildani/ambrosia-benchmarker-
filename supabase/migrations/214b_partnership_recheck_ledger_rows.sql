-- 214b: re-queue rows the unpartnered stamp marked before migration 214 although their program has a
-- deal-ledger link (Dec 24 2026). Apply after 214.
--
-- Selection: partnership_basis 'no_evidence' written by radar_partnership_stamp_unpartnered (its
-- sources_checked says deals = 0) on a program with a non-rejected, non-flagged, canonical ledger deal.
-- Measured Dec 24 2026: 607 rows (133 program primaries, 98 feed programs). Clearing
-- partnership_checked_at puts them back in the partnership backlog; the next
-- /api/cron/partnership-refresh run derives them in TypeScript (lib/radar/partnership.ts), which reads
-- the ledger and still ignores deals where the row's company is the licensee. Nothing else changes.
-- Old values are logged in radar_trust_fix_log (step partnership_ledger_recheck_20261224).
--
-- Rollback: not needed for correctness (the rows are re-derived from evidence). To restore the stamp
-- exactly: UPDATE clinical_assets a SET partnership_checked_at = (l.old_values->>'partnership_checked_at')::timestamptz
--   FROM radar_trust_fix_log l WHERE l.step = 'partnership_ledger_recheck_20261224' AND l.asset_id = a.id;

INSERT INTO public.radar_trust_fix_log (step, asset_id, old_values, new_values)
SELECT 'partnership_ledger_recheck_20261224', a.id,
       jsonb_build_object('partnership_checked_at', a.partnership_checked_at, 'partnership_status', a.partnership_status,
                          'partnership_basis', a.partnership_basis),
       jsonb_build_object('partnership_checked_at', NULL)
FROM public.clinical_assets a
WHERE a.partnership_basis = 'no_evidence'
  AND (a.partnership_sources_checked->>'deals') = '0'
  AND a.partnership_checked_at IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM public.radar_deal_program_links l JOIN public.deals d ON d.id = l.deal_id
    WHERE l.program_key = a.program_key
      AND coalesce(d.is_canonical, true) AND NOT coalesce(d.is_synthetic, false)
      AND lower(coalesce(d.verification_status, '')) NOT IN ('rejected', 'flagged'));

UPDATE public.clinical_assets a
   SET partnership_checked_at = NULL
  FROM public.radar_trust_fix_log l
 WHERE l.step = 'partnership_ledger_recheck_20261224' AND l.asset_id = a.id
   AND a.partnership_checked_at IS NOT NULL;
