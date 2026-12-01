/**
 * Deal-term calculator scorecard (offline, deterministic): time split + rolling origin on the committed fixture,
 * scored 0-100 per metric between strict anchors (lib/valuation/scorecard.ts, docs/deal-term-benchmark.md).
 *
 *   npx tsx scripts/deal-term-scorecard.ts [--fixture data/backtest/valuation-benchmark-fixture.json]
 *                                          [--write] [--notes "text"] [--skip-rnpv] [--legacy]
 *
 * --write persists the run to data/deal-term-scorecard.json (latest run + history), which /accuracy reads.
 */
import { readFileSync, writeFileSync, existsSync } from 'fs';
import type { ValuationFixture } from '../lib/valuation/deal-features';
import { LEGACY_VARIANT, PRODUCTION_VARIANT, featurize, targetValue } from '../lib/valuation/fit';
import { rnpvPreds } from '../lib/valuation/benchmark-adapters';
import modelJson from '../data/deal-term-model.json';
import {
  SCORECARD_TIME_SPLIT, collectStats, computeDealTermScorecard, fitterFor, inCalculatorScope,
  scoreFitter, type DealTermScorecardFile, type DealTermScorecardRun,
} from '../lib/valuation/scorecard';
import { quantile } from '../lib/valuation/deal-term-model';

const OUT = 'data/deal-term-scorecard.json';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : '';
}

function rnpvUpfront(fixture: ValuationFixture): { mdae: number | null; n: number } {
  const items = featurize(fixture.deals);
  const train = items.filter((i) => i.deal.announced_date < SCORECARD_TIME_SPLIT);
  const test = items.filter((i) => i.deal.announced_date >= SCORECARD_TIME_SPLIT && inCalculatorScope(i.f));
  const preds = rnpvPreds(test, train);
  const errs: number[] = [];
  for (const it of test) {
    const a = targetValue(it.deal, 'upfront');
    const p = preds.get(it.deal.id)?.upfront?.p50;
    if (a == null || !(p != null && p > 0)) continue;
    errs.push(Math.abs(Math.log(p / a)));
  }
  errs.sort((a, b) => a - b);
  return { mdae: errs.length ? Math.round(quantile(errs, 0.5) * 1e4) / 1e4 : null, n: errs.length };
}

function main() {
  const fixture: ValuationFixture = JSON.parse(readFileSync(arg('--fixture') || 'data/backtest/valuation-benchmark-fixture.json', 'utf8'));
  const t0 = Date.now();
  // --legacy scores the dtm-1.0 procedure (no stage trend, unweighted calibration) for before/after comparisons.
  const legacy = arg('--legacy') !== undefined;
  const run = scoreFitter(fixture, fitterFor(legacy ? LEGACY_VARIANT : PRODUCTION_VARIANT));
  const rn = arg('--skip-rnpv') !== undefined ? { mdae: null, n: 0 } : rnpvUpfront(fixture);
  const stats = collectStats(fixture, run, { rnpvUpfrontMdae: rn.mdae, rnpvN: rn.n });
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
      modelVersion: legacy ? 'dtm-1.0 (procedure)' : (modelJson as { version: string }).version,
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
