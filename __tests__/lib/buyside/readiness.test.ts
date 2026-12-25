import { computeQuickDealReadiness, cashFactor, financingFactor, regionalFactor, intentFactor, ownerFactor, asiaFactor, timingFactor, type ReadinessInputs, type LicensorDeal } from '@/lib/radar/buyside/readiness';
import { dealCoversTerritory } from '@/lib/radar/buyside/territories';

const now = new Date('2026-12-24T00:00:00Z');
const deal = (over: Partial<LicensorDeal> = {}): LicensorDeal => ({
  id: 'd', licensee_name: 'Partner', licensee_region: 'japan', licensor_region: 'south_korea', territory: 'japan',
  territories_included: null, announced_date: '2025-06-01', source_url: 'https://example.com/pr', asset_name: 'X-1', ...over,
});
const base = (over: Partial<ReadinessInputs> = {}): ReadinessInputs => ({
  phase: 'phase_2', owner_type: 'industry', company_type: 'mid_biotech', company_region: 'south_korea', annual_revenue_usd: null,
  engine_deal_readiness: 60, next_catalyst: null, financials: null, financing: [], licensor_deals: [], intent_signals: [], now, ...over,
});

describe('readiness factors', () => {
  it('cash: short runway and going concern score high, with the filing as source', () => {
    const f = cashFactor({ fiscal_period_end: '2026-09-30', runway_months: 10, going_concern: true, atm_or_shelf_filed: false, total_liquidity: 2e7, source_url: 'https://sec.gov/x', filed_at: '2026-11-10' }, now);
    expect(f.points).toBe(20);
    expect(f.sources[0].url).toBe('https://sec.gov/x');
  });
  it('cash: the "substantial doubt" phrase alone never counts (Hutchmed: US$1.37B in liquid assets, no runway figure)', () => {
    const base = { fiscal_period_end: '2026-06-30', going_concern: true, atm_or_shelf_filed: false, total_liquidity: 1.37e9, source_url: 'https://sec.gov/x', filed_at: '2026-08-10' };
    for (const runway_months of [null, 68]) {
      const f = cashFactor({ ...base, runway_months }, now);
      expect(f.points).toBe(0);
      expect(f.detail).not.toMatch(/going-concern/);
    }
  });
  it('intent: a strategic review counts only when the evidence names the owner', () => {
    const sig = (evidence_text: string) => [{ signal_type: 'strategic_review', signal_value: 100, evidence_text, evidence_url: 'https://x', evidence_date: null }];
    expect(intentFactor(sig('This week in charts: China deals, stock flatlines, matched: restructuring'), 'Hutchmed').points).toBe(0);
    expect(intentFactor(sig('Hutchmed begins a strategic review'), 'Hutchmed').points).toBe(12);
  });
  it('regional: names the territory and does not read "other" as covering or excluding it', () => {
    expect(regionalFactor([deal()], 'JP').detail).toBe('1 regional license on record; 1 covers Japan');
    expect(dealCoversTerritory({ territory: 'other' }, 'JP')).toBe('unknown');
    expect(dealCoversTerritory({ territory: 'other', territories_included: ['china'] }, 'JP')).toBe('no');
  });
  it('cash: no source, no points', () => {
    expect(cashFactor({ fiscal_period_end: '2026-09-30', runway_months: 3, going_concern: true, atm_or_shelf_filed: null, total_liquidity: null, source_url: null, filed_at: null }, now).points).toBe(0);
  });
  it('cash: a stale filing does not count', () => {
    expect(cashFactor({ fiscal_period_end: '2024-12-31', runway_months: 6, going_concern: false, atm_or_shelf_filed: false, total_liquidity: null, source_url: 'https://sec.gov/y', filed_at: '2025-03-01' }, now).points).toBe(0);
  });
  it('financing: a big recent raise lowers urgency', () => {
    expect(financingFactor([{ event_type: 'public_offering', amount_usd: 250e6, announced_at: '2026-10-01', source_url: 'https://x.com' }], now).points).toBe(0);
    expect(financingFactor([{ event_type: 'placing', amount_usd: 12e6, announced_at: '2026-05-01', source_url: 'https://x.com' }], now).points).toBe(5);
  });
  it('regional: counts sourced regional licenses and rewards prior deals into the buyer territory', () => {
    const two = regionalFactor([deal(), deal({ id: 'e', territory: 'Greater China' })], 'JP');
    expect(two.points).toBe(25);
    expect(regionalFactor([deal({ territory: 'global' })], 'JP').points).toBe(0);
    expect(regionalFactor([deal({ source_url: null })], 'JP').points).toBe(0);
  });
  it('intent: only sourced partnering signals count', () => {
    expect(intentFactor([{ signal_type: 'strategic_review', signal_value: 100, evidence_text: 'x', evidence_url: null, evidence_date: null }]).points).toBe(0);
    expect(intentFactor([{ signal_type: 'strategic_review', signal_value: 100, evidence_text: 'x', evidence_url: 'https://x', evidence_date: null }]).points).toBe(12);
    expect(intentFactor([{ signal_type: 'publication_velocity', signal_value: 70, evidence_text: 'x', evidence_url: 'https://x', evidence_date: null }]).points).toBe(0);
  });
  it('owner: small biotech > mid pharma > large pharma', () => {
    const small = ownerFactor('industry', 'mid_biotech', null).points;
    const mid = ownerFactor('industry', 'mid_pharma', null).points;
    const big = ownerFactor('industry', 'large_pharma', null).points;
    expect(small).toBeGreaterThan(mid);
    expect(mid).toBeGreaterThan(big);
  });
  it('asia: China/Korea licensor with ex-region deals', () => {
    expect(asiaFactor('south_korea', [deal()]).points).toBe(10);
    expect(asiaFactor('south_korea', []).points).toBe(3);
    expect(asiaFactor('north_america', [deal()]).points).toBe(0);
  });
  it('timing: catalyst in the next 12 months adds points', () => {
    const without = timingFactor('phase_2', null, now).points;
    const withCat = timingFactor('phase_2', { date: '2027-06-01', label: 'topline data', url: null }, now).points;
    expect(withCat - without).toBe(5);
  });
});

