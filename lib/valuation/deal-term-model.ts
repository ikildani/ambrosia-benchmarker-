/**
 * Deal-term benchmark model: partial-pooling (empirical-Bayes / ridge) regression on log upfront and log total deal
 * value, with calibrated P10-P90 ranges.
 *
 *   ln(value, $M) = mu + stage + dealType + stage x dealType + TA + stage x TA + modality + territory
 *                   + licensee tier + China licensor + multi-asset + (trend + stage trend) x year + residual
 *
 * Each effect is shrunk toward zero in proportion to how few (recency-weighted) deals sit behind it: a level with n
 * deals moves n / (n + lambda) of the way to its own mean residual. That is the posterior mean of a Gaussian random
 * effect with variance ratio lambda, fitted by backfitting. Ranges come from out-of-fold residuals of the training
 * data, scaled per stage and deal type, so the P10-P90 band is calibrated on deals the fit did not see.
 *
 * Pure and deterministic. Fitting lives here so the fit script, the benchmark and the tests share one implementation;
 * the calculator only calls predictDealTerm on the committed coefficients (data/deal-term-model.json).
 */
import type { DealFeatures, DealTypeKey, ModalityKey, Stage, TerritoryKey } from './deal-features';

export type FactorName =
  | 'stage' | 'dealType' | 'stage:dealType' | 'ta' | 'stage:ta' | 'modality' | 'territory'
  | 'licenseeTier' | 'chinaLicensor' | 'multiAsset'
  | 'family:stage' | 'family:ta' | 'family:territory' | 'family:licenseeTier'
  | 'territory:chinaLicensor' | 'stage:licenseeTier';

export const MAIN_FACTORS: FactorName[] = ['stage', 'dealType', 'ta', 'modality', 'territory', 'licenseeTier', 'chinaLicensor', 'multiAsset'];
export const INTERACTION_FACTORS: FactorName[] = ['stage:dealType', 'stage:ta'];
/**
 * Acquisitions price whole companies or products, not licenses: these let the stage, area, territory and
 * counterparty effects differ by deal family, partially pooled (main-effect shrinkage) toward the shared effects.
 */
export const FAMILY_FACTORS: FactorName[] = ['family:stage', 'family:ta', 'family:territory', 'family:licenseeTier'];
/**
 * Optional (Hyper.chinaTerritory): China-originated deals priced differently by territory granted. A Chinese
 * licensor granting global or ex-China rights is an out-licensing deal; one granting China rights is a domestic one.
 */
export const CHINA_FACTORS: FactorName[] = ['territory:chinaLicensor'];
/** Optional (Hyper.stageTier): the top-20 premium differs by stage. */
export const STAGE_TIER_FACTORS: FactorName[] = ['stage:licenseeTier'];
export const ALL_FACTORS: FactorName[] = [...MAIN_FACTORS, ...INTERACTION_FACTORS, ...FAMILY_FACTORS, ...CHINA_FACTORS, ...STAGE_TIER_FACTORS];

export interface Hyper {
  /** Shrinkage (pseudo-deal count) for main effects. */
  lambdaMain: number;
  /** Shrinkage for interaction cells. */
  lambdaInteraction: number;
  /** Recency half-life in years (Infinity = no recency weighting). */
  halfLifeYears: number;
  /** Fit a linear time trend in log value (deal inflation). */
  trend: boolean;
  /** Let stage / area / territory / counterparty effects differ by deal family (licensing-type vs acquisition). */
  familyEffects?: boolean;
  /**
   * Per-stage deviation from the common time trend (market cycle by stage: preclinical upfronts inflated faster than
   * late-stage ones), ridge-shrunk with this many pseudo-deals of average leverage. null / 0 = off.
   */
  stageTrendLambda?: number | null;
  /**
   * Which stages get a trend deviation: 'stage' = each its own; 'clinicalAndPreclinical' = every stage but
   * discovery, which follows the common trend (dtm-1.1). Absent = 'stage'.
   */
  stageTrendGroups?: 'stage' | 'clinicalAndPreclinical';
  /**
   * Interval calibration weights: out-of-fold residuals weighted by age with this half-life in years (weighted
   * split-conformal for a drifting market). null / absent = unweighted.
   */
  calibrationHalfLife?: number | null;
  /** Fit the territory x China-licensor interaction (shrunk like the other interactions). */
  chinaTerritory?: boolean;
  /** Fit the stage x licensee-tier interaction. */
  stageTier?: boolean;
  /** Trend deviation for China-originated deals, ridge-shrunk like the stage trend. null / 0 = off. */
  chinaTrendLambda?: number | null;
  /**
   * Fit a second, marginal model without the deal-context factors (counterparty tier, licensor origin, multi-asset
   * scope) and use it when none of those answers is given. Averaging the full model's context effects over the deal
   * mix assumes the context is independent of stage, area and deal type; it is not (top-20 licensees buy a
   * different mix of deals), so the marginal fit is the direct estimate of "what does a deal like this pay".
   */
  marginalModel?: boolean;
  /** Targets that get the marginal model (set by the fit; fitTarget turns it into marginalModel per target). */
  marginalTargets?: Array<'upfront' | 'total'>;
}

