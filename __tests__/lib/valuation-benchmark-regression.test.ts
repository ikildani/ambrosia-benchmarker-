/**
 * Out-of-sample regression gate for the deal-term model. Re-runs the 2025-01-01 time split on the committed fixture
 * (fit on earlier deals only, offline) and fails when the model's median log error degrades beyond tolerance
 * against the committed report, when it stops beating the naive comps baselines, or when its P10-P90 band stops
 * being calibrated. Also checks the committed coefficients are reproducible from the fixture.
 *
 * Refresh: scripts/valuation-benchmark-snapshot.ts -> scripts/fit-deal-term-model.ts ->
 * scripts/valuation-benchmark.ts --write, committed together.
 */
import { readFileSync } from 'fs';
import path from 'path';

jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => { throw new Error('network access in an offline benchmark'); }),
}));

import type { ValuationFixture } from '@/lib/valuation/deal-features';
import { runTimeSplit, type BenchmarkReport } from '@/lib/valuation/benchmark';
import { featurize, fitDealTermModel, normalizeModel } from '@/lib/valuation/fit';
import type { DealTermModel } from '@/lib/valuation/deal-term-model';

const root = path.join(__dirname, '..', '..');
const read = <T,>(p: string): T => JSON.parse(readFileSync(path.join(root, p), 'utf8'));
const fixture = read<ValuationFixture>('data/backtest/valuation-benchmark-fixture.json');
const report = read<BenchmarkReport>('data/backtest/valuation-benchmark-report.json');
const committed = read<DealTermModel>('data/deal-term-model.json');

/** Allowed rise in out-of-sample median |log error| before the gate fails (~3% wider typical miss). */
export const MDAE_TOLERANCE = 0.03;

jest.setTimeout(120_000);

describe('deal-term model: out-of-sample regression gate', () => {
  const { report: ts } = runTimeSplit(fixture, { skipRnpv: true, skipCalculator: true, hyper: report.timeSplit.model.hyper });

  it('uses the committed fixture and the same deal counts', () => {
    expect(report.fixtureSnapshotAt).toBe(fixture.snapshotAt);
    expect(ts.nTrainDeals).toBe(report.timeSplit.nTrainDeals);
    expect(ts.nTestDeals).toBe(report.timeSplit.nTestDeals);
    expect(ts.all.upfront.n).toBe(report.timeSplit.all.upfront.n);
  });

  for (const target of ['upfront', 'total'] as const) {
    for (const method of ['model', 'modelCalculatorInputs'] as const) {
      it(`${target} · ${method}: median log error within ${MDAE_TOLERANCE} of the committed report`, () => {
        const now = ts.all[target].methods[method]!.overall;
        const was = report.timeSplit.all[target].methods[method]!.overall;
        expect(now.mdaeLog).toBeLessThanOrEqual(was.mdaeLog + MDAE_TOLERANCE);
      });
    }

    it(`${target}: the model (all features) beats every naive comps baseline out of sample`, () => {
      const m = ts.all[target].methods;
      for (const b of ['globalMedian', 'stageMedian', 'stageDealTypeMedian'] as const) {
        expect(m.model!.overall.mdaeLog).toBeLessThan(m[b]!.overall.mdaeLog);
      }
    });

    it(`${target}: P10-P90 band covers 70-90% of held-out deals`, () => {
      for (const method of ['model', 'modelCalculatorInputs'] as const) {
        const cov = ts.all[target].methods[method]!.overall.coverage!;
        expect(cov).toBeGreaterThanOrEqual(0.7);
        expect(cov).toBeLessThanOrEqual(0.9);
      }
    });
  }

  it('the committed coefficients are reproducible from the fixture', () => {
    const items = featurize(fixture.deals);
    const hyper = normalizeModel(committed).hyper;
    const refit = fitDealTermModel(items, { version: committed.version, fixtureSnapshotAt: fixture.snapshotAt, fittedAt: committed.fittedAt, hyper });
    expect(refit.upfront.mu).toBeCloseTo(committed.upfront.mu, 5);
    expect(refit.total.mu).toBeCloseTo(committed.total.mu, 5);
    expect(refit.upfront.factors.stage.effects).toEqual(committed.upfront.factors.stage.effects);
    expect(refit.total.factors.licenseeTier.effects).toEqual(committed.total.factors.licenseeTier.effects);
    expect(refit.upfront.z).toEqual(committed.upfront.z);
  });
});
