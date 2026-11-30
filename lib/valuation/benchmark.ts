/**
 * Out-of-sample deal-term benchmark: scores upfront and total-deal-value estimates against primary-sourced deals.
 *
 *  - Time split: fit on deals announced before 2025-01-01, test on 2025-2026.
 *  - Repeated grouped cross-validation (3 x 5 folds) as a second check. Folds are assigned by group, where a group
 *    joins rows about the same asset or the same counterparties in the same year (deal-features.ts groupIds), so no
 *    asset is trained on and tested on.
 *
 * Every score is on the log scale: median absolute log error (reported as a x factor), share within +/-25%,
 * +/-50% and 2x, median signed log error (bias, as a x factor) and P10-P90 interval coverage.
 */
import type { DealFeatures, ValuationDeal, ValuationFixture } from './deal-features';
import { predictDealTerm, quantile, type DealTermModel, type PartialFeatures } from './deal-term-model';
import { featurize, fitDealTermModel, foldOf, targetValue, type Featurized, type TargetName } from './fit';
import { rnpvPreds, shippedCalculatorPreds, type DealPreds, type MethodPred } from './benchmark-adapters';

export const TIME_SPLIT = '2025-01-01';

export interface Metrics {
  n: number;
  /** Median |ln(estimate / actual)|. */
  mdaeLog: number;
  /** exp(mdaeLog): the typical miss as a factor. */
  typicalMissX: number;
  within25: number;
  within50: number;
  within2x: number;
  /** Median ln(estimate / actual); > 0 means the method overshoots. */
  biasLog: number;
  /** exp(biasLog). */
  biasX: number;
  /** Share of actuals inside the method's P10-P90 (or low-high) range; null when the method gives no range. */
  coverage: number | null;
  /** Share of actuals below the range's low / above its high. */
  belowLow: number | null;
  aboveHigh: number | null;
}

const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

export function metrics(rows: Array<{ actual: number; pred: MethodPred }>): Metrics {
  const errs = rows.map((r) => Math.log(r.pred.p50 / r.actual));
  const abs = errs.map(Math.abs).sort((a, b) => a - b);
  const signed = [...errs].sort((a, b) => a - b);
  const ratio = rows.map((r) => r.pred.p50 / r.actual);
  const withRange = rows.filter((r) => r.pred.p10 != null && r.pred.p90 != null);
  const n = rows.length;
  const mdae = quantile(abs, 0.5);
  const bias = quantile(signed, 0.5);
  return {
    n,
    mdaeLog: r4(mdae),
    typicalMissX: r4(Math.exp(mdae)),
    within25: r4(ratio.filter((x) => x >= 0.75 && x <= 1.25).length / n),
    within50: r4(ratio.filter((x) => x >= 0.5 && x <= 1.5).length / n),
    within2x: r4(ratio.filter((x) => x >= 0.5 && x <= 2).length / n),
    biasLog: r4(bias),
    biasX: r4(Math.exp(bias)),
    coverage: withRange.length ? r4(withRange.filter((r) => r.actual >= r.pred.p10! && r.actual <= r.pred.p90!).length / withRange.length) : null,
    belowLow: withRange.length ? r4(withRange.filter((r) => r.actual < r.pred.p10!).length / withRange.length) : null,
    aboveHigh: withRange.length ? r4(withRange.filter((r) => r.actual > r.pred.p90!).length / withRange.length) : null,
  };
}

// ---------------------------------------------------------------------------
// Naive comps baselines
// ---------------------------------------------------------------------------

/** Median (and P10/P90) of the training values in the deal's cell, falling back to coarser cells below `minN`. */
export function cellMedianBaseline(train: Featurized[], t: TargetName, keys: Array<(f: DealFeatures) => string>, minN = 5) {
  const tables = keys.map((key) => {
    const m = new Map<string, number[]>();
    for (const it of train) {
      const v = targetValue(it.deal, t);
      if (v == null) continue;
      const k = key(it.f);
      m.set(k, [...(m.get(k) ?? []), Math.log(v)]);
    }
    for (const xs of m.values()) xs.sort((a, b) => a - b);
    return m;
  });
  const all = train.map((it) => targetValue(it.deal, t)).filter((v): v is number => v != null).map(Math.log).sort((a, b) => a - b);
  return (f: DealFeatures): MethodPred => {
    for (let i = 0; i < keys.length; i++) {
      const xs = tables[i].get(keys[i](f));
      if (xs && xs.length >= minN) return { p50: Math.exp(quantile(xs, 0.5)), p10: Math.exp(quantile(xs, 0.1)), p90: Math.exp(quantile(xs, 0.9)) };
    }
    return { p50: Math.exp(quantile(all, 0.5)), p10: Math.exp(quantile(all, 0.1)), p90: Math.exp(quantile(all, 0.9)) };
  };
}