/** Factors that carry the optional deal-context answers. */
export const CONTEXT_FACTORS: FactorName[] = ['licenseeTier', 'chinaLicensor', 'multiAsset', 'family:licenseeTier', 'territory:chinaLicensor', 'stage:licenseeTier'];

export interface FactorFit {
  effects: Record<string, number>;
  /** Unweighted training deal count per level. */
  counts: Record<string, number>;
  /** Recency-weighted share of each level (the current deal mix), used to average over an unknown level. */
  mix?: Record<string, number>;
}

export interface Quantiles { p10: number; p25: number; p50: number; p75: number; p90: number }

/**
 * The trend is extrapolated at most this many years past the last training deal (chosen on the 2025-2026 holdout:
 * 1 year beat 0 on upfront and total). Without a year, prediction uses the last training year.
 */
export const TREND_EXTRAPOLATION_YEARS = 1;

/** Linear trend in log value per year: + slope x (year - center), year capped at maxYear + TREND_EXTRAPOLATION_YEARS. */
export interface TrendFit {
  slope: number; center: number; maxYear: number; byStage?: Record<string, number>;
  /** Extra slope for China-originated deals, and their recency-weighted share (used when origin is unknown). */
  china?: number; chinaShare?: number;
}

export interface TargetFit {
  mu: number;
  factors: Record<FactorName, FactorFit>;
  trend: TrendFit | null;
  /** Residual scale (mean |out-of-fold log residual|) overall and as multiplicative adjustments. */
  scale: { global: number; byStage: Record<string, number>; byDealType: Record<string, number> };
  /** Quantiles of standardized out-of-fold residuals (residual / scale). */
  z: Quantiles;
  /**
   * The same calibration for predictions made without the counterparty, licensor-origin and multi-asset answers
   * (averaged over the deal mix), which miss by more: used when the counterparty tier is unknown.
   */
  partial?: Pick<TargetFit, 'scale' | 'z'>;
  /** Marginal fit without the deal-context factors (Hyper.marginalModel), used when no context answer is given. */
  marginal?: Pick<TargetFit, 'mu' | 'factors' | 'trend'>;
  /** Training deal counts per comparable cell "stage|ta|family" and "stage|family". */
  cellCounts: Record<string, number>;
  n: number;
}

export interface DealTermModel {
  version: string;
  fittedAt: string;
  fixtureSnapshotAt: string;
  trainWindow: { from: string; to: string };
  referenceYear: number;
  hyper: Hyper;
  upfront: TargetFit;
  total: TargetFit;
}

export interface FitRow { f: DealFeatures; y: number; w: number }

/** Features the calculator may not know; prediction averages over the training mix when they are missing. */
export type PartialFeatures = Omit<DealFeatures, 'licenseeTier' | 'chinaLicensor' | 'multiAsset' | 'year'> & {
  /** Fractional signing year; defaults to the latest year in the training data. */
  year?: number;
  licenseeTier?: DealFeatures['licenseeTier'];
  chinaLicensor?: boolean;
  multiAsset?: boolean;
};

