/**
 * Quick-deal readiness (migration 220), pure.
 *
 * Extends the engine's deal_readiness_score (lib/radar/signal-detection.ts
 * computeDealReadiness: phase, patent/regulatory/publication factors, partnership,
 * confidence) with the things a regional buyer asks before spending time on an owner:
 *
 *   cash        runway from the last filing, going-concern language, shelf/ATM
 *   financing   recent raises (a raise just closed lowers urgency; a small one does not)
 *   regional    the licensor has split rights by region before
 *   intent      partnering-intent signals with a source (BD hires, strategic review,
 *               partnering commentary, conference presence)
 *   timing      phase and a catalyst inside 12 months
 *   owner       small/mid biotech > large pharma (and academic, slower to license)
 *   asia        China/Korea licensors with ex-region deal history
 *   engine      the existing deal_readiness_score, as one factor among the others
 *
 * Every factor carries its points, its maximum, a plain detail and the source links
 * behind it. The score is an ordering aid only; the factors are what the team reads.
 * No factor scores on an unsourced fact: a factor without a source shows 0 with
 * "no source on file".
 */

import { dealCoversTerritory, isRegionalDeal, territoryName } from './territories';

export interface ReadinessSource {
  label: string;
  url: string | null;
  date: string | null;
}

export interface ReadinessFactor {
  key: 'cash' | 'financing' | 'regional' | 'intent' | 'timing' | 'owner' | 'asia' | 'engine';
  label: string;
  points: number;
  max: number;
  detail: string;
  sources: ReadinessSource[];
  /** Regional factor only: the owner's deals that reach the buyer's territory. */
  buyer_territory_deals?: number;
}

export interface QuickDealReadiness {
  /** 0-100, ordering aid only. */
  score: number;
  band: 'high' | 'medium' | 'low';
  factors: ReadinessFactor[];
}

export interface FinancialSnapshot {
  fiscal_period_end: string | null;
  runway_months: number | null;
  going_concern: boolean | null;
  atm_or_shelf_filed: boolean | null;
  total_liquidity: number | null;
  source_url: string | null;
  filed_at: string | null;
}

export interface FinancingEvent {
  event_type: string;
  amount_usd: number | null;
  announced_at: string | null;
  source_url: string | null;
}

export interface LicensorDeal {
  id: string;
  licensee_name: string | null;
  licensee_region: string | null;
  licensor_region: string | null;
  territory: string | null;
  territories_included: string[] | null;
  announced_date: string | null;
  source_url: string | null;
  asset_name: string | null;
}

export interface IntentSignal {
  signal_type: string;
  signal_value: number | null;
  evidence_text: string | null;
  evidence_url: string | null;
  evidence_date: string | null;
}

export interface ReadinessInputs {
  company_name?: string | null;
  phase: string | null;
  owner_type: string | null;
  company_type: string | null;
  company_region: string | null;
  annual_revenue_usd: number | null;
  engine_deal_readiness: number | null;
  next_catalyst: { date: string; label: string; url: string | null } | null;
  financials: FinancialSnapshot | null;
  financing: FinancingEvent[];
  licensor_deals: LicensorDeal[];
  intent_signals: IntentSignal[];
  /** Buyer territory code (JP, KR, ...); sharpens the regional factor. */
  buyer_territory?: string | null;
  now?: Date;
}

const INTENT_TYPES: Record<string, string> = {
  strategic_review: 'Strategic review or restructuring',
  management_commentary: 'Partnering commentary',
  bd_executive_hire: 'Business development activity',
  conference_activity: 'Partnering conference presence',
};

function monthsBetween(a: string | null, now: Date): number | null {
  if (!a) return null;
  const t = new Date(a).getTime();
  if (!Number.isFinite(t)) return null;
  return (now.getTime() - t) / (30.44 * 86_400_000);
}

/** "June 2027" (US style; text may reach a buyer). */
export function monthYear(d: string | null | undefined): string {
  if (!d) return 'date n/a';
  const dt = new Date(d.length === 10 ? `${d}T12:00:00Z` : d);
  return Number.isFinite(dt.getTime()) ? dt.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : 'date n/a';
}

function fmtUsdM(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return 'undisclosed amount';
  const m = v / 1e6;
  return m >= 100 ? `US$${Math.round(m)}M` : `US$${m.toFixed(1)}M`;
}

const PHASE_POINTS: Record<string, number> = {
  phase_3: 12, phase_2_3: 11, phase_2: 9, phase_1_2: 6, phase_1: 4, early_phase_1: 3, preclinical: 2, phase_4: 8,
};

