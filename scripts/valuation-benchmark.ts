/**
 * Out-of-sample deal-term benchmark (offline, deterministic).
 *
 *   npx tsx scripts/valuation-benchmark.ts [--fixture data/backtest/valuation-benchmark-fixture.json]
 *                                          [--write [data/backtest/valuation-benchmark-report.json]] [--segments]
 *
 * Scores the shipped calculator, the rNPV engine, naive comps baselines and the deal-term model on upfront and
 * total deal value: time split (fit before 2025-01-01, test 2025-2026) and 3 x 5-fold grouped CV. --write also
 * writes the compact headline numbers the calculator and /accuracy read (data/deal-term-accuracy.json). See
 * lib/valuation/benchmark.ts for the method and docs/deal-term-benchmark.md for the write-up.
 */
import { readFileSync, writeFileSync } from 'fs';
import { METHOD_LABELS, accuracySummary, runBenchmark, type Metrics, type ScopeReport } from '../lib/valuation/benchmark';
import type { ValuationFixture } from '../lib/valuation/deal-features';

const DEFAULT_FIXTURE = 'data/backtest/valuation-benchmark-fixture.json';
const DEFAULT_REPORT = 'data/backtest/valuation-benchmark-report.json';
const DEFAULT_SUMMARY = 'data/deal-term-accuracy.json';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : '';
}

const pct = (x: number | null) => (x == null ? '   -  ' : `${(x * 100).toFixed(1).padStart(5)}%`);
const fx = (x: number) => `x${x.toFixed(2)}`;

function row(label: string, m: Metrics) {
  return `  ${label.padEnd(44)} n=${String(m.n).padStart(4)}  miss ${fx(m.typicalMissX).padStart(6)}  ±25% ${pct(m.within25)}  ±50% ${pct(m.within50)}  2x ${pct(m.within2x)}  bias ${fx(m.biasX).padStart(6)}  P10-P90 cov ${pct(m.coverage)}`;
}

function printScope(title: string, s: ScopeReport, segments: boolean) {
  console.log(`\n${title} (n=${s.n})`);
  for (const [m, seg] of Object.entries(s.methods)) console.log(row(METHOD_LABELS[m as keyof typeof METHOD_LABELS], seg!.overall));
  if (!segments) return;
  for (const dim of ['byStage', 'byDealType', 'byTA', 'byModality'] as const) {
    console.log(`\n  ${dim}`);
    const keys = Object.keys(s.methods.model?.[dim] ?? {});
    for (const k of keys) {
      for (const m of ['shippedCalculator', 'stageMedian', 'model', 'modelCalculatorInputs'] as const) {
        const g = s.methods[m]?.[dim]?.[k];
        if (g) console.log('  ' + row(`${k} · ${m}`, g));
      }
    }
  }
}

function main() {
  const fixture: ValuationFixture = JSON.parse(readFileSync(arg('--fixture') || DEFAULT_FIXTURE, 'utf8'));
  const t0 = Date.now();
  const { report } = runBenchmark(fixture);
  const ts = report.timeSplit;
  const segments = arg('--segments') !== undefined;
  console.log(`Fixture ${fixture.snapshotAt}: ${fixture.deals.length} deals; time split ${ts.cut}: ${ts.nTrainDeals} train / ${ts.nTestDeals} test; hyper ${JSON.stringify(ts.model.hyper)}`);
  printScope('TIME SPLIT · upfront · calculator scope', ts.common.upfront, segments);
  printScope('TIME SPLIT · total deal value · calculator scope', ts.common.total, segments);
  printScope('TIME SPLIT · upfront · all test deals', ts.all.upfront, false);
  printScope('TIME SPLIT · total deal value · all test deals', ts.all.total, false);
  printScope(`GROUPED CV ${report.groupedCv.repeats}x${report.groupedCv.folds} · upfront`, report.groupedCv.common.upfront, segments);
  printScope(`GROUPED CV ${report.groupedCv.repeats}x${report.groupedCv.folds} · total deal value`, report.groupedCv.common.total, segments);
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  const w = arg('--write');
  if (w !== undefined) {
    writeFileSync(w || DEFAULT_REPORT, JSON.stringify(report, null, 1) + '\n');
    writeFileSync(DEFAULT_SUMMARY, JSON.stringify(accuracySummary(report), null, 1) + '\n');
    console.log(`Wrote ${w || DEFAULT_REPORT} and ${DEFAULT_SUMMARY}`);
  }
}

main();
