/**
 * Deal-term calculator scorecard: one measured 0-100 number for "how world-class is the calculator", with the same
 * discipline as the Search & Evaluation scorecard (lib/radar/qa/scorecard.ts).
 *
 *  - Every metric maps one out-of-sample measure onto 0-100 by linear interpolation between a strict "poor" anchor
 *    (0) and a "world-class" anchor (100), clamped. Dimension = mean of its metrics; overall = weighted mean.
 *  - A metric whose sample is too small (or that cannot be measured) scores 0 and is flagged `unmeasured`.
 *  - Every accuracy number comes from deals the fit never saw: a time split (fit on deals announced through
 *    2024-12-31, test on 2025-2026) and a rolling origin (for each year Y from 2021, fit on deals before Y, test on
 *    Y). Hyperparameters are re-tuned inside each training window; nothing from a test year reaches its fit.
 *  - Scope: deals the live calculator can take as inputs (therapeutic area it offers, known stage, deal type it
 *    offers). How much of the deal universe that scope covers is itself a metric (input coverage).
 *
 * Anchors and their justification: docs/deal-term-benchmark.md ("Scorecard").
 */
import type { DealFeatures, ValuationFixture } from './deal-features';
import { dealFeatures, isChinaLicensorLegacy, taKey } from './deal-features';
import { predictDealTerm, quantile, withoutDealContext, type DealTermModel, type DealTermPrediction, type PartialFeatures } from './deal-term-model';
import { PRODUCTION_VARIANT, featurize, fitDealTermModel, targetValue, type Featurized, type TargetName, type Variant } from './fit';
import { scoreBetween } from '@/lib/radar/qa/scorecard';

export const SCORECARD_TIME_SPLIT = '2025-01-01';
export const ROLLING_ORIGIN_YEARS = [2021, 2022, 2023, 2024, 2025, 2026];

/** A fitted calculator: prices one deal profile (missing deal-context features = the question was not answered). */
export type Predictor = (f: PartialFeatures) => DealTermPrediction;
/** Fits a calculator on training deals only. */
export type Fitter = (train: Featurized[], label: string) => Predictor;

/** A fitting procedure: tune on the training window, fit, predict with predictDealTerm. */
export function fitterFor(variant: Variant = PRODUCTION_VARIANT): Fitter {
  return (train, label) => {
    const model: DealTermModel = fitDealTermModel(train, { version: label, fixtureSnapshotAt: label, fittedAt: label, variant });
    return (f) => predictDealTerm(model, f);
  };
}
/** The production procedure (PRODUCTION_VARIANT). */
export const productionFitter: Fitter = fitterFor(PRODUCTION_VARIANT);

export interface ScoredRow {
  id: string;
  target: TargetName;
  /** 'full' = every deal-context answer given; 'calc' = counterparty / origin / scope unanswered. */
  context: 'full' | 'calc';
  f: DealFeatures;
  actual: number;
  p10: number; p50: number; p90: number;
}

const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const logErr = (r: ScoredRow) => Math.log(r.p50 / r.actual);

/** Median |ln(p50 / actual)|. */
export function mdae(rows: ScoredRow[]): number | null {
  if (!rows.length) return null;
  return r4(quantile(rows.map((r) => Math.abs(logErr(r))).sort((a, b) => a - b), 0.5));
}
/** Median ln(p50 / actual): > 0 overshoots. */
export function bias(rows: ScoredRow[]): number | null {
  if (!rows.length) return null;
  return r4(quantile(rows.map(logErr).sort((a, b) => a - b), 0.5));
}
export function coverage(rows: ScoredRow[]) {
  const n = rows.length || 1;
  return {
    inside: r4(rows.filter((r) => r.actual >= r.p10 && r.actual <= r.p90).length / n),
    below: r4(rows.filter((r) => r.actual < r.p10).length / n),
    above: r4(rows.filter((r) => r.actual > r.p90).length / n),
    /** Median ln(P90 / P10): interval width, as a log ratio. */
    width: rows.length ? r4(quantile(rows.map((r) => Math.log(r.p90 / r.p10)).sort((a, b) => a - b), 0.5)) : null,
  };
}

/** Whether the live calculator can take this deal's inputs (offered area, known stage, offered deal type). */
export function inCalculatorScope(f: DealFeatures | null): f is DealFeatures {
  return f !== null && f.ta !== 'other';
}

