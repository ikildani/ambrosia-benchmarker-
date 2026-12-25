/**
 * Buy-side server loaders (migration 220). Server code only: called with the service
 * client from admin-gated routes and pages.
 *
 *   loadShortlistCandidates  SQL pre-filter on clinical_assets for a buyer profile,
 *                            then verification, ledger, linked deals, readiness and
 *                            terms per program, in batches
 *   fetchCurrentVerifications / fetchTerritoryLedger / fetchProgramDeals
 *   loadReadinessInputs      company financials, financing, licensor deals,
 *                            intent signals and the next catalyst per program
 *
 * Reads deals through deals_verified only (CLAUDE.md standing rule).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { RADAR_OWNERSHIP_DEFAULT_EXCLUDED } from '@/lib/radar/vocab';
import { computeQuickDealReadiness, type ReadinessInputs, type LicensorDeal, type QuickDealReadiness } from './readiness';
import { resolveTerritoryRights, type LedgerEntry, type LinkedDeal } from './rights';
import { buildShortlist, type BuyerProfile, type ShortlistCandidate, type BuildResult } from './shortlist';
import { rowEffectiveStatus, type EffectiveStatus, type HeldTerritory, type EvidenceItem } from './verification';

type Db = SupabaseClient;

const BATCH = 120;
function chunks<T>(arr: T[], n = BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}
function uniq<T>(arr: (T | null | undefined)[]): T[] {
  return [...new Set(arr.filter((x): x is T => x != null))];
}

// ── Verifications ──────────────────────────────────────────────────────────────

export interface CurrentVerification {
  id: string;
  program_key: string;
  asset_id: string | null;
  status: 'verified' | 'rejected' | 'stale';
  effective_status: EffectiveStatus;
  effective_stale_reason: string | null;
  verified_at: string;
  expires_at: string;
  verified_by: string | null;
  owner_confirmed: string | null;
  owner_note: string | null;
  approval_status: 'pipeline' | 'approved' | 'approved_some' | null;
  approved_in: string[];
  territories_confirmed_open: string[];
  territories_confirmed_held: HeldTerritory[];
  evidence: EvidenceItem[];
  linked_deal_ids: string[];
  notes: string | null;
}

/** Current verification per program_key; empty map when migration 220 is not applied yet. */
export async function fetchCurrentVerifications(db: Db, programKeys: string[]): Promise<Map<string, CurrentVerification>> {
  const out = new Map<string, CurrentVerification>();
  for (const part of chunks(uniq(programKeys))) {
    const { data, error } = await db.from('radar_asset_verifications_current').select('*').in('program_key', part);
    if (error) {
      if (!isMissingRelation(error)) console.warn('[buyside] verifications read failed:', error.message);
      return out;
    }
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      const v = row as unknown as CurrentVerification;
      out.set(v.program_key, { ...v, effective_status: rowEffectiveStatus(row as { effective_status?: string }) });
    }
  }
  return out;
}

export function isMissingRelation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === '42P01' || error.code === 'PGRST205' || error.code === 'PGRST200' || /does not exist|could not find the table/i.test(error.message ?? '');
}

// ── Territory ledger (migration 219, optional) ─────────────────────────────────

// Absent-table answer is cached for 10 minutes so a warm instance notices migration 219 landing.
let ledgerMissingUntil = 0;

/** Up to 25 rows per program; 40 programs stay under PostgREST's 1,000-row page. */
const LEDGER_CHUNK = 40;

/** Per-territory rights from radar_program_territory_rights; null when the table is absent. */
export async function fetchTerritoryLedger(db: Db, programKeys: string[]): Promise<Map<string, LedgerEntry[]> | null> {
  if (Date.now() < ledgerMissingUntil) return null;
  const out = new Map<string, LedgerEntry[]>();
  for (const part of chunks(uniq(programKeys), LEDGER_CHUNK)) {
    const { data, error } = await db.from('radar_program_territory_rights').select('program_key, territory, status, holder_name, source_url').in('program_key', part);
    if (error) {
      if (isMissingRelation(error)) { ledgerMissingUntil = Date.now() + 10 * 60_000; return null; }
      console.warn('[buyside] territory ledger read failed:', error.message);
      return null;
    }
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      const key = String(row.program_key);
      const list = out.get(key) ?? [];
      list.push(...ledgerEntriesFromRow(row));
      out.set(key, list);
    }
  }
  return out;
}