export function baselines(train: Featurized[]) {
  const mk = (t: TargetName) => ({
    global: cellMedianBaseline(train, t, []),
    stage: cellMedianBaseline(train, t, [(f) => f.stage]),
    stageDealType: cellMedianBaseline(train, t, [(f) => `${f.stage}|${f.dealType}`, (f) => f.stage]),
  });
  return { upfront: mk('upfront'), total: mk('total') };
}

/** Calculator-visible features only: licensee tier, licensor origin and multi-asset status unknown. */
export function calculatorFeatures(f: DealFeatures): PartialFeatures {
  return { stage: f.stage, ta: f.ta, modality: f.modality, dealType: f.dealType, territory: f.territory, year: f.year };
}

function modelPred(model: DealTermModel, f: PartialFeatures): DealPreds {
  const p = predictDealTerm(model, f);
  return {
    upfront: { p50: p.upfront.p50, p10: p.upfront.p10, p90: p.upfront.p90 },
    total: { p50: p.total.p50, p10: p.total.p10, p90: p.total.p90 },
  };
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

export const METHODS = ['shippedCalculator', 'rnpv', 'globalMedian', 'stageMedian', 'stageDealTypeMedian', 'model', 'modelCalculatorInputs'] as const;
export type MethodName = typeof METHODS[number];
export const METHOD_LABELS: Record<MethodName, string> = {
  shippedCalculator: 'Shipped calculator (multiplier engine)',
  rnpv: 'rNPV engine (asset-value view)',
  globalMedian: 'Naive: global median',
  stageMedian: 'Naive: stage median',
  stageDealTypeMedian: 'Naive: stage x deal-type median',
  model: 'Deal-term model (all features)',
  modelCalculatorInputs: 'Deal-term model (calculator inputs only)',
};

export interface SegmentedMetrics {
  overall: Metrics;
  byStage: Record<string, Metrics>;
  byTA: Record<string, Metrics>;
  byModality: Record<string, Metrics>;
  byDealType: Record<string, Metrics>;
}

interface Scored { it: Featurized; actual: number; pred: MethodPred }

function segmented(rows: Scored[], minSegment = 1): SegmentedMetrics {
  const by = (pick: (f: DealFeatures) => string) => {
    const m = new Map<string, Scored[]>();
    for (const r of rows) { const k = pick(r.it.f); m.set(k, [...(m.get(k) ?? []), r]); }
    return Object.fromEntries([...m.entries()].filter(([, v]) => v.length >= minSegment).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, metrics(v)]));
  };
  return {
    overall: metrics(rows),
    byStage: by((f) => f.stage),
    byTA: by((f) => f.ta),
    byModality: by((f) => f.modality),
    byDealType: by((f) => f.dealType),
  };
}

export interface ScopeReport {
  /** Deals scored (every method has an estimate for each of them). */
  n: number;
  methods: Partial<Record<MethodName, SegmentedMetrics>>;
}

export interface TimeSplitReport {
  cut: string;
  nTrainDeals: number;
  nTestDeals: number;
  model: { hyper: DealTermModel['hyper']; trainWindow: DealTermModel['trainWindow'] };
  /** Calculator-scope test deals (therapeutic area the calculator offers), every method scored on the same deals. */
  common: Record<TargetName, ScopeReport>;
  /** All test deals (including therapeutic area "other"): baselines and model only. */
  all: Record<TargetName, ScopeReport>;
}

export interface CvReport {
  repeats: number;
  folds: number;
  /** Model and baselines refit on each training fold. Fixed methods are scored once on the same deals. */
  common: Record<TargetName, ScopeReport>;
}

export interface BenchmarkReport {
  version: number;
  fixtureSnapshotAt: string;
  nDeals: number;
  timeSplit: TimeSplitReport;
  groupedCv: CvReport;
}

type PredFn = (it: Featurized) => MethodPred | null;