export function dealFamily(t: DealTypeKey): 'licensing' | 'acquisition' {
  return t === 'acquisition_asset' || t === 'acquisition_company' ? 'acquisition' : 'licensing';
}

export function levelOf(f: PartialFeatures, factor: FactorName): string | undefined {
  switch (factor) {
    case 'stage': return f.stage;
    case 'dealType': return f.dealType;
    case 'stage:dealType': return `${f.stage}|${f.dealType}`;
    case 'ta': return f.ta;
    case 'stage:ta': return `${f.stage}|${f.ta}`;
    case 'modality': return f.modality;
    case 'territory': return f.territory;
    case 'licenseeTier': return f.licenseeTier;
    case 'chinaLicensor': return f.chinaLicensor === undefined ? undefined : String(f.chinaLicensor);
    case 'multiAsset': return f.multiAsset === undefined ? undefined : String(f.multiAsset);
    case 'family:stage': return `${dealFamily(f.dealType)}|${f.stage}`;
    case 'family:ta': return `${dealFamily(f.dealType)}|${f.ta}`;
    case 'family:territory': return `${dealFamily(f.dealType)}|${f.territory}`;
    case 'family:licenseeTier': return f.licenseeTier === undefined ? undefined : `${dealFamily(f.dealType)}|${f.licenseeTier}`;
    case 'territory:chinaLicensor': return f.chinaLicensor === undefined ? undefined : `${f.territory}|${f.chinaLicensor}`;
    case 'stage:licenseeTier': return f.licenseeTier === undefined ? undefined : `${f.stage}|${f.licenseeTier}`;
  }
}

export function recencyWeight(year: number, referenceYear: number, halfLifeYears: number): number {
  if (!Number.isFinite(halfLifeYears)) return 1;
  return Math.pow(0.5, Math.max(0, referenceYear - year) / halfLifeYears);
}

/** Effect of one factor for a deal; a missing level averages the factor's effects over the training mix. */
function effectOf(fit: FactorFit, level: string | undefined, prefix = ''): number {
  if (level !== undefined) return fit.effects[level] ?? 0;
  let s = 0; let n = 0;
  for (const [k, c] of Object.entries(fit.mix ?? fit.counts)) {
    if (!k.startsWith(prefix)) continue;
    s += (fit.effects[k] ?? 0) * c; n += c;
  }
  return n > 0 ? s / n : 0;
}

export function linearPredictor(fit: Pick<TargetFit, 'mu' | 'factors' | 'trend'>, f: PartialFeatures): number {
  let y = fit.mu;
  if (fit.trend) {
    const x = Math.min(f.year ?? fit.trend.maxYear, fit.trend.maxYear + TREND_EXTRAPOLATION_YEARS) - fit.trend.center;
    const china = fit.trend.china ? fit.trend.china * (f.chinaLicensor === undefined ? (fit.trend.chinaShare ?? 0) : f.chinaLicensor ? 1 : 0) : 0;
    y += (fit.trend.slope + (fit.trend.byStage?.[f.stage] ?? 0) + china) * x;
  }
  for (const factor of ALL_FACTORS) {
    const ff = fit.factors[factor];
    const prefix = factor === 'family:licenseeTier' ? `${dealFamily(f.dealType)}|` : factor === 'territory:chinaLicensor' ? `${f.territory}|` : factor === 'stage:licenseeTier' ? `${f.stage}|` : '';
    if (ff) y += effectOf(ff, levelOf(f, factor), prefix);
  }
  return y;
}