describe('computeQuickDealReadiness', () => {
  it('returns every factor with points <= max and a 0-100 score', () => {
    const r = computeQuickDealReadiness(base({ licensor_deals: [deal()] }));
    expect(r.factors.map(f => f.key)).toEqual(['cash', 'financing', 'regional', 'intent', 'timing', 'owner', 'asia', 'engine']);
    for (const f of r.factors) expect(f.points).toBeLessThanOrEqual(f.max);
    expect(r.score).toBeGreaterThanOrEqual(0);
    expect(r.score).toBeLessThanOrEqual(100);
  });
  it('orders a cash-tight Korean biotech with regional deals above a large pharma', () => {
    const korean = computeQuickDealReadiness(base({
      licensor_deals: [deal(), deal({ id: 'z', territory: 'China' })],
      financials: { fiscal_period_end: '2026-09-30', runway_months: 9, going_concern: false, atm_or_shelf_filed: true, total_liquidity: null, source_url: 'https://dart.fss.or.kr/x', filed_at: '2026-11-14' },
    }));
    const pharma = computeQuickDealReadiness(base({ company_type: 'large_pharma', company_region: 'europe' }));
    expect(korean.score).toBeGreaterThan(pharma.score);
    expect(korean.band).toBe('high');
  });
  it('keeps the engine deal readiness as one factor, not the whole score', () => {
    const r = computeQuickDealReadiness(base({ engine_deal_readiness: 100 }));
    expect(r.factors.find(f => f.key === 'engine')?.points).toBe(10);
  });
});