/**
 * Ledger territories (radar_territory_leaves()) to buyer territory codes. `part` marks a leaf
 * that is only a piece of the code: Taiwan alone being licensed does not make Greater China
 * held, but it does mean Greater China cannot be called open.
 */
const LEAF_CODES: Record<string, { code: string; part?: boolean }[]> = {
  japan: [{ code: 'JP' }], south_korea: [{ code: 'KR' }], india: [{ code: 'IN' }], australia_nz: [{ code: 'ANZ' }],
  us: [{ code: 'US' }], canada: [{ code: 'CA' }],
  china: [{ code: 'CN' }], hong_kong_macau: [{ code: 'CN', part: true }], taiwan: [{ code: 'CN', part: true }],
  asean: [{ code: 'SEA' }, { code: 'TH' }],
  eu: [{ code: 'EU' }, { code: 'IBERIA' }], uk: [{ code: 'EU', part: true }], switzerland: [{ code: 'EU', part: true }], europe_other: [{ code: 'EU', part: true }],
  gcc: [{ code: 'MENA' }], mena: [{ code: 'MENA' }], turkey: [{ code: 'MENA', part: true }],
  latam: [{ code: 'LATAM' }], brazil: [{ code: 'LATAM', part: true }], mexico: [{ code: 'LATAM', part: true }],
};
const HELD_STATUSES = new Set(['licensed_out', 'optioned', 'co_development', 'acquired']);

/** Entry territory meaning "a deal exists but its territories are not stated". */
export const ANY_TERRITORY = '*';

/** One ledger row (program x territory, migration 219) to buyer-territory entries. Exported for tests. */
export function ledgerEntriesFromRow(row: Record<string, unknown>): LedgerEntry[] {
  const status = String(row.status ?? '');
  const holder = typeof row.holder_name === 'string' ? row.holder_name : null;
  const url = typeof row.source_url === 'string' ? row.source_url : null;
  const held = HELD_STATUSES.has(status);
  if (row.territory === 'unknown_scope') return held ? [{ territory: ANY_TERRITORY, state: 'unknown', holder, url }] : [];
  return (LEAF_CODES[String(row.territory)] ?? []).map(({ code, part }) => ({
    territory: code,
    // Rights returned to the owner reopen a territory only when the row covers all of it.
    state: held && !part ? 'held' : status === 'retained_by_owner' && !part ? 'open' : 'unknown',
    holder,
    url,
  }));
}

// ── Linked deals ───────────────────────────────────────────────────────────────

export interface ProgramDeal extends LinkedDeal {
  program_key: string;
  link_created_at: string;
  upfront_usd: number | null;
}

export async function fetchProgramDeals(db: Db, programKeys: string[]): Promise<Map<string, ProgramDeal[]>> {
  const out = new Map<string, ProgramDeal[]>();
  const links: { program_key: string; deal_id: string; created_at: string }[] = [];
  for (const part of chunks(uniq(programKeys))) {
    const { data, error } = await db.from('radar_deal_program_links').select('program_key, deal_id, created_at').in('program_key', part);
    if (error) { console.warn('[buyside] deal links read failed:', error.message); break; }
    links.push(...((data ?? []) as typeof links));
  }
  const dealIds = uniq(links.map(l => l.deal_id));
  const deals = new Map<string, Record<string, unknown>>();
  for (const part of chunks(dealIds)) {
    const { data } = await db.from('deals_verified')
      .select('id, licensor_name, licensee_name, territory, territories_included, announced_date, deal_type, source_url, press_release_url, upfront_usd')
      .in('id', part);
    for (const d of (data ?? []) as Record<string, unknown>[]) deals.set(String(d.id), d);
  }
  for (const l of links) {
    const d = deals.get(l.deal_id);
    if (!d) continue;
    const list = out.get(l.program_key) ?? [];
    list.push({
      id: String(d.id),
      program_key: l.program_key,
      link_created_at: l.created_at,
      licensor_name: (d.licensor_name as string) ?? null,
      licensee_name: (d.licensee_name as string) ?? null,
      territory: (d.territory as string) ?? null,
      territories_included: (d.territories_included as string[]) ?? null,
      announced_date: (d.announced_date as string) ?? null,
      deal_type: (d.deal_type as string) ?? null,
      source_url: (d.source_url as string) ?? (d.press_release_url as string) ?? null,
      upfront_usd: d.upfront_usd == null ? null : Number(d.upfront_usd),
    });
    out.set(l.program_key, list);
  }
  return out;
}

