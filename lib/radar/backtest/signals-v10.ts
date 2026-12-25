/**
 * Ranking v10 candidate features (Dec 2026): company signals re-read from today's tables, rolled
 * across same-entity company rows, point-in-time at each snapshot's as_of.
 *
 * Why: the v5.0 snapshots carry the financing / listing features as the tables stood when they
 * were built. Since then signal coverage grew (BODACC capital increases, wire-release financings,
 * HKEX placings, dated exchange listings, all NIH award types), and one legal entity is often
 * split over several company rows (齐鲁制药 / Qilu Pharmaceutical): the program sits on one row,
 * the Form D or listing on another.
 *
 * Leakage rules (each tested in __tests__/lib/radar-ranking-v10.test.ts):
 *   - Every event counts only from its own public date (announced_at, listed_at, awarded_at) and
 *     only when that date is on or before as_of. Undated rows never count.
 *   - A listing counts while listed_at <= as_of and (ceased_at is null or ceased_at > as_of).
 *     Exchanges whose rows carry no listed_at (KRX, JPX, Euronext, SIX, TSX, OTC) give "unknown"
 *     (null), never 0, so an undated listing cannot pass for "not listed". SEC_FILER rows are not
 *     exchange listings (filer status is already in listed_public via dated financials) and are ignored.
 *   - Roll-up uses only same_entity relations (name variants and model-adjudicated same entity).
 *     Subsidiary relations are NOT used: brand_parent / name_parent / acquisition_codes families
 *     are largely created by acquisitions, which are outcomes (a "Kymab, a Sanofi company" link
 *     exists because of the deal the label counts).
 */

const MS_PER_MONTH = (365.25 * 86_400_000) / 12;

export interface V10FinancingRow { company_id: string; event_type: string; announced_at: string | null; amount_usd?: number | string | null }
export interface V10ListingRow { company_id: string; exchange: string | null; listed_at: string | null; ceased_at: string | null }
export interface V10GrantRow { company_id: string; program: string | null; awarded_at: string | null }
export interface V10Relation { company_id: string; parent_id: string; relation: string; status?: string | null }

export const V10_SIGNAL_FEATURE_NAMES = [
  'v10_months_since_financing',
  'v10_financing_count_24m',
  'v10_listed_dated',
  'v10_nih_awards_36m',
] as const;
export type V10SignalFeatureName = (typeof V10_SIGNAL_FEATURE_NAMES)[number];

const AMENDMENTS = new Set(['form_d_amendment']);

function parse(d: string | null | undefined): number | null {
  if (!d) return null;
  const t = Date.parse(d.length <= 10 ? `${d}T00:00:00Z` : d);
  return Number.isFinite(t) ? t : null;
}

/** Union-find over accepted same_entity relations: company id -> every id of its entity group. */
export function sameEntityGroups(relations: readonly V10Relation[]): Map<string, string[]> {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== undefined && parent.get(r) !== r) r = parent.get(r)!;
    let c = x;
    while (parent.get(c) !== undefined && parent.get(c) !== r) { const n = parent.get(c)!; parent.set(c, r); c = n; }
    return r;
  };
  for (const rel of relations) {
    if (rel.relation !== 'same_entity' || (rel.status && rel.status !== 'accepted')) continue;
    if (!parent.has(rel.company_id)) parent.set(rel.company_id, rel.company_id);
    if (!parent.has(rel.parent_id)) parent.set(rel.parent_id, rel.parent_id);
    const a = find(rel.company_id);
    const b = find(rel.parent_id);
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
  }
  const members = new Map<string, string[]>();
  for (const id of Array.from(parent.keys())) {
    const r = find(id);
    const l = members.get(r) ?? [];
    l.push(id);
    members.set(r, l);
  }
  const out = new Map<string, string[]>();
  for (const l of Array.from(members.values())) { l.sort(); for (const id of l) out.set(id, l); }
  return out;
}

export interface V10CompanySignals {
  financing: V10FinancingRow[];
  listings: V10ListingRow[];
  grants: V10GrantRow[];
}

/** Gather one company's rows plus those of its same-entity relatives. */
export function groupSignals(
  companyId: string,
  groups: ReadonlyMap<string, readonly string[]>,
  byCompany: ReadonlyMap<string, V10CompanySignals>,
): V10CompanySignals {
  const ids = groups.get(companyId) ?? [companyId];
  const out: V10CompanySignals = { financing: [], listings: [], grants: [] };
  for (const id of ids) {
    const s = byCompany.get(id);
    if (!s) continue;
    out.financing.push(...s.financing);
    out.listings.push(...s.listings);
    out.grants.push(...s.grants);
  }
  return out;
}

/** Pure, point-in-time. */
export function buildV10SignalFeatures(s: V10CompanySignals, asOf: Date): Record<V10SignalFeatureName, number | null> {
  const t0 = asOf.getTime();
  let last: number | null = null;
  let n24 = 0;
  for (const e of s.financing) {
    if (AMENDMENTS.has(e.event_type)) continue;
    const t = parse(e.announced_at);
    if (t === null || t > t0) continue;
    if (last === null || t > last) last = t;
    if (t >= t0 - 24 * MS_PER_MONTH) n24++;
  }
  let listed: number | null = null;
  let undated = false;
  const listings = s.listings.filter(l => (l.exchange ?? '').toUpperCase() !== 'SEC_FILER');
  for (const l of listings) {
    const t = parse(l.listed_at);
    if (t === null) { undated = true; continue; }
    if (t > t0) { listed = listed ?? 0; continue; }
    const c = parse(l.ceased_at);
    if (c !== null && c <= t0) { listed = listed ?? 0; continue; }
    listed = 1;
  }
  // No dated evidence either way: an undated listing (or none at all) is unknown, not "unlisted".
  if (listed === null && !undated && listings.length === 0) listed = 0;
  if (listed === 0 && undated) listed = null;
  let g36 = 0;
  for (const g of s.grants) {
    const t = parse(g.awarded_at);
    if (t === null || t > t0 || t < t0 - 36 * MS_PER_MONTH) continue;
    g36++;
  }
  return {
    v10_months_since_financing: last === null ? null : Math.round(Math.min(36, Math.max(0, (t0 - last) / MS_PER_MONTH)) * 100) / 100,
    v10_financing_count_24m: n24,
    v10_listed_dated: listed,
    v10_nih_awards_36m: g36,
  };
}