function scoreWindow(train: Featurized[], test: Featurized[], fitter: Fitter, label: string): ScoredRow[] {
  const predict = fitter(train, label);
  const out: ScoredRow[] = [];
  for (const it of test) {
    if (!inCalculatorScope(it.f)) continue;
    const full = predict(it.f);
    const calc = predict(withoutDealContext(it.f));
    for (const target of ['upfront', 'total'] as TargetName[]) {
      const actual = targetValue(it.deal, target);
      if (actual == null) continue;
      for (const [context, p] of [['full', full], ['calc', calc]] as const) {
        const q = target === 'upfront' ? p.upfront : p.total;
        out.push({ id: it.deal.id, target, context, f: it.f, actual, p10: q.p10, p50: q.p50, p90: q.p90 });
      }
    }
  }
  return out;
}

export interface RunRows {
  timeSplit: ScoredRow[];
  /** Rolling origin, pooled; `origin` = the test year. */
  rolling: Array<ScoredRow & { origin: number }>;
}

/** Score a fitter on the time split and the rolling origin. */
export function scoreFitter(fixture: ValuationFixture, fitter: Fitter, origins: number[] = ROLLING_ORIGIN_YEARS): RunRows {
  const items = featurize(fixture.deals);
  const timeSplit = scoreWindow(
    items.filter((i) => i.deal.announced_date < SCORECARD_TIME_SPLIT),
    items.filter((i) => i.deal.announced_date >= SCORECARD_TIME_SPLIT),
    fitter, 'time-split',
  );
  const rolling: RunRows['rolling'] = [];
  for (const y of origins) {
    const cut = `${y}-01-01`;
    const next = `${y + 1}-01-01`;
    const rows = scoreWindow(
      items.filter((i) => i.deal.announced_date < cut),
      items.filter((i) => i.deal.announced_date >= cut && i.deal.announced_date < next),
      fitter, `rolling-${y}`,
    );
    for (const r of rows) rolling.push({ ...r, origin: y });
  }
  return { timeSplit, rolling };
}

/** Raw measures the scorecard maps to 0-100 (persisted with every run). */
export type DealTermStats = Record<string, number | null>;

const sel = (rows: ScoredRow[], target: TargetName, context: ScoredRow['context'] = 'full', pred: (f: DealFeatures) => boolean = () => true) =>
  rows.filter((r) => r.target === target && r.context === context && pred(r.f));

export const SEGMENTS: Array<{ key: string; label: string; pred: (f: DealFeatures) => boolean; context?: ScoredRow['context'] }> = [
  { key: 'preclinical', label: 'Preclinical', pred: (f) => f.stage === 'preclinical' },
  { key: 'phase1', label: 'Phase 1', pred: (f) => f.stage === 'phase1' },
  { key: 'phase2', label: 'Phase 2', pred: (f) => f.stage === 'phase2' },
  { key: 'phase3', label: 'Phase 3', pred: (f) => f.stage === 'phase3' },
  { key: 'acquisition', label: 'Acquisitions', pred: (f) => f.dealType.startsWith('acquisition') },
  { key: 'acquisition_noacq', label: 'Acquisitions, acquirer not given', pred: (f) => f.dealType.startsWith('acquisition'), context: 'calc' },
  { key: 'china', label: 'China-originated', pred: (f) => f.chinaLicensor },
  { key: 'platform', label: 'Platform / collaboration', pred: (f) => f.multiAsset || f.dealType === 'collaboration' },
];

/** rNPV engine measures on the time split (computed by the caller: the engine is slow and lives in benchmark-adapters). */
export interface RnpvStats {
  rnpvUpfrontMdae?: number | null; rnpvN?: number;
  rnpvTotalMdae?: number | null; rnpvTotalN?: number;
  rnpvUpfrontBias?: number | null; rnpvTotalBias?: number | null;
}

/**
 * Collect every raw measure. The rNPV measures are passed in; null leaves those metrics unmeasured.
 */
