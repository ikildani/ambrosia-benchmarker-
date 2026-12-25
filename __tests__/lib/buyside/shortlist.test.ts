import { buildShortlist, exclusionReason, exportableItems, rankScore, DEFAULT_PROFILE, type BuyerProfile, type ShortlistCandidate } from '@/lib/radar/buyside/shortlist';
import { resolveTerritoryRights, rightsLabel } from '@/lib/radar/buyside/rights';
import { dealCoversTerritory, isRegionalDeal } from '@/lib/radar/buyside/territories';
import type { QuickDealReadiness } from '@/lib/radar/buyside/readiness';

const readiness = (score: number): QuickDealReadiness => ({ score, band: score >= 50 ? 'high' : score >= 30 ? 'medium' : 'low', factors: [] });

const cand = (over: Partial<ShortlistCandidate> = {}): ShortlistCandidate => ({
  asset_id: over.asset_id ?? 'a1', program_key: over.program_key ?? over.asset_id ?? 'a1', asset_name: 'ABC-101', company_id: 'c1', company_name: 'Example Bio',
  company_type: 'mid_biotech', therapeutic_area: 'oncology', indication: 'NSCLC', modality: 'antibody', phase: 'phase_2',
  originator_region: 'south_korea', owner_type: 'industry', ownership_status: 'originator', partnership_status: 'unpartnered',
  competitive_heat: 40, deal_readiness_score: 60, score_probability: 0.2, score_pct_universe: 80,
  rights: { state: 'open', source: 'engine', detail: null, url: null },
  verification: { status: 'unverified', verified_at: null, id: null },
  readiness: readiness(50), terms: null, ...over,
});

const profile = (over: Partial<BuyerProfile> = {}): BuyerProfile => ({ ...DEFAULT_PROFILE, territory: 'JP', therapeutic_areas: ['oncology', 'immunology'], phase_min: 'phase_2', phase_max: 'phase_3', ...over });

describe('exclusionReason', () => {
  it('keeps a fitting program', () => expect(exclusionReason(cand(), profile())).toBeNull());
  it.each([
    [{ therapeutic_area: 'neurology' }, 'therapeutic area'],
    [{ phase: 'phase_1' }, 'phase'],
    [{ phase: 'phase_4' }, 'phase'],
    [{ partnership_status: 'partnered' }, 'already partnered'],
    [{ ownership_status: 'marketed_other' }, 'not an available program'],
    [{ owner_type: 'academic' }, 'owner type'],
    [{ company_type: 'large_pharma' }, 'large owner'],
    [{ rights: { state: 'held' as const, source: 'deal' as const, detail: 'Partner', url: null } }, 'territory held'],
    [{ verification: { status: 'rejected' as const, verified_at: null, id: 'v' } }, 'rejected at verification'],
    [{ originator_region: 'japan' }, 'owner is based in the buyer territory'],
  ])('excludes %o', (over, reason) => expect(exclusionReason(cand(over as Partial<ShortlistCandidate>), profile())).toBe(reason));
  it('applies the crowding ceiling', () => expect(exclusionReason(cand({ competitive_heat: 85 }), profile({ max_competitive_heat: 70 }))).toBe('crowded'));
  it('can require confirmed rights', () => expect(exclusionReason(cand(), profile({ include_unconfirmed_rights: false }))).toBe('rights unconfirmed'));
  it('modality filter is alias-aware', () => expect(exclusionReason(cand({ modality: 'antibody' }), profile({ modalities: ['mab'] }))).toBeNull());
});

describe('ranking', () => {
  it('verified open rights outrank engine-inferred at equal readiness', () => {
    const v = cand({ asset_id: 'v', rights: { state: 'open', source: 'verified', detail: null, url: 'https://x' }, verification: { status: 'verified', verified_at: '2026-12-01', id: 'x' } });
    const e = cand({ asset_id: 'e' });
    expect(rankScore(v)).toBeGreaterThan(rankScore(e));
    const out = buildShortlist([e, v], profile());
    expect(out.items.map(i => i.asset_id)).toEqual(['v', 'e']);
    expect(out.items[0].rank).toBe(1);
  });
  it('readiness drives the order; crowding costs', () => {
    const hi = cand({ asset_id: 'hi', readiness: readiness(80) });
    const lo = cand({ asset_id: 'lo', readiness: readiness(20) });
    const crowded = cand({ asset_id: 'cr', readiness: readiness(80), competitive_heat: 100 });
    expect(buildShortlist([lo, crowded, hi], profile()).items.map(i => i.asset_id)).toEqual(['hi', 'cr', 'lo']);
  });
  it('dedupes programs, honors the limit, reports exclusions', () => {
    const out = buildShortlist([cand({ asset_id: 'a' }), cand({ asset_id: 'b', program_key: 'a' }), cand({ asset_id: 'c' }), cand({ asset_id: 'n', therapeutic_area: 'neurology' })], profile({ limit: 1 }));
    expect(out.items).toHaveLength(1);
    expect(out.excluded).toEqual([expect.objectContaining({ asset_id: 'n', reason: 'therapeutic area' })]);
  });
  it('warns when the owner already has a partner in the buyer territory', () => {
    const r: QuickDealReadiness = { ...readiness(50), factors: [{ key: 'regional', label: 'x', points: 17, max: 25, detail: 'x', sources: [], buyer_territory_deals: 1 }] };
    expect(buildShortlist([cand({ readiness: r })], profile()).items[0].flags.join()).toMatch(/check portfolio options/);
    expect(buildShortlist([cand()], profile()).items[0].flags.join()).not.toMatch(/portfolio/);
  });
  it('flags unverified and unconfirmed rows and explains the match', () => {
    const [item] = buildShortlist([cand()], profile()).items;
    expect(item.flags).toEqual(expect.arrayContaining(['Not verified', 'Territory rights unconfirmed']));
    expect(item.match_reasons).toEqual(expect.arrayContaining(['Therapeutic area: oncology', 'Japan rights not yet confirmed']));
  });
});

