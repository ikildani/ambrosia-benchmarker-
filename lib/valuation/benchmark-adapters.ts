/**
 * Adapters that price a `deals_verified` deal with each method the out-of-sample benchmark scores:
 *
 *  - shipped calculator: calculateLegacyDealTerms (the multiplier engine as shipped before the deal-term model),
 *    with the fixture's benchmark_calibrations overlay pinned, exactly as production loads it;
 *  - rNPV engine: scoreExternalDeal from the corpus backtest harness (same input mapping and harness layers);
 *  - the deal-term model: predictDealTerm on coefficients fitted to the training deals only.
 *
 * Mapping a deal to calculator inputs (documented defaults, applied identically to every method):
 *  - phase: the deal's stage (phase 1/2 -> phase 1, phase 2/3 -> phase 2, NDA/BLA filed -> phase 3);
 *  - therapeutic area: the deal's; deals tagged "other" are outside the calculator's scope and skipped;
 *  - modality: the deal's, translated to the calculator key for its area (CAR-T -> carT_heme in oncology/hematology,
 *    carT_autoimmune in immunology; gene therapy -> geneTherapyRare in rare disease, geneTherapyOcular in
 *    ophthalmology; vaccine -> vaccinePreventive in infectious disease, therapeuticVaccine elsewhere). Untyped or
 *    "other" modality -> smallMolecule, the calculator's own default;
 *  - deal type: license -> licensing, collaboration -> collaboration, option -> option, co-development ->
 *    codevelopment, acquisition -> acquisition with scope "asset" for asset purchases, "company" otherwise;
 *  - territory: the deal's (global, Greater China, Japan, US, ex-US, Europe, US + Europe, Korea / APAC); carve-outs
 *    such as "global ex-China" -> global; unspecified -> global (the calculator default); other regional baskets
 *    -> "row";
 *  - indication: the deal's when it matches a calculator indication of that area, else the area's indication whose
 *    multiplier is closest to 1.0 (a neutral indication);
 *  - every other input at its neutral value (biomarker unselected, 2L, standalone, racing, promising data, no
 *    designations), the same neutral profile the earlier terms backtest used.
 */
import { calculateLegacyDealTerms, type CalculationInput } from '@/lib/calculations';
import { setCalibrationRowsForTesting, staticBenchmarks } from '@/lib/benchmarks';
import { externalDealToCase, scoreExternalDeal, type DealBacktestCase } from '@/lib/financial/backtest/deal-backtest';
import type { ExtendedComparableDeal } from '@/data/comparable-deals-extended';
import { mapTerritory } from '@/lib/backtest/terms-backtest-core';
import type { DealFeatures, ValuationDeal } from './deal-features';
import { neutralIndication } from './calculator-benchmark';

const TA_CATEGORIES: Record<string, string[]> = {
  oncology: ['solidTumor', 'hematologic'], neurology: ['neurology'], immunology: ['immunology'], metabolic: ['metabolic'],
  cardiovascular: ['cardiovascular'], infectiousDisease: ['infectiousDisease'], ophthalmology: ['ophthalmology'],
  womensHealth: ['womensHealth'], rareDisease: ['rareDisease'], hematology: ['hematology'], dermatology: ['dermatology'],
  gastroenterology: ['gastroenterology'],
};

const indications = staticBenchmarks.indications as unknown as Record<string, Record<string, { multiplier: number }>>;

function indicationFor(deal: ValuationDeal, ta: string): string {
  const spec = String(deal.indication_specific ?? '');
  for (const cat of TA_CATEGORIES[ta]) if (spec && spec in indications[cat]) return spec;
  return neutralIndication(ta);
}

const MODALITY_KEYS = new Set(Object.keys(staticBenchmarks.modalities));

export function calculatorModality(m: string | null, ta: string): string {
  const raw = String(m ?? '');
  switch (raw) {
    case 'small_molecule': case 'allosteric_inhibitor': return 'smallMolecule';
    case 'antibody': return 'mab';
    case 'cell_therapy': return 'cellTherapy';
    case 'car_t': return ta === 'immunology' ? 'carT_autoimmune' : ta === 'oncology' || ta === 'hematology' ? 'carT_heme' : 'cellTherapy';
    case 'gene_therapy': return ta === 'rareDisease' ? 'geneTherapyRare' : ta === 'ophthalmology' ? 'geneTherapyOcular' : 'geneTherapy';
    case 'vaccine': return ta === 'infectiousDisease' ? 'vaccinePreventive' : 'therapeuticVaccine';
    case 'radiopharm': return 'radiopharmaceutical';
    case 'adc_her2': return 'adc';
    default: return MODALITY_KEYS.has(raw) ? raw : 'smallMolecule';
  }
}

export function calculatorTerritory(deal: ValuationDeal, f: DealFeatures): string {
  switch (f.territory) {
    case 'global': case 'unspecified': return 'global';
    case 'china': return 'china';
    case 'japan': return 'japan';
    case 'us': return 'us_only';
    case 'ex_us': return 'ex_us';
    case 'europe': return 'europe';
    case 'asia_other': return /korea/i.test(`${deal.territory} ${(deal.territories_included ?? []).join(' ')}`) ? 'south_korea' : 'apac_ex_cj';
    default: {
      const t = mapTerritory(deal.territory, deal.territories_included);
      return t ?? 'row';
    }
  }
}

