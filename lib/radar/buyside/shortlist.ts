/**
 * Buyer shortlist builder (migration 220), pure.
 *
 * Given candidate programs (already narrowed by the loader's SQL filters) and a
 * buyer profile, decide which belong on the list, why, and in what order. Then the
 * rules that keep the list honest once it exists:
 *   - per-item status: candidate -> verified -> sent -> interested | pass (or dropped);
 *     'sent' needs a current verification;
 *   - the export guard: a buyer-facing export holds only verified programs unless
 *     the caller asks for an internal preview.
 */

import { isOwnershipHiddenByDefault } from '@/lib/radar/ownership';
import { RADAR_PHASE_RANK } from '@/lib/radar/vocab';
import { modalitiesMatch } from '@/lib/comparables/match-normalize';
import { territoryDef } from './territories';
import type { EffectiveStatus } from './verification';
import type { QuickDealReadiness } from './readiness';

export interface BuyerProfile {
  /** Buyer territory code (lib/radar/buyside/territories.ts). */
  territory: string;
  therapeutic_areas: string[];
  modalities: string[];
  phase_min: string | null;
  phase_max: string | null;
  /** clinical_assets.competitive_heat ceiling (0-100); null = no limit. */
  max_competitive_heat: number | null;
  /** clinical_assets.originator_region values; empty = any. */
  owner_regions: string[];
  /** clinical_assets.owner_type values; empty = industry only. */
  owner_types: string[];
  /** Drop programs of large pharma / large biotech. */
  exclude_large_owners: boolean;
  /** Engine deal_readiness_score floor (radar_user_mandates.min_deal_readiness). */
  min_deal_readiness: number;
  /** Keep programs whose rights in the territory are only engine-inferred. */
  include_unconfirmed_rights: boolean;
  limit: number;
}

export const DEFAULT_PROFILE: Omit<BuyerProfile, 'territory'> = {
  therapeutic_areas: [],
  modalities: [],
  phase_min: null,
  phase_max: null,
  max_competitive_heat: null,
  owner_regions: [],
  owner_types: [],
  exclude_large_owners: true,
  min_deal_readiness: 0,
  include_unconfirmed_rights: true,
  limit: 25,
};

/** Where the territory answer came from, best first. */
export type RightsSource = 'verified' | 'ledger' | 'deal' | 'engine' | 'none';
export type RightsState = 'open' | 'held' | 'unknown';

export interface TerritoryRights {
  state: RightsState;
  source: RightsSource;
  /** Holder when held; a plain note otherwise. */
  detail: string | null;
  url: string | null;
}

export interface ShortlistCandidate {
  asset_id: string;
  program_key: string;
  asset_name: string;
  company_id: string | null;
  company_name: string;
  company_type: string | null;
  therapeutic_area: string | null;
  indication: string | null;
  modality: string | null;
  phase: string | null;
  originator_region: string | null;
  owner_type: string | null;
  ownership_status: string | null;
  partnership_status: string | null;
  competitive_heat: number | null;
  deal_readiness_score: number | null;
  score_probability: number | null;
  score_pct_universe: number | null;
  rights: TerritoryRights;
  verification: { status: EffectiveStatus; verified_at: string | null; id: string | null };
  readiness: QuickDealReadiness | null;
  terms: { upfront_low: number | null; upfront_mid: number | null; upfront_high: number | null; comp_count: number | null } | null;
}

export interface RankedCandidate extends ShortlistCandidate {
  rank: number;
  rank_score: number;
  match_reasons: string[];
  flags: string[];
}

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().trim();

function phaseRank(p: string | null | undefined): number {
  return p ? RADAR_PHASE_RANK[p] ?? 0 : 0;
}

const LARGE = new Set(['large_pharma', 'large_biotech']);

