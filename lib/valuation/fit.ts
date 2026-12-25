/**
 * Fit the deal-term model on a set of deals: hyperparameters tuned only on the training deals (grouped
 * cross-validation plus a forward split inside the training window), then a final fit and out-of-fold residual
 * calibration for the P10-P90 ranges. Deterministic.
 */
import { dealFeatures, groupIds, type DealFeatures, type ValuationDeal } from './deal-features';
import {
  CONTEXT_FACTORS, calibrateResiduals, countCells, fitAdditive, linearPredictor, noDealContext, recencyWeight, roundFit, withoutDealContext,
  type DealTermModel, type FitRow, type Hyper, type PartialFeatures, type TargetFit,
} from './deal-term-model';

export type TargetName = 'upfront' | 'total';

export interface Featurized { deal: ValuationDeal; f: DealFeatures; group: string }

export function featurize(deals: ValuationDeal[]): Featurized[] {
  const groups = groupIds(deals);
  const out: Featurized[] = [];
  deals.forEach((deal, i) => {
    const f = dealFeatures(deal);
    if (f) out.push({ deal, f, group: groups[i] });
  });
  return out;
}

/** Target value in $M, or null when not disclosed. */
export function targetValue(d: ValuationDeal, t: TargetName): number | null {
  const v = t === 'upfront' ? d.upfront_usd : d.total_deal_value_usd;
  return v != null && v > 0 ? v / 1e6 : null;
}

/** FNV-1a 32-bit hash, for deterministic fold assignment by group. */
export function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

export function foldOf(group: string, k: number, seed: number): number {
  return hash32(`${seed}:${group}`) % k;
}

function rowsFor(items: Featurized[], t: TargetName, referenceYear: number, halfLife: number): Array<FitRow & { group: string }> {
  const out: Array<FitRow & { group: string }> = [];
  for (const it of items) {
    const v = targetValue(it.deal, t);
    if (v == null) continue;
    out.push({ f: it.f, y: Math.log(v), w: recencyWeight(it.f.year, referenceYear, halfLife), group: it.group });
  }
  return out;
}

/**
 * One-year-ahead residuals inside a training window: for each of the last `years` whole years Y with enough deals,
 * fit on deals before Y (recency weights relative to Y) and predict year Y. Grouped CV interpolates between years;
 * this is the criterion for anything that extrapolates through time.
 */
export function forwardResiduals(items: Featurized[], t: TargetName, hyper: Hyper, years = 2): number[] {
  const last = Math.floor(Math.max(...items.map((i) => i.f.year)));
  const out: number[] = [];
  for (let y = last - years + 1; y <= last; y++) {
    const train = rowsFor(items.filter((i) => i.f.year < y), t, y, hyper.halfLifeYears);
    const test = rowsFor(items.filter((i) => i.f.year >= y && i.f.year < y + 1), t, y, hyper.halfLifeYears);
    if (train.length < 100 || test.length < 20) continue;
    const fit = fitAdditive(train, hyper);
    for (const r of test) out.push(r.y - linearPredictor(fit, r.f));
  }
  return out;
}

/** Mean |log error| of one-year-ahead forecasts over the last `years` whole training years, upfront and total. */
export function forwardScore(items: Featurized[], hyper: Hyper, years = 3): number {
  let total = 0; let parts = 0;
  for (const t of ['upfront', 'total'] as TargetName[]) {
    const r = forwardResiduals(items, t, hyper, years);
    if (r.length) { total += r.reduce((s, x) => s + Math.abs(x), 0) / r.length; parts++; }
  }
  return parts ? total / parts : Infinity;
}

function oofResiduals(
  rows: Array<FitRow & { group: string }>, hyper: Hyper, k = 5, seed = 1,
  view: (f: DealFeatures) => PartialFeatures = (f) => f,
) {
  const out: Array<{ f: DealFeatures; resid: number }> = [];
  for (let fold = 0; fold < k; fold++) {
    const train = rows.filter((r) => foldOf(r.group, k, seed) !== fold);
    const test = rows.filter((r) => foldOf(r.group, k, seed) === fold);
    if (test.length === 0 || train.length === 0) continue;
    // A view without any deal context is priced by the marginal model when the variant fits one, as in production.
    const marginal = hyper.marginalModel && test.length && noDealContext(view(test[0].f));
    const fit = fitAdditive(train, hyper, 40, marginal ? CONTEXT_FACTORS : []);
    for (const r of test) out.push({ f: r.f, resid: r.y - linearPredictor(fit, view(r.f)) });
  }
  return out;
}

const meanAbs = (xs: number[]) => xs.reduce((s, x) => s + Math.abs(x), 0) / Math.max(1, xs.length);

