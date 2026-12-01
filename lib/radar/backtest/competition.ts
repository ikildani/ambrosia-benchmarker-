/**
 * Ranking v8 — competitive-density features (pure + one loader).
 *
 * How crowded is the program's niche at the snapshot date? Counted from the program universe
 * (clinical_assets, one primary row per program) by each program's first trial posting date, so a
 * program counts only from the day its first trial was public. Nothing here reads deals, labels
 * or today's partnership state.
 *
 *   comp_target_programs   ln(1 + programs on the same molecular target posted on or before asOf)
 *   comp_target_new_24m    ln(1 + programs on the same target first posted in the 24 months to asOf)
 *   comp_target_earlier    ln(1 + programs on the same target posted before this program's first trial)
 *   comp_ind_programs      ln(1 + programs in the same indication category posted on or before asOf)
 *   comp_ind_mod_programs  ln(1 + same indication category AND modality, posted on or before asOf)
 *
 * Leakage notes (see the v8 PR leakage audit):
 *   - Target / indication / modality are today's classification of a drug (as are the v5/v6 area
 *     and modality indicators). Classification COVERAGE is higher for programs that were later
 *     licensed (deal records feed the classifier: target null 17 % with a deal vs 37 % without), so
 *     a missing value would leak. These features are listed in NEUTRAL_MISSING_FEATURES and the GAM
 *     scores a missing value like an average present one (gam.ts neutralMissing).
 *   - Counts are by first_posted_date <= asOf; a program discovered later but posted earlier counts
 *     historically (true state of the world, not label information).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export type CompetitionFeatureName =
  | 'comp_target_programs'
  | 'comp_target_new_24m'
  | 'comp_target_earlier'
  | 'comp_ind_programs'
  | 'comp_ind_mod_programs';

export const COMPETITION_FEATURE_NAMES: readonly CompetitionFeatureName[] = [
  'comp_target_programs', 'comp_target_new_24m', 'comp_target_earlier', 'comp_ind_programs', 'comp_ind_mod_programs',
];

/** Sorted first-posted dates (ISO yyyy-mm-dd) per niche key. */
export interface ProgramEntryIndex {
  byTarget: Map<string, string[]>;
  byIndication: Map<string, string[]>;
  byIndicationModality: Map<string, string[]>;
  programs: number;
}

export interface ProgramEntryRow {
  target: string | null;
  indication_category: string | null;
  modality: string | null;
  first_posted_date: string | null;
}

export function targetKey(t: string | null | undefined): string | null {
  const k = (t ?? '').trim().toUpperCase();
  return k || null;
}

function push(map: Map<string, string[]>, key: string, d: string): void {
  const l = map.get(key);
  if (l) l.push(d); else map.set(key, [d]);
}

export function buildProgramEntryIndex(rows: readonly ProgramEntryRow[]): ProgramEntryIndex {
  const idx: ProgramEntryIndex = { byTarget: new Map(), byIndication: new Map(), byIndicationModality: new Map(), programs: 0 };
  for (const r of rows) {
    const d = (r.first_posted_date ?? '').slice(0, 10);
    if (d.length !== 10) continue;
    idx.programs++;
    const t = targetKey(r.target);
    if (t) push(idx.byTarget, t, d);
    if (r.indication_category) {
      push(idx.byIndication, r.indication_category, d);
      if (r.modality) push(idx.byIndicationModality, `${r.indication_category}|${r.modality}`, d);
    }
  }
  for (const m of [idx.byTarget, idx.byIndication, idx.byIndicationModality]) for (const l of m.values()) l.sort();
  return idx;
}

/** Number of dates <= d (upper bound) or < d (strict). */
function countUpTo(sorted: readonly string[], d: string, strict = false): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (strict ? sorted[mid] < d : sorted[mid] <= d) lo = mid + 1; else hi = mid;
  }
  return lo;
}

function isoMonthsBefore(asOfDay: string, months: number): string {
  const y = Number(asOfDay.slice(0, 4));
  const m = Number(asOfDay.slice(5, 7)) - months;
  const yy = y + Math.floor((m - 1) / 12);
  const mm = ((((m - 1) % 12) + 12) % 12) + 1;
  return `${String(yy).padStart(4, '0')}-${String(mm).padStart(2, '0')}${asOfDay.slice(7, 10)}`;
}

const r5 = (v: number) => Math.round(v * 1e5) / 1e5;

/**
 * Pure. `index` undefined/null (not loaded or failed) → every feature null.
 */
export function buildCompetitionFeatures(
  asset: { target?: string | null; indication_category?: string | null; modality?: string | null; first_posted_date?: string | null },
  index: ProgramEntryIndex | null | undefined,
  asOf: Date,
): Record<CompetitionFeatureName, number | null> {
  const out: Record<CompetitionFeatureName, number | null> = {
    comp_target_programs: null, comp_target_new_24m: null, comp_target_earlier: null, comp_ind_programs: null, comp_ind_mod_programs: null,
  };
  if (!index) return out;
  const day = asOf.toISOString().slice(0, 10);
  const t = targetKey(asset.target);
  if (t) {
    const l = index.byTarget.get(t) ?? [];
    const n = countUpTo(l, day);
    out.comp_target_programs = r5(Math.log1p(n));
    out.comp_target_new_24m = r5(Math.log1p(n - countUpTo(l, isoMonthsBefore(day, 24))));
    const own = (asset.first_posted_date ?? '').slice(0, 10);
    if (own.length === 10 && own <= day) out.comp_target_earlier = r5(Math.log1p(countUpTo(l, own, true)));
  }
  if (asset.indication_category) {
    out.comp_ind_programs = r5(Math.log1p(countUpTo(index.byIndication.get(asset.indication_category) ?? [], day)));
    if (asset.modality) out.comp_ind_mod_programs = r5(Math.log1p(countUpTo(index.byIndicationModality.get(`${asset.indication_category}|${asset.modality}`) ?? [], day)));
  }
  return out;
}

/**
 * Read the program universe once per run (primary rows with a first trial date; ~140k rows,
 * paged in parallel). Errors are returned, never thrown: callers null the features.
 */
export async function fetchProgramEntryIndex(supabase: SupabaseClient, opts: { pageSize?: number; concurrency?: number } = {}): Promise<{ index: ProgramEntryIndex | null; error?: string }> {
  const page = opts.pageSize ?? 1000;
  const conc = opts.concurrency ?? 6;
  try {
    const head = await supabase.from('clinical_assets').select('id', { count: 'exact', head: true })
      .eq('program_primary', true).not('first_posted_date', 'is', null);
    if (head.error) return { index: null, error: head.error.message };
    const total = head.count ?? 0;
    const pages = Math.ceil(total / page) + 1;
    const rows: ProgramEntryRow[] = [];
    let next = 0;
    let failure: string | undefined;
    const worker = async () => {
      while (!failure) {
        const p = next++;
        if (p >= pages) return;
        const { data, error } = await supabase.from('clinical_assets')
          .select('target, indication_category, modality, first_posted_date')
          .eq('program_primary', true).not('first_posted_date', 'is', null)
          .order('id').range(p * page, p * page + page - 1);
        if (error) { failure = error.message; return; }
        rows.push(...((data ?? []) as ProgramEntryRow[]));
      }
    };
    await Promise.all(Array.from({ length: conc }, worker));
    if (failure) return { index: null, error: failure };
    return { index: buildProgramEntryIndex(rows) };
  } catch (e) {
    return { index: null, error: e instanceof Error ? e.message : String(e) };
  }
}
