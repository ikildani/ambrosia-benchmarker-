/**
 * company_signal_coverage in TypeScript, for dry runs (migration 209).
 *
 * isCovered mirrors public.company_signal_covered exactly (207 body, plus the 209 merged-row rule), so
 * a script can load today's state once, overlay the rows a change would write (listings, financing
 * events, family links) and report before/after coverage on prod data without writing anything.
 * The SQL function stays the definition of record; __tests__/lib/signal-coverage.test.ts pins the
 * cases both must agree on.
 */

export interface CoverageCompany {
  family_id: string | null;
  merged_into: string | null;
}

export interface CoverageState {
  /** Feed companies: the company_signal_coverage_stats() denominator. */
  feed: Set<string>;
  companies: Map<string, CoverageCompany>;
  financials: Set<string>;
  /** Any company_listings row (own-row signal counts every status, as in SQL). */
  listingAny: Set<string>;
  /** listing_status = 'listed' (what rolls down a family). */
  listingLive: Set<string>;
  financing: Set<string>;
  grants: Set<string>;
  intent: Set<string>;
  /** Companies with an accepted subsidiary relation (never a top member). */
  subsidiaries: Set<string>;
}

export interface CoverageOptions {
  /** 209: a merged row (companies.merged_into) is covered when its merge target is. */
  mergedRule?: boolean;
}

function ownSignal(id: string, s: CoverageState): boolean {
  return s.financials.has(id) || s.listingAny.has(id) || s.financing.has(id) || s.grants.has(id) || s.intent.has(id);
}

/** family_id -> member ids, built once per state. */
const familyCache = new WeakMap<CoverageState, Map<string, string[]>>();
function families(s: CoverageState): Map<string, string[]> {
  let m = familyCache.get(s);
  if (m) return m;
  m = new Map();
  for (const [id, c] of s.companies) if (c.family_id) {
    const a = m.get(c.family_id);
    if (a) a.push(id); else m.set(c.family_id, [id]);
  }
  familyCache.set(s, m);
  return m;
}

/** Drop the family index after mutating companies (overlays). */
export function invalidateFamilies(s: CoverageState): void {
  familyCache.delete(s);
}

function baseCovered(id: string, s: CoverageState): boolean {
  if (ownSignal(id, s)) return true;
  const c = s.companies.get(id);
  if (!c?.family_id) return false;
  for (const m of families(s).get(c.family_id) ?? []) {
    if (m === id) continue;
    const top = m === c.family_id || !s.subsidiaries.has(m);
    if (top && (s.financials.has(m) || s.listingLive.has(m))) return true;
  }
  return false;
}

export function isCovered(id: string, s: CoverageState, opts: CoverageOptions = {}): boolean {
  if (baseCovered(id, s)) return true;
  if (!opts.mergedRule) return false;
  const target = s.companies.get(id)?.merged_into;
  return !!target && target !== id && baseCovered(target, s);
}

export function coverageStats(s: CoverageState, opts: CoverageOptions = {}): { feed: number; covered: number; pct: number } {
  let covered = 0;
  for (const id of s.feed) if (isCovered(id, s, opts)) covered++;
  return { feed: s.feed.size, covered, pct: s.feed.size ? Math.round((1000 * covered) / s.feed.size) / 10 : 0 };
}

export function cloneState(s: CoverageState): CoverageState {
  return {
    feed: new Set(s.feed), companies: new Map([...s.companies].map(([k, v]) => [k, { ...v }])),
    financials: new Set(s.financials), listingAny: new Set(s.listingAny), listingLive: new Set(s.listingLive),
    financing: new Set(s.financing), grants: new Set(s.grants), intent: new Set(s.intent), subsidiaries: new Set(s.subsidiaries),
  };
}

/**
 * Approximate effect of accepted subsidiary links (brand_parent and the like) before
 * radar_refresh_company_families runs: the child joins the parent's family and stops being a top member.
 */
export function overlaySubsidiaryLinks(s: CoverageState, links: ReadonlyArray<{ company_id: string; parent_id: string }>): void {
  for (const l of links) {
    const parent = s.companies.get(l.parent_id);
    const child = s.companies.get(l.company_id);
    if (!parent || !child) continue;
    const fam = parent.family_id ?? l.parent_id;
    if (!parent.family_id) parent.family_id = fam;
    const old = child.family_id;
    // Members of the child's old family move with it (they were linked to the child).
    if (old && old !== fam) for (const c of s.companies.values()) if (c.family_id === old) c.family_id = fam;
    child.family_id = fam;
    s.subsidiaries.add(l.company_id);
  }
  invalidateFamilies(s);
}

// ─── loader ──────────────────────────────────────────────────────────────────

type Db = { from: (t: string) => any };
const PAGE = 1000;

async function pageAll<T>(db: Db, table: string, cols: string, filter?: (q: any) => any): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    let q = db.from(table).select(cols).order('id').range(from, from + PAGE - 1);
    if (filter) q = filter(q);
    const { data, error } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...((data ?? []) as T[]));
    if ((data ?? []).length < PAGE) break;
  }
  return out;
}

/** Same filter as company_signal_coverage_stats() (198). */
export const FEED_EXCLUDED_PHASES = ['phase_4', 'not_applicable', 'unknown'];
export const FEED_EXCLUDED_OWNERSHIP = ['comparator_or_background', 'marketed_other', 'duplicate_program', 'not_a_program'];

export async function loadCoverageState(db: Db): Promise<CoverageState> {
  const assets = await pageAll<{ company_id: string | null }>(db, 'clinical_assets', 'id, company_id', q => q
    .eq('program_primary', true).eq('owner_type', 'industry')
    .not('phase', 'in', `(${FEED_EXCLUDED_PHASES.join(',')})`)
    .not('ownership_status', 'in', `(${FEED_EXCLUDED_OWNERSHIP.join(',')})`));
  const feed = new Set(assets.map(a => a.company_id).filter((x): x is string => !!x));
  const comps = await pageAll<{ id: string; family_id: string | null; merged_into: string | null }>(db, 'companies', 'id, family_id, merged_into',
    q => q.or('family_id.not.is.null,merged_into.not.is.null'));
  const companies = new Map<string, CoverageCompany>();
  for (const c of comps) companies.set(c.id, { family_id: c.family_id, merged_into: c.merged_into });
  for (const id of feed) if (!companies.has(id)) companies.set(id, { family_id: null, merged_into: null });
  const ids = async (table: string, filter?: (q: any) => any) => new Set((await pageAll<{ company_id: string }>(db, table, 'id, company_id', filter)).map(r => r.company_id));
  const listings = await pageAll<{ company_id: string; listing_status: string }>(db, 'company_listings', 'id, company_id, listing_status');
  return {
    feed, companies,
    financials: await ids('company_financials'),
    listingAny: new Set(listings.map(l => l.company_id)),
    listingLive: new Set(listings.filter(l => l.listing_status === 'listed').map(l => l.company_id)),
    financing: await ids('company_financing_events'),
    grants: await ids('company_grants'),
    intent: await ids('company_intent_signals'),
    subsidiaries: await ids('company_relations', q => q.eq('relation', 'subsidiary').eq('status', 'accepted')),
  };
}