/** Why a candidate is excluded, or null when it fits the profile. */
export function exclusionReason(c: ShortlistCandidate, p: BuyerProfile): string | null {
  if (c.ownership_status && isOwnershipHiddenByDefault(c.ownership_status)) return 'not an available program';
  if (c.partnership_status === 'partnered') return 'already partnered';
  if (p.therapeutic_areas.length && !p.therapeutic_areas.some(t => norm(t) === norm(c.therapeutic_area))) return 'therapeutic area';
  if (p.modalities.length && !(c.modality && p.modalities.some(m => modalitiesMatch(m, c.modality)))) return 'modality';
  const r = phaseRank(c.phase);
  if (p.phase_min && (r === 0 || r < phaseRank(p.phase_min))) return 'phase';
  if (p.phase_max && (r === 0 || r > phaseRank(p.phase_max))) return 'phase';
  const owners = p.owner_types.length ? p.owner_types : ['industry'];
  if (!owners.includes(c.owner_type ?? 'unknown')) return 'owner type';
  if (p.owner_regions.length && !p.owner_regions.includes(c.originator_region ?? '')) return 'owner region';
  if (p.exclude_large_owners && LARGE.has(c.company_type ?? '')) return 'large owner';
  if (p.max_competitive_heat != null && (c.competitive_heat ?? 0) > p.max_competitive_heat) return 'crowded';
  if (p.min_deal_readiness > 0 && (c.deal_readiness_score ?? 0) < p.min_deal_readiness) return 'deal readiness';
  // The owner's own home market is not something it licenses out to a regional buyer.
  const def = territoryDef(p.territory);
  if (def && c.originator_region && def.regions.includes(c.originator_region) && ['JP', 'KR', 'CN'].includes(def.code)) {
    return 'owner is based in the buyer territory';
  }
  if (c.rights.state === 'held') return 'territory held';
  if (c.verification.status === 'rejected') return 'rejected at verification';
  if (!p.include_unconfirmed_rights && c.rights.source === 'engine') return 'rights unconfirmed';
  return null;
}

const RIGHTS_BONUS: Record<RightsSource, number> = { verified: 20, ledger: 12, deal: 6, engine: 0, none: 0 };

/**
 * Ordering: quick-deal readiness (50%), engine probability percentile (30%), a
 * bonus for how well the open territory is established, minus a crowding penalty.
 * Transparent on purpose: the components are returned in `flags`/`match_reasons`
 * and the readiness factors travel with the row.
 */
export function rankScore(c: ShortlistCandidate): number {
  const readiness = c.readiness?.score ?? 0;
  const pct = c.score_pct_universe ?? (c.score_probability != null ? c.score_probability * 100 : 0);
  const rights = c.rights.state === 'open' ? RIGHTS_BONUS[c.rights.source] : 0;
  const crowding = Math.max(0, (c.competitive_heat ?? 0) - 50) * 0.2;
  return Math.round((readiness * 0.5 + pct * 0.3 + rights - crowding) * 10) / 10;
}

export function matchReasons(c: ShortlistCandidate, p: BuyerProfile): string[] {
  const out: string[] = [];
  if (p.therapeutic_areas.length && c.therapeutic_area) out.push(`Therapeutic area: ${c.therapeutic_area.replace(/_/g, ' ')}`);
  if (p.modalities.length && c.modality) out.push(`Modality: ${c.modality.replace(/_/g, ' ')}`);
  if ((p.phase_min || p.phase_max) && c.phase) out.push(`Stage: ${c.phase.replace(/_/g, ' ').replace('phase', 'Phase')}`);
  const where = territoryDef(p.territory)?.label ?? p.territory;
  if (c.rights.state === 'open') {
    out.push(c.rights.source === 'verified' ? `${where} rights confirmed open` :
      c.rights.source === 'ledger' ? `${where} rights open per territory ledger` :
      c.rights.source === 'deal' ? `No recorded deal covers ${where}` : `${where} rights not yet confirmed`);
  }
  if (c.readiness && c.readiness.band !== 'low') {
    const top = [...c.readiness.factors].sort((a, b) => b.points / b.max - a.points / a.max)[0];
    if (top && top.points > 0) out.push(`${top.label}: ${top.detail}`);
  }
  return out;
}

export function candidateFlags(c: ShortlistCandidate): string[] {
  const f: string[] = [];
  // A partner with a deal in this territory may hold an option over the owner's other programs.
  if (c.rights.state !== 'held' && c.verification.status !== 'verified' && c.readiness?.factors.some(f => (f.buyer_territory_deals ?? 0) > 0)) {
    f.push('owner has a partner in this territory: check portfolio options');
  }
  if (c.verification.status !== 'verified') f.push(c.verification.status === 'stale' ? 'Verification stale' : 'Not verified');
  if (c.rights.source === 'engine' || c.rights.state === 'unknown') f.push('Territory rights unconfirmed');
  if (c.partnership_status === 'partially_partnered') f.push('Partnered in some territories');
  if ((c.competitive_heat ?? 0) >= 70) f.push('Crowded class');
  if (c.phase === 'phase_4') f.push('Approved product: check local approval path');
  return f;
}

