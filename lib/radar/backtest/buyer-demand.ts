/**
 * Ranking v9 — target-level buyer demand (pure + one loader).
 *
 * How much have buyers been paying for this program's molecular target lately? Counted from the
 * deals ledger by announcement date, strictly before the snapshot date. A deal counts for a program
 * when their normalized targets share an HGNC gene (or a non-gene label such as 'RSV F');
 * family counts use the target family (lib/deals/target-normalize.ts).
 *
 *   bd_target_deals_12m        ln(1 + deals on the target announced in the 12 months before asOf)
 *   bd_target_deals_36m        ln(1 + same, 36 months)
 *   bd_target_value_36m        ln(1 + USD m of disclosed upfront on the target, 36 months)
 *   bd_target_trend            ln((deals 0-12 m + 0.5) / (deals 13-36 m / 2 + 0.5)): heating vs cooling
 *   bd_months_since_target_deal months since the latest deal on the target, capped at 60 (60 = none on record)
 *   bd_family_deals_36m        ln(1 + deals on the target family, 36 months)
 *   bd_demand_per_program      bd_target_deals_36m − comp_target_programs: demand per competing program
 *                              (needs the competition index; null without it)
 *
 * Leakage notes:
 *   - Only deals announced before asOf count; the program's own future deal (the label) never does.
 *   - The program's target is today's classification; its missingness is neutralized in the GAM
 *     (NEUTRAL_MISSING_FEATURES) exactly like the v8 competition features.
 *   - Deal targets are normalized from the deal's own record (and, after migration 206, from
 *     ChEMBL or the deal's own text): static facts about the drug, not label information.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeTargetText, type HgncIndex } from '@/lib/deals/target-normalize';

export type BuyerDemandFeatureName =
  | 'bd_target_deals_12m'
  | 'bd_target_deals_36m'
  | 'bd_target_value_36m'
  | 'bd_target_trend'
  | 'bd_months_since_target_deal'
  | 'bd_family_deals_36m'
  | 'bd_demand_per_program';

export const BUYER_DEMAND_FEATURE_NAMES: readonly BuyerDemandFeatureName[] = [
  'bd_target_deals_12m', 'bd_target_deals_36m', 'bd_target_value_36m', 'bd_target_trend',
  'bd_months_since_target_deal', 'bd_family_deals_36m', 'bd_demand_per_program',
];

export interface DemandDeal {
  id: string;
  announced_date: string;
  target: string | null;
  upfront_usd?: number | string | null;
}

interface Entry { date: string; upfrontM: number; id: string }

export interface DemandIndex {
  byKey: Map<string, Entry[]>;
  byFamily: Map<string, Entry[]>;
  deals: number;
}

/** Deal types that express buyer demand (same set as the labels). */
export const DEMAND_DEAL_TYPES: ReadonlySet<string> = new Set(['license', 'option', 'acquisition', 'co_development', 'collaboration']);

function add(map: Map<string, Entry[]>, key: string, e: Entry) {
  const l = map.get(key);
  if (!l) { map.set(key, [e]); return; }
  if (!l.some(x => x.id === e.id)) l.push(e);
}

export function buildDemandIndex(deals: readonly DemandDeal[], idx: HgncIndex): DemandIndex {
  const out: DemandIndex = { byKey: new Map(), byFamily: new Map(), deals: 0 };
  for (const d of deals) {
    const day = (d.announced_date ?? '').slice(0, 10);
    if (day.length !== 10) continue;
    const n = normalizeTargetText(d.target, idx);
    if (!n || n.unresolved.length || !n.key) continue;
    const up = Number(d.upfront_usd);
    const e: Entry = { date: day, upfrontM: Number.isFinite(up) && up > 0 ? up / 1e6 : 0, id: d.id };
    out.deals++;
    for (const g of n.genes) add(out.byKey, g, e);
    for (const l of n.labels) add(out.byKey, `label:${l}`, e);
    if (n.family) add(out.byFamily, n.family, e);
  }
  for (const m of [out.byKey, out.byFamily]) for (const l of m.values()) l.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

function monthsBefore(day: string, months: number): string {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7)) - months;
  const yy = y + Math.floor((m - 1) / 12);
  const mm = ((((m - 1) % 12) + 12) % 12) + 1;
  return `${String(yy).padStart(4, '0')}-${String(mm).padStart(2, '0')}${day.slice(7, 10)}`;
}