export const HYPER_GRID: Hyper[] = (() => {
  const out: Hyper[] = [];
  for (const trend of [false, true])
    for (const lambdaMain of [3, 8, 20])
      for (const lambdaInteraction of [10, 30, 80])
        for (const halfLifeYears of [3, 6, Infinity]) out.push({ lambdaMain, lambdaInteraction, halfLifeYears, trend, familyEffects: true });
  return out;
})();

/**
 * Score a hyperparameter setting on training deals only: mean |log error| averaged over grouped 5-fold CV and a
 * forward split (fit before `forwardCut`, validate after), for upfront and total.
 */
function tuneScore(items: Featurized[], hyper: Hyper, referenceYear: number, forwardCut: number): number {
  let total = 0; let parts = 0;
  for (const t of ['upfront', 'total'] as TargetName[]) {
    const rows = rowsFor(items, t, referenceYear, hyper.halfLifeYears);
    total += meanAbs(oofResiduals(rows, hyper).map((r) => r.resid)); parts++;
    const early = rowsFor(items.filter((i) => i.f.year < forwardCut), t, forwardCut, hyper.halfLifeYears);
    const late = rows.filter((r) => r.f.year >= forwardCut);
    if (early.length > 50 && late.length > 20) {
      const fit = fitAdditive(early, hyper);
      total += meanAbs(late.map((r) => r.y - linearPredictor(fit, r.f))); parts++;
    }
  }
  return total / parts;
}

/** Stage-trend shrinkage options, chosen inside the training window after the main tuning (null = off). */
export const STAGE_TREND_GRID: Array<number | null> = [null, 3, 10, 30];

/**
 * Model options fixed per version (not tuned). dtm-1.0 had none. dtm-1.1: stage-trend selection on for every stage but
 * discovery (discovery follows the common trend), intervals calibrated on out-of-fold residuals weighted with a 2-year
 * half-life. dtm-1.2: plus the stage x licensee-tier interaction and the marginal no-context model, both selected
 * inside each training window. The China options (territory interaction, trend deviation) are kept for experiments
 * and are off in production: see docs/deal-term-benchmark.md for why.
 */
export interface Variant {
  tuneStageTrend?: boolean; stageTrendGroups?: Hyper['stageTrendGroups']; calibrationHalfLife?: number | null;
  /** 'tune' = keep the territory x China-licensor interaction only if it wins on the training window's tuning score. */
  chinaTerritory?: boolean | 'tune';
  /** Choose a China-origin trend deviation from STAGE_TREND_GRID on in-window one-year-ahead forecasts. */
  tuneChinaTrend?: boolean;
  /** Stage x licensee-tier interaction: on, or 'tune' (kept only if it wins on the training window's tuning score). */
  stageTier?: boolean | 'tune';
  /**
   * Fit the marginal (no deal context) model; 'tune' decides per target (upfront, total), keeping it only where it
   * lowers the in-window grouped-CV error of predictions made without the deal context.
   */
  marginalModel?: boolean | 'tune' | TargetName[];
}
/** dtm-1.1: stage trend (every stage but discovery), recency-weighted conformal calibration. */
export const DTM_1_1_VARIANT: Variant = { tuneStageTrend: true, stageTrendGroups: 'clinicalAndPreclinical', calibrationHalfLife: 2 };
/**
 * dtm-1.2: dtm-1.1 plus the stage x licensee-tier interaction (kept only if it wins the training window's tuning
 * score; it did in all seven scorecard windows) and the marginal no-context model (kept per target only where
 * in-window grouped CV prefers it; it did for both targets in every window).
 */
export const PRODUCTION_VARIANT: Variant = { ...DTM_1_1_VARIANT, stageTier: 'tune', marginalModel: 'tune' };
export const LEGACY_VARIANT: Variant = {};

export interface FitOptions {
  /** Version label stored in the coefficients. */
  version: string;
  fixtureSnapshotAt: string;
  /** Fixed hyperparameters (skips tuning). */
  hyper?: Hyper;
  /** Timestamp to store (kept stable in committed output). */
  fittedAt?: string;
  /** Model options (default PRODUCTION_VARIANT). */
  variant?: Variant;
}