/** Backfitting of the shrunken additive model. Deterministic: fixed factor order and iteration count. */
export function fitAdditive(
  rows: FitRow[],
  hyper: Pick<Hyper, 'lambdaMain' | 'lambdaInteraction' | 'trend' | 'familyEffects' | 'stageTrendLambda' | 'stageTrendGroups' | 'chinaTerritory' | 'chinaTrendLambda' | 'stageTier'>,
  iterations = 40,
  /** Leave these factors out entirely (the marginal model drops the deal-context factors). */
  exclude: FactorName[] = [],
): Pick<TargetFit, 'mu' | 'factors' | 'n' | 'trend'> {
  const sw = rows.reduce((s, r) => s + r.w, 0);
  const mu = rows.reduce((s, r) => s + r.w * r.y, 0) / sw;
  const center = rows.reduce((s, r) => s + r.w * r.f.year, 0) / sw;
  const maxYear = Math.max(...rows.map((r) => r.f.year));
  const xs = rows.map((r) => r.f.year - center);
  const sxx = rows.reduce((s, r, i) => s + r.w * xs[i] * xs[i], 0);
  const trendC = new Float64Array(rows.length);
  const stageTC = new Float64Array(rows.length);
  const chinaTC = new Float64Array(rows.length);
  const byStage: Record<string, number> = {};
  let chinaSlope = 0;
  const chinaShare = rows.reduce((s, r) => s + (r.f.chinaLicensor ? r.w : 0), 0) / sw;
  let slope = 0;
  const factors = {} as Record<FactorName, FactorFit>;
  const levels: Record<string, string[]> = {};
  // Optional factors that are off are not stored at all (so a model without them serializes as before).
  const used = ALL_FACTORS.filter((f) => (!CHINA_FACTORS.includes(f) || hyper.chinaTerritory)
    && (!STAGE_TIER_FACTORS.includes(f) || hyper.stageTier) && !exclude.includes(f));
  const active = used.filter((f) => !f.startsWith('family:') || hyper.familyEffects);
  for (const factor of used) {
    const counts: Record<string, number> = {};
    const mix: Record<string, number> = {};
    const lv = rows.map((r) => levelOf(r.f, factor) as string);
    lv.forEach((l, i) => { counts[l] = (counts[l] ?? 0) + 1; mix[l] = (mix[l] ?? 0) + rows[i].w / sw; });
    levels[factor] = lv;
    factors[factor] = { effects: {}, counts, mix };
  }
  const contrib: Record<string, Float64Array> = {};
  for (const factor of used) contrib[factor] = new Float64Array(rows.length);
  // Integer level codes per factor (first-seen order), so the inner loops avoid string-keyed lookups.
  const codes: Record<string, { idx: Int32Array; names: string[] }> = {};
  for (const factor of used) {
    const names: string[] = []; const pos = new Map<string, number>();
    const idx = new Int32Array(rows.length);
    levels[factor].forEach((l, i) => { let j = pos.get(l); if (j === undefined) { j = names.length; pos.set(l, j); names.push(l); } idx[i] = j; });
    codes[factor] = { idx, names };
  }
  const fitted = new Float64Array(rows.length).fill(mu);
  for (let it = 0; it < iterations; it++) {
    for (const factor of used) {
      const lambda = INTERACTION_FACTORS.includes(factor) || CHINA_FACTORS.includes(factor) || STAGE_TIER_FACTORS.includes(factor) ? hyper.lambdaInteraction : hyper.lambdaMain;
      if (!active.includes(factor)) continue;
      const c = contrib[factor];
      const { idx, names } = codes[factor];
      const num = new Float64Array(names.length);
      const den = new Float64Array(names.length);
      for (let i = 0; i < rows.length; i++) {
        const partial = rows[i].y - (fitted[i] - c[i]);
        num[idx[i]] += rows[i].w * partial;
        den[idx[i]] += rows[i].w;
      }
      const eff = new Float64Array(names.length);
      for (let j = 0; j < names.length; j++) eff[j] = num[j] / (den[j] + lambda);
      // Center (weighted) so mu stays the intercept.
      let m = 0;
      for (let i = 0; i < rows.length; i++) m += rows[i].w * eff[idx[i]];
      m /= sw;
      for (let j = 0; j < names.length; j++) eff[j] -= m;
      for (let i = 0; i < rows.length; i++) {
        const v = eff[idx[i]];
        fitted[i] += v - c[i];
        c[i] = v;
      }
      if (it === iterations - 1) factors[factor].effects = Object.fromEntries(names.map((l, j) => [l, eff[j]]));
    }
    if (hyper.trend && sxx > 0) {
      let sxy = 0;
      for (let i = 0; i < rows.length; i++) sxy += rows[i].w * xs[i] * (rows[i].y - (fitted[i] - trendC[i]));
      slope = sxy / sxx;
      for (let i = 0; i < rows.length; i++) {
        const v = slope * xs[i];
        fitted[i] += v - trendC[i];
        trendC[i] = v;
      }
      if (hyper.stageTrendLambda) {
        // Per-stage slope deviation, ridge-shrunk: lambda pseudo-deals of average leverage (sxx / sw each).
        const tau = hyper.stageTrendLambda * (sxx / sw);
        const num: Record<string, number> = {}; const den: Record<string, number> = {};
        const grp = (st: string): string | null => {
          if (hyper.stageTrendGroups === 'clinicalAndPreclinical' && st === 'discovery') return null;
          return st;
        };
        for (let i = 0; i < rows.length; i++) {
          const st = grp(rows[i].f.stage);
          if (st === null) continue;
          num[st] = (num[st] ?? 0) + rows[i].w * xs[i] * (rows[i].y - (fitted[i] - stageTC[i]));
          den[st] = (den[st] ?? 0) + rows[i].w * xs[i] * xs[i];
        }
        const byGroup: Record<string, number> = {};
        for (const g of Object.keys(num)) byGroup[g] = num[g] / (den[g] + tau);
        for (const r of rows) { const g = grp(r.f.stage); byStage[r.f.stage] = g === null ? 0 : byGroup[g]; }
        for (let i = 0; i < rows.length; i++) {
          const v = (byStage[rows[i].f.stage] ?? 0) * xs[i];
          fitted[i] += v - stageTC[i];
          stageTC[i] = v;
        }
      }
      if (hyper.chinaTrendLambda && !exclude.includes('chinaLicensor')) {
        const tau = hyper.chinaTrendLambda * (sxx / sw);
        let num = 0; let den = 0;
        for (let i = 0; i < rows.length; i++) {
          if (!rows[i].f.chinaLicensor) continue;
          num += rows[i].w * xs[i] * (rows[i].y - (fitted[i] - chinaTC[i]));
          den += rows[i].w * xs[i] * xs[i];
        }
        chinaSlope = num / (den + tau);
        for (let i = 0; i < rows.length; i++) {
          const v = rows[i].f.chinaLicensor ? chinaSlope * xs[i] : 0;
          fitted[i] += v - chinaTC[i];
          chinaTC[i] = v;
        }
      }
    }
  }
  // Fold any drift of the effects' weighted mean back into mu.
  let resid = 0;
  for (let i = 0; i < rows.length; i++) resid += rows[i].w * (rows[i].y - fitted[i]);
  return {
    mu: mu + resid / sw, factors, n: rows.length,
    trend: hyper.trend ? {
      slope, center, maxYear, ...(hyper.stageTrendLambda ? { byStage } : {}),
      ...(hyper.chinaTrendLambda && !exclude.includes('chinaLicensor') ? { china: chinaSlope, chinaShare } : {}),
    } : null,
  };
}

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Weighted quantile of values sorted ascending, interpolated between cumulative-weight midpoints. */
export function weightedQuantile(sorted: Array<{ z: number; w: number }>, q: number): number {
  const total = sorted.reduce((s, x) => s + x.w, 0);
  let cum = 0;
  const pos = sorted.map((x) => { const c = (cum + x.w / 2) / total; cum += x.w; return c; });
  if (q <= pos[0]) return sorted[0].z;
  for (let i = 1; i < sorted.length; i++) {
    if (q <= pos[i]) return sorted[i - 1].z + (sorted[i].z - sorted[i - 1].z) * (q - pos[i - 1]) / (pos[i] - pos[i - 1]);
  }
  return sorted[sorted.length - 1].z;
}