// ── Readiness inputs ───────────────────────────────────────────────────────────

export interface ReadinessAsset {
  id: string;
  company_id: string | null;
  phase: string | null;
  owner_type: string | null;
  originator_region: string | null;
  deal_readiness_score: number | null;
}

export async function loadReadiness(db: Db, assets: ReadinessAsset[], buyerTerritory: string | null, now = new Date()): Promise<Map<string, QuickDealReadiness>> {
  const companyIds = uniq(assets.map(a => a.company_id));
  const assetIds = assets.map(a => a.id);
  const cutoff = new Date(now.getTime() - 3 * 365 * 86_400_000).toISOString().slice(0, 10);
  const today = now.toISOString().slice(0, 10);

  const companies = new Map<string, Record<string, unknown>>();
  const financials = new Map<string, ReadinessInputs['financials']>();
  const financing = new Map<string, ReadinessInputs['financing']>();
  const licensorDeals = new Map<string, LicensorDeal[]>();
  const signals = new Map<string, ReadinessInputs['intent_signals']>();
  const catalysts = new Map<string, ReadinessInputs['next_catalyst']>();

  for (const part of chunks(companyIds)) {
    const [co, fin, ev, dl] = await Promise.all([
      db.from('companies').select('id, name, company_type, total_annual_revenue, headquarters_region, hq_region').in('id', part),
      db.from('company_financials')
        .select('company_id, fiscal_period_end, runway_months, going_concern, atm_or_shelf_filed, total_liquidity, source_url, filed_at')
        .in('company_id', part).order('fiscal_period_end', { ascending: false }),
      db.from('company_financing_events')
        .select('company_id, event_type, amount_usd, announced_at, source_url')
        .in('company_id', part).gte('announced_at', cutoff).order('announced_at', { ascending: false }),
      db.from('deals_verified')
        .select('id, licensor_id, licensee_name, licensee_region, licensor_region, territory, territories_included, announced_date, source_url, press_release_url, asset_name, deal_type')
        .in('licensor_id', part).in('deal_type', ['license', 'option', 'collaboration']).order('announced_date', { ascending: false }),
    ]);
    for (const c of (co.data ?? []) as Record<string, unknown>[]) companies.set(String(c.id), c);
    for (const f of (fin.data ?? []) as Record<string, unknown>[]) {
      const k = String(f.company_id);
      if (!financials.has(k)) financials.set(k, f as unknown as NonNullable<ReadinessInputs['financials']>);
    }
    for (const e of (ev.data ?? []) as Record<string, unknown>[]) {
      const k = String(e.company_id);
      financing.set(k, [...(financing.get(k) ?? []), { event_type: String(e.event_type), amount_usd: e.amount_usd == null ? null : Number(e.amount_usd), announced_at: (e.announced_at as string) ?? null, source_url: (e.source_url as string) ?? null }]);
    }
    for (const d of (dl.data ?? []) as Record<string, unknown>[]) {
      const k = String(d.licensor_id);
      licensorDeals.set(k, [...(licensorDeals.get(k) ?? []), {
        id: String(d.id),
        licensee_name: (d.licensee_name as string) ?? null,
        licensee_region: (d.licensee_region as string) ?? null,
        licensor_region: (d.licensor_region as string) ?? null,
        territory: (d.territory as string) ?? null,
        territories_included: (d.territories_included as string[]) ?? null,
        announced_date: (d.announced_date as string) ?? null,
        source_url: (d.source_url as string) ?? (d.press_release_url as string) ?? null,
        asset_name: (d.asset_name as string) ?? null,
      }]);
    }
  }

  for (const part of chunks(assetIds)) {
    const [sig, cat] = await Promise.all([
      db.from('licensing_signals')
        .select('asset_id, signal_type, signal_value, evidence_text, evidence_url, evidence_date')
        .in('asset_id', part).eq('is_active', true).gt('signal_value', 0).not('evidence_url', 'is', null)
        .in('signal_type', ['strategic_review', 'management_commentary', 'bd_executive_hire', 'conference_activity']),
      db.from('asset_catalysts')
        .select('asset_id, catalyst_type, expected_date, source_url')
        .in('asset_id', part).gte('expected_date', today).order('expected_date', { ascending: true }),
    ]);
    for (const s of (sig.data ?? []) as Record<string, unknown>[]) {
      const k = String(s.asset_id);
      signals.set(k, [...(signals.get(k) ?? []), {
        signal_type: String(s.signal_type), signal_value: s.signal_value == null ? null : Number(s.signal_value),
        evidence_text: (s.evidence_text as string) ?? null, evidence_url: (s.evidence_url as string) ?? null, evidence_date: (s.evidence_date as string) ?? null,
      }]);
    }
    for (const c of (cat.data ?? []) as Record<string, unknown>[]) {
      const k = String(c.asset_id);
      if (!catalysts.has(k) && c.expected_date) {
        catalysts.set(k, { date: String(c.expected_date), label: String(c.catalyst_type ?? 'catalyst').replace(/_/g, ' '), url: (c.source_url as string) ?? null });
      }
    }
  }

  const out = new Map<string, QuickDealReadiness>();
  for (const a of assets) {
    const co = a.company_id ? companies.get(a.company_id) : undefined;
    out.set(a.id, computeQuickDealReadiness({
      company_name: (co?.name as string) ?? null,
      phase: a.phase,
      owner_type: a.owner_type,
      company_type: (co?.company_type as string) ?? null,
      company_region: a.originator_region ?? (co?.headquarters_region as string) ?? (co?.hq_region as string) ?? null,
      annual_revenue_usd: co?.total_annual_revenue == null ? null : Number(co.total_annual_revenue),
      engine_deal_readiness: a.deal_readiness_score,
      next_catalyst: catalysts.get(a.id) ?? null,
      financials: a.company_id ? financials.get(a.company_id) ?? null : null,
      financing: a.company_id ? financing.get(a.company_id) ?? [] : [],
      licensor_deals: a.company_id ? licensorDeals.get(a.company_id) ?? [] : [],
      intent_signals: signals.get(a.id) ?? [],
      buyer_territory: buyerTerritory,
      now,
    }));
  }
  return out;
}