const NEUTRAL = {
  biomarker: 'unselected', lineOfTherapy: '2L', dataQuality: 'promising', competitivePosition: 'racing',
  combinationPotential: 'standalone', treatmentApproach: 'symptomatic',
  regulatoryDesignations: { prime: false, orphan: false, fastTrack: false, breakthrough: false },
} as const;

const DEAL_TYPE: Record<DealFeatures['dealType'], string> = {
  license: 'licensing', collaboration: 'collaboration', option: 'option', codevelopment: 'codevelopment',
  acquisition_asset: 'acquisition', acquisition_company: 'acquisition',
};

/** Calculator input for a deal, or null when its therapeutic area is outside the calculator's scope. */
export function calculatorInputFor(deal: ValuationDeal, f: DealFeatures): CalculationInput | null {
  if (!TA_CATEGORIES[f.ta]) return null;
  return {
    therapeuticArea: f.ta,
    phase: f.stage,
    dealType: DEAL_TYPE[f.dealType],
    ...(f.dealType.startsWith('acquisition') ? { acquisitionScope: f.dealType === 'acquisition_asset' ? 'asset' : 'company' } : {}),
    modality: calculatorModality(deal.modality, f.ta),
    indication: indicationFor(deal, f.ta),
    territory: calculatorTerritory(deal, f),
    ...NEUTRAL,
  } as unknown as CalculationInput;
}

export interface MethodPred { p50: number; p10?: number; p90?: number }
export interface DealPreds { upfront: MethodPred | null; total: MethodPred | null }

/**
 * Price deals with the shipped calculator, with the fixture's calibration overlay pinned (no network). The
 * calculator's low/high range is reported as its interval.
 */
export function shippedCalculatorPreds(
  items: Array<{ deal: ValuationDeal; f: DealFeatures }>,
  calibrations: Array<Record<string, unknown>>,
): Map<string, DealPreds> {
  const out = new Map<string, DealPreds>();
  setCalibrationRowsForTesting(calibrations);
  try {
    for (const it of items) {
      const input = calculatorInputFor(it.deal, it.f);
      if (!input) continue;
      // The previous calculator throws on a few profiles (e.g. an approved small-molecule rosacea deal whose
      // multipliers round its median to 0); such a deal is left unpriced by this method rather than ending the run.
      let r: ReturnType<typeof calculateLegacyDealTerms>;
      try { r = calculateLegacyDealTerms(input); } catch { continue; }
      const u = r.terms.upfront; const t = r.terms.totalDealValue;
      // The calculator rounds to whole $M; floor at $50K so a $0 regional upfront counts as a miss, not a crash.
      const fl = (x: number) => Math.max(x, 0.05);
      out.set(it.deal.id, {
        upfront: { p50: fl(u.median), p10: fl(u.low), p90: fl(u.high) },
        total: { p50: fl(t.median), p10: fl(t.low), p90: fl(t.high) },
      });
    }
  } finally {
    setCalibrationRowsForTesting(null);
  }
  return out;
}

function toExtended(deal: ValuationDeal, f: DealFeatures, input: CalculationInput): ExtendedComparableDeal {
  return {
    id: deal.id,
    year: Math.floor(f.year),
    licensor: deal.licensor_name ?? '',
    licensee: deal.licensee_name ?? '',
    modality: input.modality,
    // The corpus harness maps any phase it does not list (including discovery) to phase 2; discovery deals are
    // passed as preclinical so the rNPV engine is not scored on a phase it was never asked to price.
    phase: f.stage === 'discovery' ? 'preclinical' : f.stage,
    indication_category: input.indication,
    indication_specific: input.indication,
    territory: input.territory,
    therapeuticArea: f.ta,
    upfront: (deal.upfront_usd ?? 0) / 1e6,
    totalDealValue: (deal.total_deal_value_usd ?? 0) / 1e6,
    dealType: (input.dealType ?? 'licensing') as ExtendedComparableDeal['dealType'],
    headline: `${deal.asset_name ?? ''} — ${deal.licensor_name ?? ''} to ${deal.licensee_name ?? ''}`,
    source: 'deals_verified',
    assetName: deal.asset_name ?? undefined,
  };
}

/**
 * Price deals with the rNPV engine as the corpus backtest harness calls it. The harness's comparables corridor
 * clamp gets a pool built from `poolItems` (pass training deals only, so the test year never leaks in).
 */
export function rnpvPreds(
  items: Array<{ deal: ValuationDeal; f: DealFeatures }>,
  poolItems: Array<{ deal: ValuationDeal; f: DealFeatures }>,
): Map<string, DealPreds> {
  const pool: DealBacktestCase[] = [];
  for (const it of poolItems) {
    const input = calculatorInputFor(it.deal, it.f);
    if (!input || !(it.deal.upfront_usd && it.deal.upfront_usd > 0)) continue;
    pool.push(externalDealToCase(toExtended(it.deal, it.f, input)));
  }
  const out = new Map<string, DealPreds>();
  for (const it of items) {
    const input = calculatorInputFor(it.deal, it.f);
    if (!input) continue;
    let res;
    try { res = scoreExternalDeal(toExtended(it.deal, it.f, input), pool); } catch { continue; }
    const fl = (x: number) => (Number.isFinite(x) ? Math.max(x, 0.05) : NaN);
    const u = fl(res.predictedUpfront_M); const t = fl(res.predictedTotalDeal_M);
    out.set(it.deal.id, {
      upfront: Number.isFinite(u) ? { p50: u } : null,
      total: Number.isFinite(t) ? { p50: t } : null,
    });
  }
  return out;
}