export function fitDealTermModel(items: Featurized[], opts: FitOptions): DealTermModel & { tuning?: Array<Hyper & { score: number }> } {
  const years = items.map((i) => i.f.year);
  const referenceYear = Math.max(...years);
  const forwardCut = Math.floor(referenceYear) - 2;
  const variant = opts.variant ?? PRODUCTION_VARIANT;
  let hyper = opts.hyper;
  let tuning: Array<Hyper & { score: number }> | undefined;
  if (!hyper) {
    tuning = HYPER_GRID.map((h) => ({ ...h, score: tuneScore(items, h, referenceYear, forwardCut) }));
    const best = [...tuning].sort((a, b) => a.score - b.score)[0];
    hyper = { lambdaMain: best.lambdaMain, lambdaInteraction: best.lambdaInteraction, halfLifeYears: best.halfLifeYears, trend: best.trend, familyEffects: best.familyEffects };
    // Second stage: per-stage trend deviation (only meaningful with a trend), chosen on one-year-ahead forecasts of
    // the last three training years. Grouped CV cannot judge it: CV interpolates between years, the trend extrapolates.
    if (variant.tuneStageTrend && hyper.trend) {
      const h: Hyper = { ...hyper, ...(variant.stageTrendGroups ? { stageTrendGroups: variant.stageTrendGroups } : {}) };
      const scored = STAGE_TREND_GRID.map((l) => ({ l, score: forwardScore(items, { ...h, stageTrendLambda: l }) }));
      hyper = { ...h, stageTrendLambda: [...scored].sort((a, b) => a.score - b.score)[0].l };
    }
    if (variant.chinaTerritory === true) hyper = { ...hyper, chinaTerritory: true };
    else if (variant.chinaTerritory === 'tune') {
      const on = { ...hyper, chinaTerritory: true };
      if (tuneScore(items, on, referenceYear, forwardCut) < tuneScore(items, hyper, referenceYear, forwardCut)) hyper = on;
    }
    if (variant.stageTier === true) hyper = { ...hyper, stageTier: true };
    else if (variant.stageTier === 'tune') {
      const on = { ...hyper, stageTier: true };
      if (tuneScore(items, on, referenceYear, forwardCut) < tuneScore(items, hyper, referenceYear, forwardCut)) hyper = on;
    }
    if (variant.tuneChinaTrend && hyper.trend) {
      const h = hyper;
      const scored = STAGE_TREND_GRID.map((l) => ({ l, score: forwardScore(items, { ...h, chinaTrendLambda: l }) }));
      hyper = { ...h, chinaTrendLambda: [...scored].sort((a, b) => a.score - b.score)[0].l };
    }
    if (variant.marginalModel === true) hyper = { ...hyper, marginalTargets: ['upfront', 'total'] };
    else if (Array.isArray(variant.marginalModel)) hyper = { ...hyper, marginalTargets: variant.marginalModel };
    else if (variant.marginalModel === 'tune') {
      // Judged on what it changes: out-of-fold error of predictions made without the deal context, per target.
      const h0 = hyper;
      const score = (t: TargetName, on: boolean) => meanAbs(oofResiduals(rowsFor(items, t, referenceYear, h0.halfLifeYears), { ...h0, marginalModel: on }, 5, 1, withoutDealContext).map((r) => r.resid));
      hyper = { ...h0, marginalTargets: (['upfront', 'total'] as TargetName[]).filter((t) => score(t, true) < score(t, false)) };
    }
    if (variant.calibrationHalfLife) hyper = { ...hyper, calibrationHalfLife: variant.calibrationHalfLife };
  }
  const fitTarget = (t: TargetName): TargetFit => {
    // The marginal (no deal context) model is chosen per target.
    const h: Hyper = { ...hyper!, marginalModel: (hyper!.marginalTargets ?? []).includes(t) };
    const rows = rowsFor(items, t, referenceYear, h.halfLifeYears);
    const base = roundFit(fitAdditive(rows, h));
    const marginal = h.marginalModel ? { marginal: roundFit(fitAdditive(rows, h, 40, CONTEXT_FACTORS)) } : {};
    const weigh = (r: Array<{ f: DealFeatures }>) => (h.calibrationHalfLife
      ? r.map((x) => recencyWeight(x.f.year, referenceYear, h.calibrationHalfLife!)) : undefined);
    const full = oofResiduals(rows, h);
    const noCtx = oofResiduals(rows, h, 5, 1, withoutDealContext);
    return {
      ...base, ...calibrateResiduals(full, 30, weigh(full)), partial: calibrateResiduals(noCtx, 30, weigh(noCtx)),
      cellCounts: countCells(rows), ...marginal,
    };
  };
  const dates = items.map((i) => i.deal.announced_date).sort();
  return {
    version: opts.version,
    fittedAt: opts.fittedAt ?? new Date().toISOString(),
    fixtureSnapshotAt: opts.fixtureSnapshotAt,
    trainWindow: { from: dates[0], to: dates[dates.length - 1] },
    referenceYear: Math.round(referenceYear * 1000) / 1000,
    hyper: { ...hyper, halfLifeYears: Number.isFinite(hyper.halfLifeYears) ? hyper.halfLifeYears : (null as unknown as number) },
    upfront: fitTarget('upfront'),
    total: fitTarget('total'),
    ...(tuning ? { tuning } : {}),
  };
}

/** JSON stores Infinity as null; restore it. */
export function normalizeModel(m: DealTermModel): DealTermModel {
  return { ...m, hyper: { ...m.hyper, halfLifeYears: m.hyper.halfLifeYears == null ? Infinity : m.hyper.halfLifeYears } };
}