const r5 = (v: number) => Math.round(v * 1e5) / 1e5;

/**
 * Pure. Null index or unresolvable program target → nulls. `compTargetPrograms` is the v8
 * comp_target_programs value (ln(1 + n)) when known.
 */
export function buildBuyerDemandFeatures(
  programTarget: string | null | undefined,
  index: DemandIndex | null | undefined,
  idx: HgncIndex,
  asOf: Date,
  compTargetPrograms?: number | null,
): Record<BuyerDemandFeatureName, number | null> {
  const out: Record<BuyerDemandFeatureName, number | null> = {
    bd_target_deals_12m: null, bd_target_deals_36m: null, bd_target_value_36m: null, bd_target_trend: null,
    bd_months_since_target_deal: null, bd_family_deals_36m: null, bd_demand_per_program: null,
  };
  if (!index) return out;
  const n = normalizeTargetText(programTarget, idx);
  if (!n || n.unresolved.length || !n.key) return out;
  const day = asOf.toISOString().slice(0, 10);
  const d12 = monthsBefore(day, 12);
  const d36 = monthsBefore(day, 36);
  const seen = new Map<string, Entry>();
  for (const k of [...n.genes, ...n.labels.map(l => `label:${l}`)]) for (const e of index.byKey.get(k) ?? []) if (e.date < day) seen.set(e.id, e);
  let c12 = 0; let c36 = 0; let v36 = 0; let last: string | null = null;
  for (const e of seen.values()) {
    if (!last || e.date > last) last = e.date;
    if (e.date >= d36) { c36++; v36 += e.upfrontM; if (e.date >= d12) c12++; }
  }
  out.bd_target_deals_12m = r5(Math.log1p(c12));
  out.bd_target_deals_36m = r5(Math.log1p(c36));
  out.bd_target_value_36m = r5(Math.log1p(v36));
  out.bd_target_trend = r5(Math.log((c12 + 0.5) / ((c36 - c12) / 2 + 0.5)));
  out.bd_months_since_target_deal = last === null ? 60 : r5(Math.min(60, (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${last}T00:00:00Z`)) / (365.25 * 86_400_000 / 12)));
  if (n.family) {
    let f36 = 0;
    for (const e of index.byFamily.get(n.family) ?? []) if (e.date < day && e.date >= d36) f36++;
    out.bd_family_deals_36m = r5(Math.log1p(f36));
  }
  if (typeof compTargetPrograms === 'number') out.bd_demand_per_program = r5(out.bd_target_deals_36m - compTargetPrograms);
  return out;
}

/** Quality deals with a target (canonical, not rejected / flagged, not synthetic, demand deal types). */
export async function fetchDemandIndex(supabase: SupabaseClient, idx: HgncIndex): Promise<{ index: DemandIndex | null; error?: string }> {
  try {
    const rows: DemandDeal[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase.from('deals')
        .select('id, announced_date, target, upfront_usd, deal_type, is_canonical, verification_status, is_synthetic')
        .not('target', 'is', null).not('announced_date', 'is', null).order('id').range(from, from + 999);
      if (error) return { index: null, error: error.message };
      for (const d of data ?? []) {
        if (d.is_synthetic || d.is_canonical === false || ['rejected', 'flagged'].includes(String(d.verification_status ?? ''))) continue;
        if (!DEMAND_DEAL_TYPES.has(String(d.deal_type ?? ''))) continue;
        rows.push(d as DemandDeal);
      }
      if ((data?.length ?? 0) < 1000) break;
    }
    return { index: buildDemandIndex(rows, idx) };
  } catch (e) {
    return { index: null, error: e instanceof Error ? e.message : String(e) };
  }
}