function scoreScope(items: Featurized[], t: TargetName, methods: Partial<Record<MethodName, PredFn>>): ScopeReport {
  const names = Object.keys(methods) as MethodName[];
  const perMethod: Record<string, Scored[]> = Object.fromEntries(names.map((n) => [n, []]));
  let n = 0;
  for (const it of items) {
    const actual = targetValue(it.deal, t);
    if (actual == null) continue;
    const preds = names.map((m) => methods[m]!(it));
    if (preds.some((p) => p == null || !(p.p50 > 0))) continue;
    n++;
    names.forEach((m, i) => perMethod[m].push({ it, actual, pred: preds[i]! }));
  }
  return { n, methods: Object.fromEntries(names.map((m) => [m, segmented(perMethod[m])])) as ScopeReport['methods'] };
}

export interface RunOptions {
  /** Skip the rNPV engine (slow) — tests use this. */
  skipRnpv?: boolean;
  /** Fixed hyperparameters for the time-split fit (skips tuning) — tests use this. */
  hyper?: DealTermModel['hyper'];
  /** Skip the shipped calculator (tests of the model alone). */
  skipCalculator?: boolean;
  cvRepeats?: number;
  folds?: number;
}

export function runTimeSplit(fixture: ValuationFixture, opts: RunOptions = {}): { report: TimeSplitReport; model: DealTermModel } {
  const items = featurize(fixture.deals);
  const train = items.filter((i) => i.deal.announced_date < TIME_SPLIT);
  const test = items.filter((i) => i.deal.announced_date >= TIME_SPLIT);
  const hyper = opts.hyper ? { ...opts.hyper, halfLifeYears: opts.hyper.halfLifeYears == null ? Infinity : opts.hyper.halfLifeYears } : undefined;
  const model = fitDealTermModel(train, { version: 'time-split', fixtureSnapshotAt: fixture.snapshotAt, fittedAt: fixture.snapshotAt, hyper });
  const base = baselines(train);
  const calc = opts.skipCalculator ? new Map<string, DealPreds>() : shippedCalculatorPreds(test, fixture.calibrations);
  const rnpv = opts.skipRnpv ? null : rnpvPreds(test, train);
  const modelCache = new Map<string, DealPreds>();
  const modelCalcCache = new Map<string, DealPreds>();
  const mp = (it: Featurized) => { let p = modelCache.get(it.deal.id); if (!p) { p = modelPred(model, it.f); modelCache.set(it.deal.id, p); } return p; };
  const mcp = (it: Featurized) => { let p = modelCalcCache.get(it.deal.id); if (!p) { p = modelPred(model, calculatorFeatures(it.f)); modelCalcCache.set(it.deal.id, p); } return p; };

  const forTarget = (t: TargetName, common: boolean) => {
    const methods: Partial<Record<MethodName, PredFn>> = {};
    if (common && !opts.skipCalculator) {
      methods.shippedCalculator = (it) => calc.get(it.deal.id)?.[t] ?? null;
      if (rnpv) methods.rnpv = (it) => rnpv.get(it.deal.id)?.[t] ?? null;
    }
    methods.globalMedian = (it) => base[t].global(it.f);
    methods.stageMedian = (it) => base[t].stage(it.f);
    methods.stageDealTypeMedian = (it) => base[t].stageDealType(it.f);
    methods.model = (it) => mp(it)[t];
    methods.modelCalculatorInputs = (it) => mcp(it)[t];
    return scoreScope(common ? test.filter((i) => i.f.ta !== 'other') : test, t, methods);
  };

  return {
    model,
    report: {
      cut: TIME_SPLIT,
      nTrainDeals: train.length,
      nTestDeals: test.length,
      model: { hyper: model.hyper, trainWindow: model.trainWindow },
      common: { upfront: forTarget('upfront', true), total: forTarget('total', true) },
      all: { upfront: forTarget('upfront', false), total: forTarget('total', false) },
    },
  };
}