export function collectStats(fixture: ValuationFixture, run: RunRows, extra: RnpvStats = {}): DealTermStats {
  const ts = run.timeSplit;
  const ro = run.rolling;
  const s: DealTermStats = {};
  s.ts_upfront_mdae = mdae(sel(ts, 'upfront'));
  s.ts_upfront_n = sel(ts, 'upfront').length;
  s.ts_total_mdae = mdae(sel(ts, 'total'));
  s.ts_total_n = sel(ts, 'total').length;
  s.ts_upfront_calc_mdae = mdae(sel(ts, 'upfront', 'calc'));
  s.ts_total_calc_mdae = mdae(sel(ts, 'total', 'calc'));
  s.ro_upfront_mdae = mdae(sel(ro, 'upfront'));
  s.ro_upfront_n = sel(ro, 'upfront').length;
  s.ro_total_mdae = mdae(sel(ro, 'total'));
  s.ro_total_n = sel(ro, 'total').length;
  // Calibration: every interval a user could see on the time split (upfront and total, with and without the
  // deal-context answers).
  const cov = coverage(ts);
  s.cal_n = ts.length;
  s.cal_inside = cov.inside; s.cal_below = cov.below; s.cal_above = cov.above; s.cal_width = cov.width;
  const rcov = coverage(ro);
  s.ro_cal_inside = rcov.inside; s.ro_cal_below = rcov.below; s.ro_cal_above = rcov.above;
  for (const seg of SEGMENTS) {
    const rows = sel(ts, 'upfront', seg.context ?? 'full', seg.pred);
    s[`seg_${seg.key}_mdae`] = mdae(rows);
    s[`seg_${seg.key}_n`] = rows.length;
  }
  // The China segment on the dtm-1.1 definition (licensor country / region fields only), for comparisons: dtm-1.2
  // also recognizes Chinese licensors by name, which changes the segment's membership.
  const byId = new Map(fixture.deals.map((d) => [d.id, d]));
  const legacyChina = sel(ts, 'upfront', 'full').filter((r) => { const d = byId.get(r.id); return d ? isChinaLicensorLegacy(d) : false; });
  s.seg_china_countryonly_mdae = mdae(legacyChina);
  s.seg_china_countryonly_n = legacyChina.length;
  const latest = Math.max(...ts.map((r) => Math.floor(r.f.year)));
  s.latest_year = latest;
  s.recent_upfront_bias = bias(sel(ts, 'upfront', 'full', (f) => Math.floor(f.year) === latest));
  s.recent_total_bias = bias(sel(ts, 'total', 'full', (f) => Math.floor(f.year) === latest));
  s.recent_n = sel(ts, 'upfront', 'full', (f) => Math.floor(f.year) === latest).length;
  s.ro_bias = bias(ro.filter((r) => r.context === 'full'));
  s.ts_upfront_bias = bias(sel(ts, 'upfront'));
  s.ts_total_bias = bias(sel(ts, 'total'));
  s.rnpv_upfront_mdae = extra.rnpvUpfrontMdae ?? null;
  s.rnpv_n = extra.rnpvN ?? 0;
  s.rnpv_total_mdae = extra.rnpvTotalMdae ?? null;
  s.rnpv_total_n = extra.rnpvTotalN ?? 0;
  s.rnpv_upfront_bias = extra.rnpvUpfrontBias ?? null;
  s.rnpv_total_bias = extra.rnpvTotalBias ?? null;
  // Input coverage: share of every primary-sourced deal in the snapshot the calculator can take as inputs.
  const feats = fixture.deals.map(dealFeatures);
  s.universe_deals = fixture.deals.length;
  s.priceable_deals = feats.filter(inCalculatorScope).length;
  s.unknown_stage_deals = feats.filter((f) => f === null).length;
  s.other_area_deals = feats.filter((f) => f !== null && taKey(f.ta) === 'other').length;
  return s;
}

// ---------------------------------------------------------------------------
// Metric specs
// ---------------------------------------------------------------------------

export type DealTermDimension = 'accuracy' | 'calibration' | 'segments' | 'recency' | 'rnpv' | 'inputs';

export const DEAL_TERM_WEIGHTS: Record<DealTermDimension, number> = {
  accuracy: 0.35,
  calibration: 0.2,
  segments: 0.2,
  recency: 0.1,
  rnpv: 0.05,
  inputs: 0.1,
};

export interface DealTermMetricSpec {
  key: string;
  dimension: DealTermDimension;
  label: string;
  poor: number;
  target: number;
  value: (s: DealTermStats) => number | null;
  sample?: (s: DealTermStats) => number;
  minSample?: number;
  /** Extra measurability condition (e.g. sharpness only counts when the band is calibrated). */
  measurable?: (s: DealTermStats) => boolean;
  /** 'missx' values are log errors, shown as a x factor; 'logx' likewise for widths and biases. */
  format: 'missx' | 'pct' | 'pts' | 'logx';
  /** Optional display text (e.g. a bias with its direction). */
  display?: (s: DealTermStats) => string | null;
}

/** Typical miss anchors (median |log error|): x4.0 = no better than one median for every deal; x1.5 = within +/-50%. */
export const MISS_POOR = Math.log(4);
export const MISS_TARGET = Math.log(1.5);

