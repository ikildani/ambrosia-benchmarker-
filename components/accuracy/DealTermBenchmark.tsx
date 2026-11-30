import type { AccuracySummary, Metrics } from '@/lib/valuation/benchmark';

/**
 * Out-of-sample deal-term benchmark (data/deal-term-accuracy.json, written by scripts/valuation-benchmark.ts from the
 * committed snapshot of primary-sourced deals). Every number is read from that file.
 */
const ROWS: Array<{ key: string; label: string; note?: string; strong?: boolean }> = [
  { key: 'modelCalculatorInputs', label: 'Solidus calculator, likely licensee not given', strong: true },
  { key: 'model', label: 'Solidus calculator, likely licensee given', strong: true },
  { key: 'shippedCalculator', label: 'Previous calculator (multiplier engine)', note: 'its calibration had seen part of the test years' },
  { key: 'stageDealTypeMedian', label: 'Naive comps: stage × deal-type median' },
  { key: 'stageMedian', label: 'Naive comps: stage median' },
  { key: 'globalMedian', label: 'Naive comps: one median for all deals' },
  { key: 'rnpv', label: 'rNPV engine (asset-value view, not a deal-term estimate)' },
];

const pct = (x: number | null | undefined) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const times = (x: number) => `${x.toFixed(1)}×`;
function bias(m: Metrics): string {
  if (m.biasX >= 1.05) return `${Math.round((m.biasX - 1) * 100)}% high`;
  if (m.biasX <= 0.95) return `${Math.round((1 - m.biasX) * 100)}% low`;
  return 'level';
}

function Table({ title, rows, n }: { title: string; rows: Record<string, Metrics>; n: number }) {
  return (
    <div>
      <h3 className="mb-3 text-sm font-medium uppercase tracking-wider text-slate-500">{title} <span className="normal-case text-slate-600">· {n} deals</span></h3>
      <div className="overflow-x-auto rounded-lg border border-slate-800">
        <table className="w-full text-sm">
          <thead className="bg-slate-900/50 text-xs uppercase tracking-wider text-slate-500">
            <tr>
              <th className="px-4 py-3 text-left font-normal">Method</th>
              <th className="px-4 py-3 text-right font-normal">Typical miss</th>
              <th className="px-4 py-3 text-right font-normal">Within 2×</th>
              <th className="px-4 py-3 text-right font-normal">Within ±50%</th>
              <th className="px-4 py-3 text-right font-normal">Middle deal</th>
              <th className="px-4 py-3 text-right font-normal">Inside range</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {ROWS.filter((r) => rows[r.key]).map((r) => {
              const m = rows[r.key];
              return (
                <tr key={r.key} className={r.strong ? 'text-slate-100' : 'text-slate-400'}>
                  <td className="px-4 py-3">
                    {r.label}
                    {r.note && <span className="ml-2 text-[11px] text-slate-600">{r.note}</span>}
                  </td>
                  <td className={`px-4 py-3 text-right font-mono ${r.strong ? 'text-teal-200' : ''}`}>{times(m.typicalMissX)}</td>
                  <td className="px-4 py-3 text-right font-mono">{pct(m.within2x)}</td>
                  <td className="px-4 py-3 text-right font-mono">{pct(m.within50)}</td>
                  <td className="px-4 py-3 text-right font-mono">{bias(m)}</td>
                  <td className="px-4 py-3 text-right font-mono">{pct(m.coverage)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function DealTermBenchmark({ summary }: { summary: AccuracySummary }) {
  const ts = summary.timeSplit;
  const cv = summary.groupedCv;
  const nUp = ts.upfront.model?.n ?? 0;
  const nTot = ts.total.model?.n ?? 0;
  return (
    <section id="out-of-sample" className="border-b border-slate-800/60 bg-teal-500/5">
      <div className="mx-auto max-w-6xl px-6 py-12">
        <h2 className="text-2xl font-semibold text-slate-100">Out of sample: deals the model never saw</h2>
        <p className="mt-2 max-w-3xl text-sm text-slate-400">
          We fit the deal-term model only on deals announced before {ts.cut.slice(0, 4)}, then priced every
          primary-sourced deal announced from January {ts.cut.slice(0, 4)} on and compared the result with what was
          actually paid. Naive comparable-deal medians, the previous calculator and the rNPV engine are scored on exactly
          the same deals.
        </p>

        <div className="mt-8 grid gap-8">
          <Table title="Upfront payment" rows={ts.upfront} n={nUp} />
          <Table title="Total deal value (upfront plus all milestones)" rows={ts.total} n={nTot} />
        </div>
        <p className="mt-3 max-w-3xl text-xs text-slate-500">
          Typical miss is the median factor between estimate and actual (double and half count the same). Middle deal
          is the median direction of the miss. Inside range is the share of actuals inside the 10th–90th percentile
          band (target 80%); the previous calculator&rsquo;s band was a fixed ±15–60% around its median.
        </p>

        <div className="mt-8 rounded-lg border border-slate-800 bg-slate-900/30 p-6 text-sm leading-relaxed text-slate-400">
          <h3 className="text-base font-semibold text-slate-100">Second check: grouped cross-validation</h3>
          <p className="mt-2">
            Across all years ({cv.repeats} repeats of {cv.folds}-fold cross-validation, with every deal about the same
            asset or the same counterparties kept in one fold), the model&rsquo;s typical upfront miss is{' '}
            <span className="text-slate-200">{times(cv.upfront.model.typicalMissX)}</span> with the likely licensee and{' '}
            <span className="text-slate-200">{times(cv.upfront.modelCalculatorInputs.typicalMissX)}</span> without it,
            against {times(cv.upfront.stageDealTypeMedian.typicalMissX)} for the best naive median and{' '}
            {times(cv.upfront.shippedCalculator.typicalMissX)} for the previous calculator. Its range held{' '}
            {pct(cv.upfront.model.coverage)} of upfronts and {pct(cv.total.model.coverage)} of total values.
          </p>
          <h3 className="mt-5 text-base font-semibold text-slate-100">What these numbers do not say</h3>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>
              Upfronts for similar-looking deals differ by 10× or more. Even the best method lands within ±25% only about
              one time in eight, so read the range, not the single number.
            </li>
            <li>
              Deals signed in 2025–2026 were larger than the earlier trend implied: every method, the model included,
              priced the test years low on average. The calculator now fits on all deals through the snapshot date.
            </li>
            <li>
              The test gives each deal only what the deal record holds: stage, area, modality, deal type, territory and,
              for the &ldquo;licensee given&rdquo; row, the licensee&rsquo;s tier, the licensor&rsquo;s origin and
              whether it is a platform deal. The adjustments for indication, competition, data quality and designations
              are not covered by this test.
            </li>
            <li>
              The rNPV engine estimates what an asset is worth, not what a licensee pays up front, so it is shown for
              reference only.
            </li>
          </ul>
          <p className="mt-4 text-xs text-slate-500">
            Snapshot {summary.fixtureSnapshotAt.slice(0, 10)}. Reproduce with{' '}
            <code className="text-slate-300">npx tsx scripts/valuation-benchmark.ts</code>; every change to the model is
            blocked if the out-of-sample typical miss worsens beyond a set tolerance.
          </p>
        </div>
      </div>
    </section>
  );
}