// ── Candidates ─────────────────────────────────────────────────────────────────

const CANDIDATE_SELECT = 'id, program_key, asset_name, program_name, display_name, company_id, company_name, therapeutic_area, indication_specific, indication_category, modality, phase, originator_region, owner_type, ownership_status, partnership_status, competitive_heat, deal_readiness_score, score_probability, score_pct_universe, rights_available';

export const PRE_FILTER_LIMIT = 300;

export async function loadShortlistCandidates(db: Db, profile: BuyerProfile, now = new Date()): Promise<ShortlistCandidate[]> {
  let q = db.from('clinical_assets')
    .select(CANDIDATE_SELECT)
    .eq('program_primary', true)
    .neq('partnership_status', 'partnered')
    .not('ownership_status', 'in', `(${RADAR_OWNERSHIP_DEFAULT_EXCLUDED.join(',')})`)
    .in('owner_type', profile.owner_types.length ? profile.owner_types : ['industry']);
  if (profile.therapeutic_areas.length) q = q.in('therapeutic_area', profile.therapeutic_areas);
  if (profile.owner_regions.length) q = q.in('originator_region', profile.owner_regions);
  if (profile.max_competitive_heat != null) q = q.lte('competitive_heat', profile.max_competitive_heat);
  if (profile.min_deal_readiness > 0) q = q.gte('deal_readiness_score', profile.min_deal_readiness);
  const phases = phaseWindow(profile.phase_min, profile.phase_max);
  if (phases) q = q.in('phase', phases);
  const { data, error } = await q.order('score_probability', { ascending: false, nullsFirst: false }).limit(PRE_FILTER_LIMIT);
  if (error) throw new Error(`candidate query failed: ${error.message}`);
  return enrichCandidates(db, (data ?? []) as Record<string, unknown>[], profile.territory, now);
}

/** Phase slugs between min and max inclusive (vocab order), or null for no bound. */
export function phaseWindow(min: string | null, max: string | null): string[] | null {
  if (!min && !max) return null;
  const order = ['preclinical', 'early_phase_1', 'phase_1', 'phase_1_2', 'phase_2', 'phase_2_3', 'phase_3', 'phase_4'];
  const lo = min ? Math.max(0, order.indexOf(min)) : 0;
  const hiIdx = max ? order.indexOf(max) : order.length - 1;
  const hi = hiIdx < 0 ? order.length - 1 : hiIdx;
  return order.slice(lo, hi + 1);
}

