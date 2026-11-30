/**
 * Fit the deal-term model on a set of deals: hyperparameters tuned only on the training deals (grouped
 * cross-validation plus a forward split inside the training window), then a final fit and out-of-fold residual
 * calibration for the P10-P90 ranges. Deterministic.
 */
import { dealFeatures, groupIds, type DealFeatures, type ValuationDeal } from './deal-features';
import {
  calibrateResiduals, countCells, fitAdditive, linearPredictor, recencyWeight, roundFit, withoutDealContext,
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

function oofResiduals(
  rows: Array<FitRow & { group: string }>, hyper: Hyper, k = 5, seed = 1,
  view: (f: DealFeatures) => PartialFeatures = (f) => f,
) {
  const out: Array<{ f: DealFeatures; resid: number }> = [];
  for (let fold = 0; fold < k; fold++) {
    const train = rows.filter((r) => foldOf(r.group, k, seed) !== fold);
    const test = rows.filter((r) => foldOf(r.group, k, seed) === fold);
    if (test.length === 0 || train.length === 0) continue;
    const fit = fitAdditive(train, hyper);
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

export interface FitOptions {
  /** Version label stored in the coefficients. */
  version: string;
  fixtureSnapshotAt: string;
  /** Fixed hyperparameters (skips tuning). */
  hyper?: Hyper;
  /** Timestamp to store (kept stable in committed output). */
  fittedAt?: string;
}

export function fitDealTermModel(items: Featurized[], opts: FitOptions): DealTermModel & { tuning?: Array<Hyper & { score: number }> } {
  const years = items.map((i) => i.f.year);
  const referenceYear = Math.max(...years);
  const forwardCut = Math.floor(referenceYear) - 2;
  let hyper = opts.hyper;
  let tuning: Array<Hyper & { score: number }> | undefined;
  if (!hyper) {
    tuning = HYPER_GRID.map((h) => ({ ...h, score: tuneScore(items, h, referenceYear, forwardCut) }));
    hyper = [...tuning].sort((a, b) => a.score - b.score)[0];
    hyper = { lambdaMain: hyper.lambdaMain, lambdaInteraction: hyper.lambdaInteraction, halfLifeYears: hyper.halfLifeYears, trend: hyper.trend, familyEffects: hyper.familyEffects };
  }
  const fitTarget = (t: TargetName): TargetFit => {
    const rows = rowsFor(items, t, referenceYear, hyper!.halfLifeYears);
    const base = roundFit(fitAdditive(rows, hyper!));
    const cal = calibrateResiduals(oofResiduals(rows, hyper!));
    const partial = calibrateResiduals(oofResiduals(rows, hyper!, 5, 1, withoutDealContext));
    return { ...base, ...cal, partial, cellCounts: countCells(rows) };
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