/**
 * Residual scale and standardized quantiles from out-of-fold residuals. Per-stage and per-deal-type scale factors
 * are shrunk toward 1 with `k` pseudo-deals.
 */
export function calibrateResiduals(
  oof: Array<{ f: PartialFeatures; resid: number }>,
  k = 30,
  /**
   * Optional per-residual weights for the standardized quantiles (weighted split-conformal: weights decaying with
   * age calibrate the band on the market's recent behavior). The scales stay unweighted.
   */
  weights?: number[],
): Pick<TargetFit, 'scale' | 'z'> {
  const g = oof.reduce((s, r) => s + Math.abs(r.resid), 0) / oof.length;
  const ratio = (pick: (f: PartialFeatures) => string) => {
    const sum: Record<string, number> = {}; const n: Record<string, number> = {};
    for (const r of oof) { const key = pick(r.f); sum[key] = (sum[key] ?? 0) + Math.abs(r.resid); n[key] = (n[key] ?? 0) + 1; }
    const out: Record<string, number> = {};
    // (n x raw ratio + k x 1) / (n + k): the level's own spread ratio, shrunk toward 1.
    for (const key of Object.keys(sum).sort()) out[key] = r6((sum[key] / g + k) / (n[key] + k));
    return out;
  };
  const byStage = ratio((f) => f.stage);
  const byDealType = ratio((f) => f.dealType);
  const scaleFor = (f: PartialFeatures) => g * (byStage[f.stage] ?? 1) * (byDealType[f.dealType] ?? 1);
  if (weights) {
    const zw = oof.map((r, i) => ({ z: r.resid / scaleFor(r.f), w: weights[i] })).sort((a, b) => a.z - b.z);
    const wq = (p: number) => r6(weightedQuantile(zw, p));
    return { scale: { global: r6(g), byStage, byDealType }, z: { p10: wq(0.1), p25: wq(0.25), p50: wq(0.5), p75: wq(0.75), p90: wq(0.9) } };
  }
  const z = oof.map((r) => r.resid / scaleFor(r.f)).sort((a, b) => a - b);
  return {
    scale: { global: r6(g), byStage, byDealType },
    z: { p10: r6(quantile(z, 0.1)), p25: r6(quantile(z, 0.25)), p50: r6(quantile(z, 0.5)), p75: r6(quantile(z, 0.75)), p90: r6(quantile(z, 0.9)) },
  };
}

