/**
 * Deal-term calculator scorecard (offline, deterministic): time split + rolling origin on the committed fixture,
 * scored 0-100 per metric between strict anchors (lib/valuation/scorecard.ts, docs/deal-term-benchmark.md).
 *
 *   npx tsx scripts/deal-term-scorecard.ts [--fixture data/backtest/valuation-benchmark-fixture.json]
 *                                          [--write] [--notes "text"] [--skip-rnpv] [--legacy] [--dtm-1.1]
 *
 * --write persists the run to data/deal-term-scorecard.json (latest run + history), which /accuracy reads.
 */
import { readFileSync, writeFileSync, existsSync } from 'fs';
import type { ValuationFixture } from '../lib/valuation/deal-features';
import { DTM_1_1_VARIANT, LEGACY_VARIANT, PRODUCTION_VARIANT, featurize, targetValue } from '../lib/valuation/fit';
import { rnpvPreds } from '../lib/valuation/benchmark-adapters';
import modelJson from '../data/deal-term-model.json';
import {
  SCORECARD_TIME_SPLIT, collectStats, computeDealTermScorecard, fitterFor, inCalculatorScope,
  scoreFitter, type DealTermScorecardFile, type DealTermScorecardRun, type RnpvStats,
} from '../lib/valuation/scorecard';
import { quantile } from '../lib/valuation/deal-term-model';

const OUT = 'data/deal-term-scorecard.json';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : '';
}

/** rNPV engine on the time split: upfront and total, typical miss and median bias (comparables pool = training deals). */
function rnpvStats(fixture: ValuationFixture): RnpvStats {
  const items = featurize(fixture.deals);
  const train = items.filter((i) => i.deal.announced_date < SCORECARD_TIME_SPLIT);
  const test = items.filter((i) => i.deal.announced_date >= SCORECARD_TIME_SPLIT && inCalculatorScope(i.f));
  const preds = rnpvPreds(test, train);
  const errs: Record<'upfront' | 'total', number[]> = { upfront: [], total: [] };
  for (const it of test) {
    const p = preds.get(it.deal.id);
    for (const t of ['upfront', 'total'] as const) {
      const a = targetValue(it.deal, t);
      const v = p?.[t]?.p50;
      if (a == null || !(v != null && v > 0)) continue;
      errs[t].push(Math.log(v / a));
    }
  }
  const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
  const med = (xs: number[]) => (xs.length ? r4(quantile([...xs].sort((a, b) => a - b), 0.5)) : null);
  return {
    rnpvUpfrontMdae: med(errs.upfront.map(Math.abs)), rnpvN: errs.upfront.length,
    rnpvTotalMdae: med(errs.total.map(Math.abs)), rnpvTotalN: errs.total.length,
    rnpvUpfrontBias: med(errs.upfront), rnpvTotalBias: med(errs.total),
  };
}

function main() {
  const fixture: ValuationFixture = JSON.parse(readFileSync(arg('--fixture') || 'data/backtest/valuation-benchmark-fixture.json', 'utf8'));
  const t0 = Date.now();
  // --legacy scores the dtm-1.0 procedure (no stage trend, unweighted calibration) for before/after comparisons.
  const legacy = arg('--legacy') !== undefined;
  // --dtm-1.1 scores the dtm-1.1 procedure (no marginal no-context model).
  const v11 = arg('--dtm-1.1') !== undefined;
  const run = scoreFitter(fixture, fitterFor(legacy ? LEGACY_VARIANT : v11 ? DTM_1_1_VARIANT : PRODUCTION_VARIANT));
  const rn: RnpvStats = arg('--skip-rnpv') !== undefined ? {} : rnpvStats(fixture);
  const stats = collectStats(fixture, run, rn);
  const card = computeDealTermScorecard(stats);
  console.log(`Deal-term calculator scorecard: ${card.overall}/100  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  for (const d of card.dimensions) console.log(`  ${d.dimension.padEnd(12)} ${String(Math.round(d.weight * 100)).padStart(3)}%  ${d.score}`);
  console.log('');
  for (const m of card.metrics) {
    console.log(`  ${m.label.padEnd(84)} ${m.display.padStart(10)}${m.unmeasured ? ' (unmeasured)' : ''}  ${m.score}`);
  }
  const w = arg('--write');
  if (w !== undefined) {
    const prev: DealTermScorecardFile | null = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : null;
    const latest: DealTermScorecardRun = {
      runAt: new Date().toISOString(),
      modelVersion: legacy ? 'dtm-1.0 (procedure)' : v11 ? 'dtm-1.1 (procedure)' : (modelJson as { version: string }).version,
      fixtureSnapshotAt: fixture.snapshotAt,
      ...card,
      stats,
      ...(arg('--notes') ? { notes: arg('--notes') } : {}),
    };
    const entry = { runAt: latest.runAt, modelVersion: latest.modelVersion, fixtureSnapshotAt: latest.fixtureSnapshotAt, overall: latest.overall, dimensions: latest.dimensions, ...(latest.notes ? { notes: latest.notes } : {}) };
    const file: DealTermScorecardFile = { latest, history: [...(prev?.history ?? []), entry].slice(-50) };
    writeFileSync(w || OUT, JSON.stringify(file, null, 1) + '\n');
    console.log(`\nWrote ${w || OUT}`);
  }
}

main();