describe('export guard', () => {
  const items = [
    { id: 1, verification: { status: 'verified' as const }, status: 'verified' as const },
    { id: 2, verification: { status: 'unverified' as const }, status: 'candidate' as const },
    { id: 3, verification: { status: 'stale' as const }, status: 'sent' as const },
    { id: 4, verification: { status: 'verified' as const }, status: 'dropped' as const },
    { id: 5, verification: { status: 'rejected' as const }, status: 'candidate' as const },
  ];
  it('exports only verified programs by default', () => {
    const r = exportableItems(items);
    expect(r.items.map(i => i.id)).toEqual([1]);
    expect(r.withheld).toBe(2);
    expect(r.preview).toBe(false);
  });
  it('internal preview includes unverified and stale, never dropped or rejected, and says so', () => {
    const r = exportableItems(items, { includeUnverified: true });
    expect(r.items.map(i => i.id)).toEqual([1, 2, 3]);
    expect(r.preview).toBe(true);
  });
});

describe('territories', () => {
  it.each([
    [{ territory: 'japan' }, 'JP', 'yes'],
    [{ territory: 'Greater China and certain Asian markets' }, 'CN', 'yes'],
    [{ territory: 'Greater China and certain Asian markets' }, 'JP', 'no'],
    [{ territory: 'global excluding Greater China and Korea' }, 'KR', 'no'],
    [{ territory: 'global excluding Greater China and Korea' }, 'JP', 'yes'],
    [{ territory: 'ex_us' }, 'US', 'no'],
    [{ territory: 'ex_us' }, 'JP', 'yes'],
    [{ territory: 'regional', territories_included: ['Hong Kong', 'Macau'] }, 'CN', 'yes'],
    [{ territory: null }, 'JP', 'unknown'],
    [{ territory: 'Russia' }, 'US', 'no'],
  ])('%o covers %s: %s', (deal, code, want) => expect(dealCoversTerritory(deal, code)).toBe(want));
  it('regional vs global', () => {
    expect(isRegionalDeal({ territory: 'global' })).toBe(false);
    expect(isRegionalDeal({ territory: 'worldwide', territories_included: ['worldwide'] })).toBe(false);
    expect(isRegionalDeal({ territory: 'japan' })).toBe(true);
  });
});

describe('resolveTerritoryRights', () => {
  const deal = { id: 'd', licensee_name: 'Partner KK', licensor_name: 'Owner', territory: 'japan', territories_included: null, announced_date: '2025-02-01', deal_type: 'license', source_url: 'https://x' };
  it('a current verification wins', () => {
    const r = resolveTerritoryRights({ territory: 'JP', verification: { status: 'verified', territories_confirmed_open: ['JP'], territories_confirmed_held: [], evidence: [{ url: 'https://v', supports: ['territory:JP'] }] }, ledger: null, deals: [deal], engine_rights: ['japan'] });
    expect(r).toEqual({ state: 'open', source: 'verified', detail: null, url: 'https://v' });
  });
  it('a stale verification is ignored', () => {
    const r = resolveTerritoryRights({ territory: 'JP', verification: { status: 'stale', territories_confirmed_open: ['JP'], territories_confirmed_held: [] }, ledger: null, deals: [deal], engine_rights: ['japan'] });
    expect(r.state).toBe('held');
    expect(r.source).toBe('deal');
  });
  it('the ledger, when present, beats deals and the engine', () => {
    const r = resolveTerritoryRights({ territory: 'JP', verification: null, ledger: [{ territory: 'JP', state: 'open', holder: null, url: null }], deals: [deal], engine_rights: [] });
    expect(r.source).toBe('ledger');
  });
  it('engine-only answers are never "open" in buyer copy', () => {
    const r = resolveTerritoryRights({ territory: 'JP', verification: null, ledger: null, deals: [], engine_rights: ['us', 'japan', 'eu'] });
    expect(r).toMatchObject({ state: 'open', source: 'engine' });
    expect(rightsLabel(r, true)).not.toMatch(/available|open/i);
  });
});
