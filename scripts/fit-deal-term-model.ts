/**
 * Fit the production deal-term model on every deal in the committed fixture and write its coefficients.
 *
 *   npx tsx scripts/fit-deal-term-model.ts [--fixture data/backtest/valuation-benchmark-fixture.json]
 *                                          [--out data/deal-term-model.json]
 *
 * Hyperparameters are tuned on the fixture itself (grouped CV + forward split, lib/valuation/fit.ts); the
 * out-of-sample evidence for the method is the time-split and grouped-CV benchmark (scripts/valuation-benchmark.ts),
 * which refits from scratch on training deals only. Deterministic: same fixture, same coefficients.
 * Refresh order: snapshot -> fit -> benchmark --write -> commit fixture, coefficients and report together.
 */
import { readFileSync, writeFileSync } from 'fs';
import type { ValuationFixture } from '../lib/valuation/deal-features';
import { featurize, fitDealTermModel } from '../lib/valuation/fit';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
}

const fixturePath = arg('--fixture', 'data/backtest/valuation-benchmark-fixture.json');
const out = arg('--out', 'data/deal-term-model.json');
const fixture: ValuationFixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
const items = featurize(fixture.deals);
const { tuning, ...model } = fitDealTermModel(items, {
  version: `dtm-1.1+${fixture.snapshotAt.slice(0, 10)}`,
  fixtureSnapshotAt: fixture.snapshotAt,
  fittedAt: fixture.snapshotAt,
});
writeFileSync(out, JSON.stringify(model, null, 1) + '\n');
const best = [...(tuning ?? [])].sort((a, b) => a.score - b.score).slice(0, 3);
console.log(`Wrote ${out}: ${items.length} deals (upfront n=${model.upfront.n}, total n=${model.total.n}); hyper ${JSON.stringify(model.hyper)}`);
console.log('Best tuning scores (mean |log error|):', best.map((b) => `${b.score.toFixed(4)} ${JSON.stringify({ ...b, score: undefined })}`).join('\n  '));
console.log(`Upfront trend ${model.upfront.trend ? (Math.exp(model.upfront.trend.slope) - 1) * 100 : 0}%/yr; total trend ${model.total.trend ? (Math.exp(model.total.trend.slope) - 1) * 100 : 0}%/yr`);