const v = (k: string) => (s: DealTermStats) => s[k] ?? null;
const n = (k: string) => (s: DealTermStats) => s[k] ?? 0;
const absV = (k: string) => (s: DealTermStats) => (s[k] == null ? null : Math.abs(s[k] as number));
/** A signed log bias as text: "32% low" / "12% high". */
export function biasText(logBias: number | null | undefined): string | null {
  if (logBias == null) return null;
  const x = Math.exp(logBias);
  return x >= 1 ? `${Math.round((x - 1) * 100)}% high` : `${Math.round((1 - x) * 100)}% low`;
}
const biasDisplay = (k: string) => (s: DealTermStats) => biasText(s[k]);
const missMetric = (key: string, label: string, dimension: DealTermDimension, value: string, sample: string, minSample = 30): DealTermMetricSpec => ({
  key, dimension, label, poor: MISS_POOR, target: MISS_TARGET, value: v(value), sample: n(sample), minSample, format: 'missx',
});

export const DEAL_TERM_METRICS: readonly DealTermMetricSpec[] = [
  // ── accuracy ─────────────────────────────────────────────────────────
  missMetric('ts_upfront', 'Upfront typical miss, 2025-26 deals (deal context given)', 'accuracy', 'ts_upfront_mdae', 'ts_upfront_n'),
  missMetric('ts_total', 'Total deal value typical miss, 2025-26 deals (deal context given)', 'accuracy', 'ts_total_mdae', 'ts_total_n'),
  missMetric('ts_upfront_calc', 'Upfront typical miss, 2025-26 deals (counterparty not given)', 'accuracy', 'ts_upfront_calc_mdae', 'ts_upfront_n'),
  missMetric('ts_total_calc', 'Total deal value typical miss, 2025-26 deals (counterparty not given)', 'accuracy', 'ts_total_calc_mdae', 'ts_total_n'),
  missMetric('ro_upfront', 'Upfront typical miss, rolling origin 2021-26', 'accuracy', 'ro_upfront_mdae', 'ro_upfront_n'),
  missMetric('ro_total', 'Total deal value typical miss, rolling origin 2021-26', 'accuracy', 'ro_total_mdae', 'ro_total_n'),
  // ── calibration ──────────────────────────────────────────────────────
  { key: 'cal_80', dimension: 'calibration', label: 'P10-P90 coverage, distance from 80%', poor: 0.15, target: 0.02,
    value: (s) => (s.cal_inside == null ? null : Math.abs((s.cal_inside as number) - 0.8)), sample: n('cal_n'), minSample: 100, format: 'pts' },
  { key: 'cal_low_tail', dimension: 'calibration', label: 'Below P10, distance from 10%', poor: 0.1, target: 0.02,
    value: (s) => (s.cal_below == null ? null : Math.abs((s.cal_below as number) - 0.1)), sample: n('cal_n'), minSample: 100, format: 'pts' },
  { key: 'cal_high_tail', dimension: 'calibration', label: 'Above P90, distance from 10%', poor: 0.1, target: 0.02,
    value: (s) => (s.cal_above == null ? null : Math.abs((s.cal_above as number) - 0.1)), sample: n('cal_n'), minSample: 100, format: 'pts' },
  { key: 'ro_cal_80', dimension: 'calibration', label: 'P10-P90 coverage, rolling origin, distance from 80%', poor: 0.15, target: 0.02,
    value: (s) => (s.ro_cal_inside == null ? null : Math.abs((s.ro_cal_inside as number) - 0.8)), sample: n('ro_upfront_n'), minSample: 100, format: 'pts' },
  // Width only counts when the band is honest: a narrow band that misses is not sharp, it is wrong.
  { key: 'sharpness', dimension: 'calibration', label: 'P10-P90 width (median P90 / P10), only when coverage is 72-88%', poor: Math.log(100), target: Math.log(5),
    value: v('cal_width'), sample: n('cal_n'), minSample: 100,
    measurable: (s) => s.cal_inside != null && Math.abs((s.cal_inside as number) - 0.8) <= 0.08, format: 'logx' },
  // ── segments ─────────────────────────────────────────────────────────
  ...SEGMENTS.map((seg) => missMetric(`seg_${seg.key}`, `Upfront typical miss: ${seg.label}`, 'segments', `seg_${seg.key}_mdae`, `seg_${seg.key}_n`, 15)),
  // ── recency ──────────────────────────────────────────────────────────
  { key: 'recent_upfront_bias', dimension: 'recency', label: 'Upfront bias on the latest year (time split)', poor: Math.log(2), target: Math.log(1.1),
    value: absV('recent_upfront_bias'), display: biasDisplay('recent_upfront_bias'), sample: n('recent_n'), minSample: 30, format: 'logx' },
  { key: 'recent_total_bias', dimension: 'recency', label: 'Total deal value bias on the latest year (time split)', poor: Math.log(2), target: Math.log(1.1),
    value: absV('recent_total_bias'), display: biasDisplay('recent_total_bias'), sample: n('recent_n'), minSample: 30, format: 'logx' },
  { key: 'ro_bias', dimension: 'recency', label: 'Bias, each year priced from earlier years (rolling origin)', poor: Math.log(2), target: Math.log(1.1),
    value: absV('ro_bias'), display: biasDisplay('ro_bias'), sample: n('ro_upfront_n'), minSample: 30, format: 'logx' },
  // ── rNPV engine ──────────────────────────────────────────────────────
  missMetric('rnpv_upfront', 'rNPV engine upfront typical miss, 2025-26 deals', 'rnpv', 'rnpv_upfront_mdae', 'rnpv_n'),
  // dtm-1.2: the engine's implied total deal value is shown to users next to the upfront, so it is scored too.
  missMetric('rnpv_total', 'rNPV engine total deal value typical miss, 2025-26 deals', 'rnpv', 'rnpv_total_mdae', 'rnpv_total_n'),
  // ── inputs ───────────────────────────────────────────────────────────
  { key: 'input_coverage', dimension: 'inputs', label: 'Primary-sourced deals the calculator can price', poor: 0.5, target: 0.95,
    value: (s) => (s.universe_deals ? (s.priceable_deals as number) / (s.universe_deals as number) : null), sample: n('universe_deals'), minSample: 500, format: 'pct' },
];