export async function enrichCandidates(db: Db, rows: Record<string, unknown>[], territory: string, now = new Date()): Promise<ShortlistCandidate[]> {
  const keys = rows.map(r => String(r.program_key ?? `a:${r.id}`));
  const assetIds = rows.map(r => String(r.id));
  const companyIds = uniq(rows.map(r => (r.company_id as string) ?? null));
  const [verifs, ledger, deals, theses, companyTypes, readiness] = await Promise.all([
    fetchCurrentVerifications(db, keys),
    fetchTerritoryLedger(db, keys),
    fetchProgramDeals(db, keys),
    fetchTheses(db, assetIds),
    fetchCompanyTypes(db, companyIds),
    loadReadiness(db, rows.map(r => ({
      id: String(r.id), company_id: (r.company_id as string) ?? null, phase: (r.phase as string) ?? null,
      owner_type: (r.owner_type as string) ?? null, originator_region: (r.originator_region as string) ?? null,
      deal_readiness_score: r.deal_readiness_score == null ? null : Number(r.deal_readiness_score),
    })), territory, now),
  ]);
  return rows.map((r, i) => {
    const key = keys[i];
    const v = verifs.get(key) ?? null;
    const rights = resolveTerritoryRights({
      territory,
      verification: v ? { status: v.effective_status, territories_confirmed_open: v.territories_confirmed_open ?? [], territories_confirmed_held: v.territories_confirmed_held ?? [], evidence: v.evidence } : null,
      ledger: ledger?.get(key) ?? null,
      deals: deals.get(key) ?? [],
      engine_rights: (r.rights_available as string[]) ?? null,
    });
    const t = theses.get(String(r.id));
    return {
      asset_id: String(r.id),
      program_key: key,
      asset_name: String(r.display_name ?? r.program_name ?? r.asset_name ?? 'Unnamed program'),
      company_id: (r.company_id as string) ?? null,
      company_name: String(r.company_name ?? 'Unknown owner'),
      company_type: r.company_id ? companyTypes.get(String(r.company_id)) ?? null : null,
      therapeutic_area: (r.therapeutic_area as string) ?? null,
      indication: (r.indication_specific as string) ?? (r.indication_category as string) ?? null,
      modality: (r.modality as string) ?? null,
      phase: (r.phase as string) ?? null,
      originator_region: (r.originator_region as string) ?? null,
      owner_type: (r.owner_type as string) ?? null,
      ownership_status: (r.ownership_status as string) ?? null,
      partnership_status: (r.partnership_status as string) ?? null,
      competitive_heat: r.competitive_heat == null ? null : Number(r.competitive_heat),
      deal_readiness_score: r.deal_readiness_score == null ? null : Number(r.deal_readiness_score),
      score_probability: r.score_probability == null ? null : Number(r.score_probability),
      score_pct_universe: r.score_pct_universe == null ? null : Number(r.score_pct_universe),
      rights,
      verification: { status: v?.effective_status ?? 'unverified', verified_at: v?.verified_at ?? null, id: v?.id ?? null },
      readiness: readiness.get(String(r.id)) ?? null,
      terms: t ?? null,
    };
  });
}

async function fetchTheses(db: Db, assetIds: string[]): Promise<Map<string, NonNullable<ShortlistCandidate['terms']>>> {
  const out = new Map<string, NonNullable<ShortlistCandidate['terms']>>();
  for (const part of chunks(assetIds)) {
    const { data } = await db.from('radar_deal_theses')
      .select('asset_id, predicted_upfront_low, predicted_upfront_mid, predicted_upfront_high, comp_count, insufficient_comps')
      .in('asset_id', part);
    for (const t of (data ?? []) as Record<string, unknown>[]) {
      if (t.insufficient_comps) continue;
      out.set(String(t.asset_id), {
        upfront_low: t.predicted_upfront_low == null ? null : Number(t.predicted_upfront_low),
        upfront_mid: t.predicted_upfront_mid == null ? null : Number(t.predicted_upfront_mid),
        upfront_high: t.predicted_upfront_high == null ? null : Number(t.predicted_upfront_high),
        comp_count: t.comp_count == null ? null : Number(t.comp_count),
      });
    }
  }
  return out;
}

async function fetchCompanyTypes(db: Db, companyIds: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (const part of chunks(companyIds)) {
    const { data } = await db.from('companies').select('id, company_type').in('id', part);
    for (const c of (data ?? []) as { id: string; company_type: string | null }[]) out.set(c.id, c.company_type);
  }
  return out;
}

export async function buildShortlistForProfile(db: Db, profile: BuyerProfile, now = new Date()): Promise<BuildResult> {
  const candidates = await loadShortlistCandidates(db, profile, now);
  return buildShortlist(candidates, profile);
}