/** Pool scored rows over every fold of every repeat (each deal appears once per repeat). */
export function runGroupedCv(fixture: ValuationFixture, hyper: DealTermModel['hyper'], opts: RunOptions = {}): CvReport {
  const items = featurize(fixture.deals);
  const repeats = opts.cvRepeats ?? 3;
  const k = opts.folds ?? 5;
  const calc = shippedCalculatorPreds(items, fixture.calibrations);
  const h = { ...hyper, halfLifeYears: hyper.halfLifeYears == null ? Infinity : hyper.halfLifeYears };
  const pooled: Record<TargetName, Record<string, Map<string, MethodPred>>> = { upfront: {}, total: {} };
  const methods: MethodName[] = ['globalMedian', 'stageMedian', 'stageDealTypeMedian', 'model', 'modelCalculatorInputs'];
  const scopeItems: Featurized[] = [];
  for (let rep = 0; rep < repeats; rep++) {
    for (let fold = 0; fold < k; fold++) {
      const train = items.filter((i) => foldOf(i.group, k, 100 + rep) !== fold);
      const test = items.filter((i) => foldOf(i.group, k, 100 + rep) === fold && i.f.ta !== 'other');
      const model = fitDealTermModel(train, { version: 'cv', fixtureSnapshotAt: fixture.snapshotAt, fittedAt: fixture.snapshotAt, hyper: h });
      const base = baselines(train);
      for (const it of test) {
        const key = `${rep}:${it.deal.id}`;
        if (rep === 0 && fold >= 0) scopeItems.push(it);
        const m = modelPred(model, it.f);
        const mc = modelPred(model, calculatorFeatures(it.f));
        for (const t of ['upfront', 'total'] as TargetName[]) {
          const set = (name: string, p: MethodPred) => { (pooled[t][name] ??= new Map()).set(key, p); };
          set('globalMedian', base[t].global(it.f));
          set('stageMedian', base[t].stage(it.f));
          set('stageDealTypeMedian', base[t].stageDealType(it.f));
          set('model', m[t]!);
          set('modelCalculatorInputs', mc[t]!);
        }
      }
    }
  }
  const forTarget = (t: TargetName): ScopeReport => {
    const rowsByMethod: Record<string, Scored[]> = {};
    let n = 0;
    for (let rep = 0; rep < repeats; rep++) {
      for (const it of scopeItems) {
        const actual = targetValue(it.deal, t);
        const c = calc.get(it.deal.id)?.[t];
        if (actual == null || !c) continue;
        const key = `${rep}:${it.deal.id}`;
        n++;
        (rowsByMethod.shippedCalculator ??= []).push({ it, actual, pred: c });
        for (const m of methods) (rowsByMethod[m] ??= []).push({ it, actual, pred: pooled[t][m].get(key)! });
      }
    }
    return {
      n: Math.round(n / repeats),
      methods: Object.fromEntries(Object.entries(rowsByMethod).map(([m, rows]) => [m, segmented(rows)])) as ScopeReport['methods'],
    };
  };
  return { repeats, folds: k, common: { upfront: forTarget('upfront'), total: forTarget('total') } };
}

export function runBenchmark(fixture: ValuationFixture, opts: RunOptions = {}): { report: BenchmarkReport; timeSplitModel: DealTermModel } {
  const ts = runTimeSplit(fixture, opts);
  const cv = runGroupedCv(fixture, ts.model.hyper, opts);
  return {
    timeSplitModel: ts.model,
    report: { version: 1, fixtureSnapshotAt: fixture.snapshotAt, nDeals: fixture.deals.length, timeSplit: ts.report, groupedCv: cv },
  };
}

/** Compact headline numbers for the calculator and the accuracy page (data/deal-term-accuracy.json). */
export interface AccuracySummary {
  fixtureSnapshotAt: string;
  timeSplit: { cut: string; upfront: Record<string, Metrics>; total: Record<string, Metrics> };
  groupedCv: { repeats: number; folds: number; upfront: Record<string, Metrics>; total: Record<string, Metrics> };
}

export function accuracySummary(report: BenchmarkReport): AccuracySummary {
  const pick = (s: ScopeReport) => Object.fromEntries(Object.entries(s.methods).map(([k, v]) => [k, v!.overall]));
  return {
    fixtureSnapshotAt: report.fixtureSnapshotAt,
    timeSplit: { cut: report.timeSplit.cut, upfront: pick(report.timeSplit.common.upfront), total: pick(report.timeSplit.common.total) },
    groupedCv: { repeats: report.groupedCv.repeats, folds: report.groupedCv.folds, upfront: pick(report.groupedCv.common.upfront), total: pick(report.groupedCv.common.total) },
  };
}

export type { ValuationDeal };