export interface DealTermMetricResult {
  key: string; dimension: DealTermDimension; label: string; value: number | null; display: string; score: number; unmeasured: boolean;
  poor: number; target: number; format: DealTermMetricSpec['format'];
}
export interface DealTermScorecard {
  overall: number;
  dimensions: Array<{ dimension: DealTermDimension; weight: number; score: number }>;
  metrics: DealTermMetricResult[];
}

export function computeDealTermScorecard(stats: DealTermStats, specs: readonly DealTermMetricSpec[] = DEAL_TERM_METRICS): DealTermScorecard {
  const metrics = specs.map((spec): DealTermMetricResult => {
    const value = spec.value(stats);
    const sampleOk = spec.minSample === undefined || (spec.sample?.(stats) ?? 0) >= spec.minSample;
    const unmeasured = value === null || !Number.isFinite(value) || !sampleOk || (spec.measurable ? !spec.measurable(stats) : false);
    return {
      key: spec.key, dimension: spec.dimension, label: spec.label, value: value === null ? null : r4(value),
      display: spec.display?.(stats) ?? formatMetricValue({ value, format: spec.format }),
      score: unmeasured ? 0 : scoreBetween(value as number, spec.poor, spec.target),
      unmeasured, poor: r4(spec.poor), target: r4(spec.target), format: spec.format,
    };
  });
  const dimensions = (Object.keys(DEAL_TERM_WEIGHTS) as DealTermDimension[]).map((dimension) => {
    const ms = metrics.filter((m) => m.dimension === dimension);
    const score = ms.length ? Math.round((ms.reduce((a, m) => a + m.score, 0) / ms.length) * 10) / 10 : 0;
    return { dimension, weight: DEAL_TERM_WEIGHTS[dimension], score };
  });
  const overall = Math.round(dimensions.reduce((a, d) => a + d.score * d.weight, 0) * 10) / 10;
  return { overall, dimensions, metrics };
}

/** Human-readable value for a metric. */
export function formatMetricValue(m: Pick<DealTermMetricResult, 'value' | 'format'>): string {
  if (m.value === null) return 'n/a';
  switch (m.format) {
    case 'missx': case 'logx': return `×${Math.exp(m.value).toFixed(2)}`;
    case 'pct': return `${Math.round(m.value * 1000) / 10}%`;
    case 'pts': return `${Math.round(m.value * 1000) / 10} pts`;
  }
}

/** One persisted scorecard run (data/deal-term-scorecard.json keeps the latest plus a short history). */
export interface DealTermScorecardRun extends DealTermScorecard {
  runAt: string;
  modelVersion: string;
  fixtureSnapshotAt: string;
  stats: DealTermStats;
  notes?: string;
}

export interface DealTermScorecardFile {
  latest: DealTermScorecardRun;
  history: Array<Pick<DealTermScorecardRun, 'runAt' | 'modelVersion' | 'fixtureSnapshotAt' | 'overall' | 'dimensions' | 'notes'>>;
}
