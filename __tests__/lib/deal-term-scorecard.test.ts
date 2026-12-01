/**
 * Deal-term calculator scorecard: metric mapping (anchors, unmeasured = 0, sharpness gated on calibration) and the
 * committed run (data/deal-term-scorecard.json) being reproducible from its own raw stats.
 */
jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => { throw new Error('no network in unit tests'); }),
}));

import { readFileSync } from 'fs';
import path from 'path';
import {
  DEAL_TERM_METRICS, MISS_POOR, MISS_TARGET, biasText, computeDealTermScorecard, coverage, mdae,
  type DealTermScorecardFile, type DealTermStats, type ScoredRow,
} from '@/lib/valuation/scorecard';

const file = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'data', 'deal-term-scorecard.json'), 'utf8')) as DealTermScorecardFile;

describe('deal-term scorecard mapping', () => {
  it('an empty stats object scores 0 everywhere and flags every metric unmeasured', () => {
    const r = computeDealTermScorecard({});
    expect(r.overall).toBe(0);
    expect(r.metrics.every((m) => m.unmeasured && m.score === 0)).toBe(true);
  });

  it('typical-miss anchors: x4 scores 0, x1.5 scores 100, in between is linear', () => {
    const spec = DEAL_TERM_METRICS.find((m) => m.key === 'ts_upfront')!;
    const at = (v: number) => computeDealTermScorecard({ ts_upfront_mdae: v, ts_upfront_n: 300 }, [spec]).metrics[0].score;
    expect(at(MISS_POOR)).toBe(0);
    expect(at(MISS_TARGET)).toBe(100);
    expect(at((MISS_POOR + MISS_TARGET) / 2)).toBeCloseTo(50, 0);
    expect(computeDealTermScorecard({ ts_upfront_mdae: MISS_TARGET, ts_upfront_n: 10 }, [spec]).metrics[0].unmeasured).toBe(true);
  });

  it('sharpness only counts while the band holds 72-88% of deals', () => {
    const spec = DEAL_TERM_METRICS.find((m) => m.key === 'sharpness')!;
    const s: DealTermStats = { cal_width: Math.log(5), cal_n: 500, cal_inside: 0.8 };
    expect(computeDealTermScorecard(s, [spec]).metrics[0].score).toBe(100);
    expect(computeDealTermScorecard({ ...s, cal_inside: 0.6 }, [spec]).metrics[0].unmeasured).toBe(true);
  });

  it('coverage and miss helpers', () => {
    const row = (actual: number, p50: number): ScoredRow => ({ id: 'x', target: 'upfront', context: 'full', f: {} as never, actual, p10: p50 / 4, p50, p90: p50 * 4 });
    const rows = [row(10, 10), row(10, 20), row(10, 100)];
    expect(mdae(rows)).toBeCloseTo(Math.log(2), 3);
    const c = coverage(rows);
    expect(c.inside).toBeCloseTo(2 / 3, 3);
    expect(c.below).toBeCloseTo(1 / 3, 3);
    expect(biasText(Math.log(0.75))).toBe('25% low');
  });
});

describe('committed scorecard run', () => {
  it('re-scores to the same numbers from its raw stats', () => {
    const r = computeDealTermScorecard(file.latest.stats);
    expect(r.overall).toBe(file.latest.overall);
    expect(r.metrics.map((m) => m.score)).toEqual(file.latest.metrics.map((m) => m.score));
  });

  it('the current model scores above the dtm-1.0 baseline it replaced', () => {
    const baseline = file.history.find((h) => h.modelVersion.startsWith('dtm-1.0'));
    expect(baseline).toBeDefined();
    expect(file.latest.overall).toBeGreaterThan(baseline!.overall);
  });
});
