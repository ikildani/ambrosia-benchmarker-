/**
 * Flagged-backlog segmentation (Dec 24 2026). Pure; unit-tested; used by scripts/flag-backlog.ts.
 *
 * Each segment names why the row is flagged and the path that resolves it. Every path ends in one of
 * the owner's four outcomes: corrected-and-cited, retired as a duplicate, rejected, or re-sourced
 * (a primary document found by lookup, then corrected and cited from it). None ends in a review queue.
 */
import { settledAction, hasPrimaryCitation, withinLookupWindow, type KeeperRow } from './flag-fixer';

export interface BacklogRow {
  id: string;
  is_synthetic: boolean | null;
  duplicate_of: string | null;
  licensor_name: string | null;
  licensee_name: string | null;
  announced_date: string | null;
  source_url: string | null;
  press_release_url: string | null;
  source_filing_id: string | null;
  source_type: string | null;
  verification_notes: string | null;
}

export type Segment =
  | 'A1_synthetic_dup_of_verified'
  | 'A2_synthetic_other'
  | 'B_dup_of_verified_keeper'
  | 'C_dup_keeper_unsettled'
  | 'D_primary_cited_legacy_matcher'
  | 'E_primary_cited_other'
  | 'F_uncited_recent'
  | 'G_uncited_reextract_no_source'
  | 'H_uncited_old'
  | 'I_trade_press_cited_old';

export const SEGMENT_PATH: Record<Segment, string> = {
  A1_synthetic_dup_of_verified: 'retire as duplicate (no model call)',
  A2_synthetic_other: 'retire synthetic row (no model call)',
  B_dup_of_verified_keeper: 'retire as duplicate (no model call)',
  C_dup_keeper_unsettled: 'fixer: lookup + extraction -> fixed / duplicate / rejected after 3 attempts',
  D_primary_cited_legacy_matcher: 'fixer: re-extract from the cited filing (old matcher bug) -> fixed / duplicate',
  E_primary_cited_other: 'fixer: extract from the cited filing -> fixed / duplicate / rejected after 3 attempts',
  F_uncited_recent: 'fixer: free lookup (wire, twin row, EDGAR) -> fixed / rejected after 3 attempts',
  G_uncited_reextract_no_source: 'fixer: free lookup (EDGAR FTS) -> re-sourced + fixed, or rejected after 3 attempts',
  H_uncited_old: 'fixer: free lookup (EDGAR FTS) -> re-sourced + fixed, or rejected after 3 attempts',
  I_trade_press_cited_old: 'fixer: free lookup -> re-sourced + fixed, or rejected after 3 attempts',
};

/** primary-verify flags written by the evidence matcher before its Dec 2 2026 fix. */
const LEGACY_MATCHER_FLAG = /\[(\d{4}-\d{2}-\d{2}) primary-verify: flagged, extraction from \S+ was not supported by the document text\]/;

export function segmentOf(row: BacklogRow, keeper: KeeperRow | null, now = Date.now()): Segment {
  const settled = settledAction({ id: row.id, is_synthetic: row.is_synthetic, duplicate_of: row.duplicate_of, verification_notes: row.verification_notes }, keeper);
  if (row.is_synthetic) return settled === 'retire_duplicate' ? 'A1_synthetic_dup_of_verified' : 'A2_synthetic_other';
  if (settled === 'retire_duplicate') return 'B_dup_of_verified_keeper';
  if (row.duplicate_of) return 'C_dup_keeper_unsettled';
  if (hasPrimaryCitation(row)) {
    const m = (row.verification_notes ?? '').match(LEGACY_MATCHER_FLAG);
    return m && m[1] < '2026-12-03' ? 'D_primary_cited_legacy_matcher' : 'E_primary_cited_other';
  }
  if (withinLookupWindow(row.announced_date, now)) return 'F_uncited_recent';
  if (row.source_url || row.press_release_url) return 'I_trade_press_cited_old';
  if (/no source_url or source_filing_id/.test(row.verification_notes ?? '')) return 'G_uncited_reextract_no_source';
  return 'H_uncited_old';
}

/** Stable, spread-out sample: every k-th row of the id-sorted list. */
export function spreadSample<T extends { id: string }>(rows: T[], n: number): T[] {
  if (n <= 0 || rows.length === 0) return [];
  const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
  if (n >= sorted.length) return sorted;
  const step = sorted.length / n;
  return Array.from({ length: n }, (_, i) => sorted[Math.floor(i * step)]);
}