export function cellKey(stage: Stage, ta: string | null, dealType: DealTypeKey): string {
  return ta === null ? `${stage}|${dealFamily(dealType)}` : `${stage}|${ta}|${dealFamily(dealType)}`;
}

export function countCells(rows: Array<{ f: DealFeatures }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    for (const k of [cellKey(r.f.stage, r.f.ta, r.f.dealType), cellKey(r.f.stage, null, r.f.dealType)]) out[k] = (out[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/** Round a fitted additive model for storage. */
export function roundFit<T extends Pick<TargetFit, 'mu' | 'factors' | 'trend'>>(fit: T): T {
  const factors = {} as Record<FactorName, FactorFit>;
  for (const [name, ff] of Object.entries(fit.factors) as Array<[FactorName, FactorFit]>) {
    factors[name] = {
      effects: Object.fromEntries(Object.entries(ff.effects).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, r6(v)])),
      counts: Object.fromEntries(Object.entries(ff.counts).sort(([a], [b]) => a.localeCompare(b))),
      ...(ff.mix ? { mix: Object.fromEntries(Object.entries(ff.mix).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, r6(v)])) } : {}),
    };
  }
  const trend = fit.trend ? {
    slope: r6(fit.trend.slope), center: r6(fit.trend.center), maxYear: r6(fit.trend.maxYear),
    ...(fit.trend.byStage ? { byStage: Object.fromEntries(Object.entries(fit.trend.byStage).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, r6(v)])) } : {}),
    ...(fit.trend.china !== undefined ? { china: r6(fit.trend.china), chinaShare: r6(fit.trend.chinaShare ?? 0) } : {}),
  } : null;
  return { ...fit, mu: r6(fit.mu), factors, trend };
}

export type Confidence = 'high' | 'medium' | 'low';

export interface TermPrediction {
  /** $M at the 10th / 25th / 50th / 75th / 90th percentile of comparable deals. */
  p10: number; p25: number; p50: number; p75: number; p90: number;
  /** Training deals with the same stage, therapeutic area and deal family (licensing vs acquisition). */
  nCell: number;
  /** Training deals with the same stage and deal family. */
  nStage: number;
  confidence: Confidence;
}