export function cashFactor(f: FinancialSnapshot | null, now: Date): ReadinessFactor {
  const base = { key: 'cash' as const, label: 'Cash runway', max: 20 };
  if (!f || !f.source_url) return { ...base, points: 0, detail: 'No cash filing on file', sources: [] };
  const age = monthsBetween(f.fiscal_period_end ?? f.filed_at, now);
  const src: ReadinessSource[] = [{ label: `Filing, period ended ${f.fiscal_period_end ?? 'n/a'}`, url: f.source_url, date: f.filed_at }];
  if (age != null && age > 18) return { ...base, points: 0, detail: `Last filing is ${Math.round(age)} months old`, sources: src };
  let points = 0;
  const parts: string[] = [];
  const r = f.runway_months;
  // The stored flag is a full-text hit for "substantial doubt", which well-funded filers also
  // print as boilerplate. It counts only when the reported runway is short as well.
  if (f.going_concern && r != null && Number.isFinite(r) && r <= 12) { points = 20; parts.push('going-concern language in the last filing'); }
  if (r != null && Number.isFinite(r)) {
    const left = Math.max(0, r - (age ?? 0));
    parts.push(`about ${Math.round(left)} months of runway left`);
    if (left <= 12) points = Math.max(points, 20);
    else if (left <= 24) points = Math.max(points, 10);
  }
  if (f.atm_or_shelf_filed) { points = Math.min(20, points + 3); parts.push('shelf or at-the-market program filed'); }
  return { ...base, points, detail: parts.length ? parts.join('; ') : 'Runway not reported', sources: src };
}

export function financingFactor(events: FinancingEvent[], now: Date): ReadinessFactor {
  const base = { key: 'financing' as const, label: 'Recent financing', max: 5 };
  const recent = events
    .filter(e => e.source_url && (monthsBetween(e.announced_at, now) ?? 99) <= 18)
    .sort((a, b) => (b.announced_at ?? '').localeCompare(a.announced_at ?? ''));
  if (!recent.length) return { ...base, points: 0, detail: 'No sourced raise in the last 18 months', sources: [] };
  const big = recent.find(e => (e.amount_usd ?? 0) >= 100e6 && (monthsBetween(e.announced_at, now) ?? 99) <= 9);
  const sources = recent.slice(0, 3).map(e => ({ label: `${e.event_type.replace(/_/g, ' ')}, ${fmtUsdM(e.amount_usd)}`, url: e.source_url, date: e.announced_at }));
  if (big) return { ...base, points: 0, detail: `Raised ${fmtUsdM(big.amount_usd)} in ${monthYear(big.announced_at)}, so less pressure to license now`, sources };
  return { ...base, points: 5, detail: `${recent.length} smaller raise${recent.length > 1 ? 's' : ''} in 18 months; still funding itself in tranches`, sources };
}

export function regionalFactor(deals: LicensorDeal[], buyerTerritory: string | null | undefined): ReadinessFactor {
  const base = { key: 'regional' as const, label: 'Licenses by region', max: 25 };
  const regional = deals.filter(d => d.source_url && isRegionalDeal(d));
  if (!regional.length) return { ...base, points: 0, detail: 'No sourced regional license by this owner', sources: [] };
  let points = regional.length >= 2 ? 20 : 12;
  const intoBuyer = buyerTerritory ? regional.filter(d => dealCoversTerritory(d, buyerTerritory) === 'yes') : [];
  if (intoBuyer.length) points += 5;
  const sources = regional
    .sort((a, b) => (b.announced_date ?? '').localeCompare(a.announced_date ?? ''))
    .slice(0, 4)
    .map(d => ({ label: `${d.asset_name ?? 'License'} to ${d.licensee_name ?? 'partner'} (${d.territory ?? 'regional'})`, url: d.source_url, date: d.announced_date }));
  const detail = `${regional.length} regional license${regional.length > 1 ? 's' : ''} on record` +
    (intoBuyer.length ? `; ${intoBuyer.length} cover${intoBuyer.length > 1 ? '' : 's'} ${territoryName(buyerTerritory!)}` : '');
  return { ...base, points: Math.min(points, base.max), detail, sources, buyer_territory_deals: intoBuyer.length };
}

export function intentFactor(signals: IntentSignal[], companyName?: string | null): ReadinessFactor {
  const base = { key: 'intent' as const, label: 'Partnering intent', max: 15 };
  // News roundups match on keywords: a strategic review counts only if the evidence names the owner.
  const owner = (companyName ?? '').toLowerCase().split(/[^a-z0-9]+/).find(w => w.length >= 3) ?? null;
  const hits = signals
    .filter(s => s.signal_type !== 'strategic_review' || !owner || (s.evidence_text ?? '').toLowerCase().includes(owner))
    .filter(s => INTENT_TYPES[s.signal_type] && (s.signal_value ?? 0) > 0 && s.evidence_url)
    .sort((a, b) => (b.signal_value ?? 0) - (a.signal_value ?? 0));
  if (!hits.length) return { ...base, points: 0, detail: 'No sourced partnering signal', sources: [] };
  const top = hits[0].signal_value ?? 0;
  const points = Math.min(base.max, Math.round((top / 100) * 12) + (hits.length > 1 ? 3 : 0));
  return {
    ...base,
    points,
    detail: hits.slice(0, 3).map(h => INTENT_TYPES[h.signal_type]).join('; '),
    sources: hits.slice(0, 3).map(h => ({ label: (h.evidence_text ?? INTENT_TYPES[h.signal_type]).slice(0, 140), url: h.evidence_url, date: h.evidence_date })),
  };
}