export interface BuildResult {
  items: RankedCandidate[];
  excluded: { asset_id: string; asset_name: string; company_name: string; reason: string }[];
}

export function buildShortlist(candidates: ShortlistCandidate[], profile: BuyerProfile): BuildResult {
  const excluded: BuildResult['excluded'] = [];
  const kept: ShortlistCandidate[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (seen.has(c.program_key)) continue;
    seen.add(c.program_key);
    const reason = exclusionReason(c, profile);
    if (reason) excluded.push({ asset_id: c.asset_id, asset_name: c.asset_name, company_name: c.company_name, reason });
    else kept.push(c);
  }
  const ranked = kept
    .map(c => ({ c, s: rankScore(c) }))
    .sort((a, b) => b.s - a.s || a.c.asset_name.localeCompare(b.c.asset_name))
    .slice(0, Math.max(1, Math.min(profile.limit, 100)))
    .map(({ c, s }, i) => ({ ...c, rank: i + 1, rank_score: s, match_reasons: matchReasons(c, profile), flags: candidateFlags(c) }));
  return { items: ranked, excluded };
}

// ── Pipeline status ────────────────────────────────────────────────────────────

export type ItemStatus = 'candidate' | 'verified' | 'sent' | 'interested' | 'pass' | 'dropped';

const TRANSITIONS: Record<ItemStatus, ItemStatus[]> = {
  candidate: ['verified', 'dropped'],
  verified: ['sent', 'candidate', 'dropped'],
  sent: ['interested', 'pass', 'dropped'],
  interested: ['pass', 'dropped'],
  pass: ['interested'],
  dropped: ['candidate'],
};

export interface TransitionInput {
  from: ItemStatus;
  to: ItemStatus;
  verification: EffectiveStatus;
  reason?: string | null;
}

/** null when allowed; otherwise why not. */
export function transitionError(t: TransitionInput): string | null {
  if (t.from === t.to) return null;
  if (!TRANSITIONS[t.from]?.includes(t.to)) return `Cannot move from ${t.from} to ${t.to}`;
  if ((t.to === 'verified' || t.to === 'sent') && t.verification !== 'verified') {
    return t.verification === 'stale'
      ? 'The verification is stale (expired or a new deal was linked). Re-verify first.'
      : 'Verify the program for client use first.';
  }
  if (t.to === 'pass' && !(t.reason ?? '').trim()) return 'Record the buyer\'s reason for passing';
  return null;
}

/** Status after a verification change: a sent item keeps its history; an unsent one follows the verification. */
export function reconcileWithVerification(status: ItemStatus, verification: EffectiveStatus): ItemStatus {
  if (status === 'verified' && verification !== 'verified') return 'candidate';
  if (status === 'candidate' && verification === 'verified') return 'verified';
  return status;
}

// ── Export guard ───────────────────────────────────────────────────────────────

export interface ExportOptions {
  /** Internal preview: include unverified programs, each marked preliminary. */
  includeUnverified: boolean;
}

export interface Exportable { verification: { status: EffectiveStatus }; status?: ItemStatus }

/**
 * Programs a buyer-facing export may include. By default: verified only, never
 * dropped or rejected. With includeUnverified the caller gets an internal preview,
 * and the renderer must stamp it as such.
 */
export function exportableItems<T extends Exportable>(items: T[], opts: ExportOptions = { includeUnverified: false }): { items: T[]; withheld: number; preview: boolean } {
  const live = items.filter(i => i.status !== 'dropped' && i.verification.status !== 'rejected');
  const verified = live.filter(i => i.verification.status === 'verified');
  if (!opts.includeUnverified) return { items: verified, withheld: live.length - verified.length, preview: false };
  return { items: live, withheld: 0, preview: live.some(i => i.verification.status !== 'verified') };
}
