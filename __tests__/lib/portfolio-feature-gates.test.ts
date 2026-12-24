import { PORTFOLIO_FEATURES, canUseFeature } from '@/lib/portfolio/feature-gates';

// Mirrors the published comparison on /portfolio.
const ENTERPRISE_ONLY = ['strategy_call', 'advisory_rates', 'strategic_assessment'];

describe('portfolio license feature gates', () => {
  it('includes every platform capability on every tier', () => {
    for (const { key } of PORTFOLIO_FEATURES.filter(f => !ENTERPRISE_ONLY.includes(f.key))) {
      for (const tier of ['growth', 'scale', 'enterprise'] as const) {
        expect([key, tier, canUseFeature(tier, key)]).toEqual([key, tier, true]);
      }
    }
  });

  it('reserves the service extras for Enterprise', () => {
    for (const key of ENTERPRISE_ONLY) {
      expect(canUseFeature('growth', key)).toBe(false);
      expect(canUseFeature('scale', key)).toBe(false);
      expect(canUseFeature('enterprise', key)).toBe(true);
    }
  });

  it('denies teams without a tier and unknown features', () => {
    expect(canUseFeature(null, 'comp_library')).toBe(false);
    expect(canUseFeature(undefined, 'comp_library')).toBe(false);
    expect(canUseFeature('enterprise', 'nope')).toBe(false);
  });
});