export function timingFactor(phase: string | null, catalyst: ReadinessInputs['next_catalyst'], now: Date): ReadinessFactor {
  const base = { key: 'timing' as const, label: 'Stage and next catalyst', max: 17 };
  const p = PHASE_POINTS[phase ?? ''] ?? 0;
  const months = catalyst ? -(monthsBetween(catalyst.date, now) ?? 99) : null;
  const soon = months != null && months >= 0 && months <= 12;
  const detail = `${(phase ?? 'unknown phase').replace('phase_1_2', 'phase 1/2').replace('phase_2_3', 'phase 2/3').replace(/_/g, ' ').replace('phase', 'Phase')}` +
    (soon && catalyst ? `; ${catalyst.label} expected ${monthYear(catalyst.date)}` : '; no dated catalyst in the next 12 months');
  return {
    ...base,
    points: Math.min(base.max, p + (soon ? 5 : 0)),
    detail,
    sources: soon && catalyst ? [{ label: catalyst.label, url: catalyst.url, date: catalyst.date }] : [],
  };
}

export function ownerFactor(ownerType: string | null, companyType: string | null, revenue: number | null): ReadinessFactor {
  const base = { key: 'owner' as const, label: 'Owner type', max: 15, sources: [] as ReadinessSource[] };
  if (ownerType && ownerType !== 'industry') {
    const academic = ['academic', 'hospital', 'government', 'network'].includes(ownerType);
    return { ...base, points: academic ? 5 : 3, detail: academic ? 'Academic or public owner: licensable, usually slower' : 'Non-industry owner' };
  }
  if (companyType === 'large_pharma' || companyType === 'large_biotech' || (revenue ?? 0) >= 5e9) {
    return { ...base, points: 0, detail: 'Large company: regional out-licensing is the exception' };
  }
  if (companyType === 'mid_pharma' || companyType === 'specialty' || (revenue ?? 0) >= 5e8) {
    return { ...base, points: 8, detail: 'Mid-size company: licenses regions it will not commercialize' };
  }
  return { ...base, points: 15, detail: 'Small or mid biotech: regional partners fund development' };
}

export function asiaFactor(region: string | null, deals: LicensorDeal[]): ReadinessFactor {
  const base = { key: 'asia' as const, label: 'China/Korea licensor going ex-region', max: 10 };
  if (region !== 'china' && region !== 'south_korea') {
    return { ...base, points: 0, detail: 'Not a China or Korea licensor', sources: [] };
  }
  const ex = deals.filter(d => d.source_url && d.licensee_region && d.licensee_region !== region);
  if (!ex.length) return { ...base, points: 3, detail: `${region === 'china' ? 'China' : 'Korea'} licensor; no sourced ex-region deal yet`, sources: [] };
  return {
    ...base,
    points: 10,
    detail: `${ex.length} ex-region license${ex.length > 1 ? 's' : ''} by this owner`,
    sources: ex.slice(0, 3).map(d => ({ label: `${d.asset_name ?? 'License'} to ${d.licensee_name ?? 'partner'}`, url: d.source_url, date: d.announced_date })),
  };
}

export function engineFactor(score: number | null): ReadinessFactor {
  const v = score != null && Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : null;
  return {
    key: 'engine',
    label: 'Engine deal readiness',
    max: 10,
    points: v == null ? 0 : Math.round(v / 10),
    detail: v == null ? 'Not scored' : `${Math.round(v)} of 100 (phase, partnership status, data confidence)`,
    sources: [],
  };
}

export function computeQuickDealReadiness(input: ReadinessInputs): QuickDealReadiness {
  const now = input.now ?? new Date();
  const factors = [
    cashFactor(input.financials, now),
    financingFactor(input.financing, now),
    regionalFactor(input.licensor_deals, input.buyer_territory),
    intentFactor(input.intent_signals, input.company_name),
    timingFactor(input.phase, input.next_catalyst, now),
    ownerFactor(input.owner_type, input.company_type, input.annual_revenue_usd),
    asiaFactor(input.company_region, input.licensor_deals),
    engineFactor(input.engine_deal_readiness),
  ];
  const max = factors.reduce((s, f) => s + f.max, 0);
  const pts = factors.reduce((s, f) => s + f.points, 0);
  const score = Math.round((pts / max) * 100);
  return { score, band: score >= 50 ? 'high' : score >= 30 ? 'medium' : 'low', factors };
}
