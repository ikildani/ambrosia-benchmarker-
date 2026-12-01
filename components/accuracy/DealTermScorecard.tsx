import type { DealTermScorecardFile } from '@/lib/valuation/scorecard';

/**
 * Deal-term calculator scorecard (data/deal-term-scorecard.json, written by scripts/deal-term-scorecard.ts --write).
 * Every number is read from that file; nothing here is computed from anything else.
 */
const DIMENSION_LABELS: Record<string, string> = {
  accuracy: 'Accuracy',
  calibration: 'Range calibration',
  segments: 'Hard segments',
  recency: 'Recency bias',
  rnpv: 'rNPV engine',
  inputs: 'Input coverage',
};

function scoreColor(x: number): string {
  if (x >= 75) return 'text-teal-200';
  if (x >= 40) return 'text-amber-200';
  return 'text-rose-300';
}

export function DealTermScorecard({ file }: { file: DealTermScorecardFile }) {
  const r = file.latest;
  const before = file.history.length > 1 ? file.history[0] : null;
  return (
    <section id="scorecard" className="border-b border-slate-800/60">
      <div className="mx-auto max-w-6xl px-6 py-12">
        <h2 className="text-2xl font-semibold text-slate-100">Calculator scorecard</h2>
        <p className="mt-2 max-w-3xl text-sm text-slate-400">
          One number for how close the calculator is to world-class, measured only on deals its fit never saw: a time
          split (fit through 2024, test 2025–2026) and a rolling origin (each year from 2021 priced from earlier years
          only). Each measure scores 0 at a strict &ldquo;poor&rdquo; anchor and 100 at a &ldquo;world-class&rdquo;
          anchor; anything we cannot measure scores 0.
        </p>

        <div className="mt-6 flex flex-wrap items-end gap-8">
          <div>
            <div className={`font-mono text-5xl ${scoreColor(r.overall)}`}>{r.overall.toFixed(1)}</div>
            <div className="mt-1 text-xs uppercase tracking-wider text-slate-500">out of 100</div>
          </div>
          {before && (
            <div className="text-sm text-slate-400">
              Previous model ({before.modelVersion.split('+')[0]}): <span className="font-mono text-slate-200">{before.overall.toFixed(1)}</span>
            </div>
          )}
          <div className="grid flex-1 grid-cols-2 gap-3 sm:grid-cols-3">
            {r.dimensions.map((d) => (
              <div key={d.dimension} className="rounded-lg border border-slate-800 px-4 py-3">
                <div className="text-xs text-slate-500">{DIMENSION_LABELS[d.dimension] ?? d.dimension} · {Math.round(d.weight * 100)}%</div>
                <div className={`mt-1 font-mono text-lg ${scoreColor(d.score)}`}>{d.score.toFixed(1)}</div>
              </div>
            ))}
          </div>
        </div>

        <details className="mt-8 group">
          <summary className="cursor-pointer text-sm text-teal-300 hover:text-teal-200">Every measure, with its anchors</summary>
          <div className="mt-4 overflow-x-auto rounded-lg border border-slate-800">
            <table className="w-full text-sm">
              <thead className="bg-slate-900/50 text-xs uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-4 py-3 text-left font-normal">Measure</th>
                  <th className="px-4 py-3 text-right font-normal">Value</th>
                  <th className="px-4 py-3 text-right font-normal">Score</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {r.metrics.map((m) => (
                  <tr key={m.key} className="text-slate-300">
                    <td className="px-4 py-2">
                      {m.label}
                      <span className="ml-2 text-[11px] text-slate-600">{DIMENSION_LABELS[m.dimension] ?? m.dimension}</span>
                    </td>
                    <td className="px-4 py-2 text-right font-mono">{m.display}{m.unmeasured && <span className="ml-1 text-[11px] text-slate-500">(unmeasured)</span>}</td>
                    <td className={`px-4 py-2 text-right font-mono ${scoreColor(m.score)}`}>{m.score.toFixed(1)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 max-w-3xl text-xs text-slate-500">
            Typical miss anchors: 4× (no better than one median for every deal) scores 0, 1.5× (within ±50% for the
            typical deal) scores 100. Range anchors: 80% inside and 10% in each tail; the width only counts while the
            range holds 72–88% of deals. Model {r.modelVersion}, snapshot {r.fixtureSnapshotAt.slice(0, 10)}, run{' '}
            {r.runAt.slice(0, 10)}. Reproduce with <code className="text-slate-300">npx tsx scripts/deal-term-scorecard.ts</code>.
          </p>
        </details>
      </div>
    </section>
  );
}