/** Confidence from the comparable-deal count behind the estimate. */
export function confidenceFor(nCell: number, nStage: number): Confidence {
  if (nCell >= 15) return 'high';
  if (nCell >= 5 && nStage >= 30) return 'medium';
  return 'low';
}

/** No deal-context answer at all: the marginal model applies (when fitted). */
export function noDealContext(f: PartialFeatures): boolean {
  return f.licenseeTier === undefined && f.chinaLicensor === undefined && f.multiAsset === undefined;
}

export function predictTarget(fit: TargetFit, f: PartialFeatures): TermPrediction {
  const eta = linearPredictor(fit.marginal && noDealContext(f) ? fit.marginal : fit, f);
  const cal = f.licenseeTier === undefined && fit.partial ? fit.partial : fit;
  const s = cal.scale.global * (cal.scale.byStage[f.stage] ?? 1) * (cal.scale.byDealType[f.dealType] ?? 1);
  const zq = cal.z;
  const at = (z: number) => Math.exp(eta + s * z);
  const nCell = fit.cellCounts[cellKey(f.stage, f.ta, f.dealType)] ?? 0;
  const nStage = fit.cellCounts[cellKey(f.stage, null, f.dealType)] ?? 0;
  return {
    p10: at(zq.p10), p25: at(zq.p25), p50: at(zq.p50), p75: at(zq.p75), p90: at(zq.p90),
    nCell, nStage, confidence: confidenceFor(nCell, nStage),
  };
}

export interface DealTermPrediction {
  upfront: TermPrediction;
  total: TermPrediction;
}

/**
 * Upfront and total benchmark for one deal profile. The upfront quantiles are capped at the matching total
 * quantiles (an upfront cannot exceed the deal's total value).
 */
/** Clinical stages, in order of de-risking: a later one is never priced below an earlier one for the same profile. */
const CLINICAL_LADDER: Stage[] = ['phase1', 'phase2', 'phase3'];

/**
 * predictTarget with a monotone constraint across Phase 1 -> 2 -> 3: each quantile is the running maximum over the
 * earlier clinical stages for the same profile. Applied to upfronts (all deal types) and to acquisition totals; small
 * acquisition cells otherwise let a Phase 3 buyout price below a Phase 2 one. License totals are left alone: in the
 * data, total "biobucks" genuinely fall with stage (more of an early deal sits in milestones).
 */
export function predictTargetMonotone(fit: TargetFit, f: PartialFeatures): TermPrediction {
  const own = predictTarget(fit, f);
  const idx = CLINICAL_LADDER.indexOf(f.stage);
  if (idx <= 0) return own;
  const out = { ...own };
  for (const st of CLINICAL_LADDER.slice(0, idx)) {
    const e = predictTarget(fit, { ...f, stage: st });
    out.p10 = Math.max(out.p10, e.p10); out.p25 = Math.max(out.p25, e.p25); out.p50 = Math.max(out.p50, e.p50);
    out.p75 = Math.max(out.p75, e.p75); out.p90 = Math.max(out.p90, e.p90);
  }
  return out;
}

export function predictDealTerm(model: DealTermModel, f: PartialFeatures): DealTermPrediction {
  const total = dealFamily(f.dealType) === 'acquisition' ? predictTargetMonotone(model.total, f) : predictTarget(model.total, f);
  const up = predictTargetMonotone(model.upfront, f);
  const upfront: TermPrediction = {
    ...up,
    p10: Math.min(up.p10, total.p10), p25: Math.min(up.p25, total.p25), p50: Math.min(up.p50, total.p50),
    p75: Math.min(up.p75, total.p75), p90: Math.min(up.p90, total.p90),
  };
  return { upfront, total };
}

/** Drop the answers the calculator may not have (counterparty tier, licensor origin, multi-asset scope). */
export function withoutDealContext(f: PartialFeatures): PartialFeatures {
  const { licenseeTier: _t, chinaLicensor: _c, multiAsset: _m, ...rest } = f;
  return rest;
}

export type { DealFeatures, DealTypeKey, ModalityKey, Stage, TerritoryKey };
