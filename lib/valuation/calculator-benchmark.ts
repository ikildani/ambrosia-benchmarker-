/**
 * Bridge between the calculator (CalculationInput) and the deal-term benchmark model.
 *
 * The model sets the headline level and range from comparable deals (stage, area, modality, deal type, territory,
 * likely counterparty, licensor origin, platform scope). Inputs the model cannot see (indication, competitive
 * position, data quality, designations, the area-specific questions, custom assumptions) still move the number, as
 * the ratio of the multiplier engine's result for the user's inputs to its result for a neutral profile with the same
 * stage, area, modality, deal type and territory. Those relative adjustments are not covered by the out-of-sample
 * benchmark (the deal records do not carry them).
 *
 * No DB access: coefficients come from data/deal-term-model.json (scripts/fit-deal-term-model.ts).
 */
import type { CalculationInput } from '@/lib/calculations';
import { staticBenchmarks } from '@/lib/benchmarks';
import modelJson from '@/data/deal-term-model.json';
import accuracyJson from '@/data/deal-term-accuracy.json';
import { modalityKey, type DealTypeKey, type Stage, type TerritoryKey } from './deal-features';
import { predictDealTerm, type Confidence, type DealTermModel, type DealTermPrediction, type PartialFeatures } from './deal-term-model';

export const DEAL_TERM_MODEL = modelJson as unknown as DealTermModel;

interface AccuracyRow { n: number; coverage: number | null; typicalMissX: number; within2x: number; biasX: number }
const ACCURACY = accuracyJson as unknown as {
  timeSplit: { cut: string; upfront: Record<string, AccuracyRow>; total: Record<string, AccuracyRow> };
};

/**
 * Share of 2025-2026 deals (never seen by the fit) whose upfront landed inside the model's P10-P90 band, with and
 * without the counterparty answer (data/deal-term-accuracy.json, written by scripts/valuation-benchmark.ts).
 */
export function holdoutUpfrontCoverage(counterpartyKnown: boolean): number | null {
  const row = ACCURACY.timeSplit.upfront[counterpartyKnown ? 'model' : 'modelCalculatorInputs'];
  return row?.coverage ?? null;
}

const STAGE: Record<string, Stage> = {
  discovery: 'discovery', preclinical: 'preclinical', phase1: 'phase1', phase1_2: 'phase1', phase2: 'phase2',
  phase2_3: 'phase2', phase3: 'phase3', nda_filed: 'phase3', approved: 'approved',
};

const TERRITORY: Record<string, TerritoryKey> = {
  global: 'global', us_only: 'us', ex_us: 'ex_us', europe: 'europe', china: 'china', japan: 'japan',
  south_korea: 'asia_other', apac_ex_cj: 'asia_other', australia: 'asia_other',
  us_eu: 'regional_other', us_japan: 'regional_other', row: 'regional_other', canada: 'regional_other',
  latam: 'regional_other', mena: 'regional_other',
};

/** Calculator modality keys that the deal records file under a broader class. */
const MODALITY_CLASS: Record<string, string> = {
  ionChannel: 'smallMolecule', psychedelic: 'smallMolecule', jakInhibitorDerm: 'smallMolecule', sglt2Inhibitor: 'smallMolecule',
  myosinInhibitor: 'smallMolecule', anticoagulantNovel: 'smallMolecule', antiviral: 'smallMolecule', antibioticNovel: 'smallMolecule',
  gnrhAntagonist: 'smallMolecule', hormoneTherapy: 'smallMolecule', neuroactiveSteroid: 'smallMolecule', substrateReduction: 'smallMolecule',
  topicalOphthalmic: 'smallMolecule', dualAntagonist: 'smallMolecule', oralIntegrin: 'smallMolecule',
  antiVegf: 'antibody', il17Inhibitor: 'antibody', il13Inhibitor: 'antibody', il23GI: 'antibody', gutSelectiveIntegrin: 'antibody',
  antiActivin: 'antibody', complementInhibitor: 'antibody',
};

function dealTypeOf(input: CalculationInput): DealTypeKey {
  switch (input.dealType ?? 'licensing') {
    case 'acquisition': return input.acquisitionScope === 'asset' ? 'acquisition_asset' : 'acquisition_company';
    case 'collaboration': return 'collaboration';
    case 'option': return 'option';
    case 'codevelopment': return 'codevelopment';
    default: return 'license';
  }
}

/** Model features for a calculator input. Unanswered counterparty / origin / scope questions stay unknown. */
export function featuresFromInput(input: CalculationInput): PartialFeatures {
  return {
    stage: STAGE[input.phase] ?? 'phase2',
    ta: input.therapeuticArea,
    modality: modalityKey(MODALITY_CLASS[input.modality] ?? input.modality),
    dealType: dealTypeOf(input),
    territory: TERRITORY[input.territory] ?? 'global',
    ...(input.counterpartyTier ? { licenseeTier: input.counterpartyTier } : {}),
    ...(input.licensorInChina !== undefined ? { chinaLicensor: input.licensorInChina } : {}),
    ...(input.multiAsset !== undefined ? { multiAsset: input.multiAsset } : {}),
  };
}

const TA_CATEGORY: Record<string, string> = {
  oncology: 'solidTumor', neurology: 'neurology', immunology: 'immunology', metabolic: 'metabolic',
  cardiovascular: 'cardiovascular', infectiousDisease: 'infectiousDisease', ophthalmology: 'ophthalmology',
  womensHealth: 'womensHealth', rareDisease: 'rareDisease', hematology: 'hematology', dermatology: 'dermatology',
  gastroenterology: 'gastroenterology',
};

/** The area's indication whose multiplier is closest to 1.0 (first such key on ties). */
export function neutralIndication(ta: string): string {
  const cat = (staticBenchmarks.indications as unknown as Record<string, Record<string, { multiplier: number }>>)[TA_CATEGORY[ta] ?? 'solidTumor'];
  let best = ''; let d = Infinity;
  for (const [k, v] of Object.entries(cat)) {
    const dd = Math.abs(v.multiplier - 1);
    if (dd < d) { d = dd; best = k; }
  }
  return best;
}

/**
 * The neutral profile for the asset-specific ratio: same stage, area, modality, deal type, territory and deal
 * structure choices, every asset-specific input at its neutral value, no custom assumptions.
 */
export function neutralInput(input: CalculationInput): CalculationInput {
  return {
    therapeuticArea: input.therapeuticArea,
    phase: input.phase,
    dealType: input.dealType,
    modality: input.modality,
    territory: input.territory,
    indication: neutralIndication(input.therapeuticArea),
    biomarker: 'unselected', lineOfTherapy: '2L', dataQuality: 'promising', competitivePosition: 'racing',
    combinationPotential: 'standalone', treatmentApproach: 'symptomatic',
    regulatoryDesignations: { prime: false, orphan: false, fastTrack: false, breakthrough: false },
    ...(input.acquisitionScope ? { acquisitionScope: input.acquisitionScope } : {}),
    ...(input.reformulationSubType ? { reformulationSubType: input.reformulationSubType } : {}),
  } as CalculationInput;
}

export interface DealTermBenchmark {
  method: 'deal-term-model';
  modelVersion: string;
  /** Comparable-deal quantiles before asset-specific adjustments, $M. */
  upfront: { p10: number; p25: number; p50: number; p75: number; p90: number };
  totalDealValue: { p10: number; p25: number; p50: number; p75: number; p90: number };
  /** Multiplier from the inputs the model does not see (1 = neutral asset). */
  assetAdjustment: { upfront: number; totalDealValue: number };
  /** Primary-sourced deals behind the estimate. */
  comparableDeals: {
    /** Same stage, therapeutic area and deal family (licensing-type vs acquisition), upfront disclosed. */
    sameStageAndArea: number;
    /** Same stage and deal family, upfront disclosed. */
    sameStage: number;
    /** All deals in the fit with a disclosed upfront / total. */
    upfrontTotal: number;
    totalValueTotal: number;
  };
  confidence: Confidence;
  /** Which of the optional deal-context questions were answered. */
  inputsUsed: { counterpartyTier: 'top20' | 'other' | 'unknown'; licensorInChina: 'yes' | 'no' | 'unknown'; multiAsset: 'yes' | 'no' | 'unknown' };
  fitWindow: { from: string; to: string };
}

/** Intermediate phases sit between two model stages: priced at the geometric midpoint of their neighbors. */
const BETWEEN: Record<string, [Stage, Stage]> = { phase1_2: ['phase1', 'phase2'], phase2_3: ['phase2', 'phase3'] };

function midpoint(a: DealTermPrediction, b: DealTermPrediction): DealTermPrediction {
  const mid = (x: DealTermPrediction['upfront'], y: DealTermPrediction['upfront']) => ({
    p10: Math.sqrt(x.p10 * y.p10), p25: Math.sqrt(x.p25 * y.p25), p50: Math.sqrt(x.p50 * y.p50),
    p75: Math.sqrt(x.p75 * y.p75), p90: Math.sqrt(x.p90 * y.p90),
    nCell: Math.min(x.nCell, y.nCell), nStage: Math.min(x.nStage, y.nStage),
    confidence: x.confidence === 'low' || y.confidence === 'low' ? 'low' as const : x.confidence === 'medium' || y.confidence === 'medium' ? 'medium' as const : 'high' as const,
  });
  return { upfront: mid(a.upfront, b.upfront), total: mid(a.total, b.total) };
}

export function benchmarkPrediction(input: CalculationInput, model: DealTermModel = DEAL_TERM_MODEL): DealTermPrediction {
  const f = featuresFromInput(input);
  const between = BETWEEN[input.phase];
  if (between) return midpoint(predictDealTerm(model, { ...f, stage: between[0] }), predictDealTerm(model, { ...f, stage: between[1] }));
  return predictDealTerm(model, f);
}

const q = (p: DealTermPrediction['upfront']) => ({ p10: p.p10, p25: p.p25, p50: p.p50, p75: p.p75, p90: p.p90 });

export function describeBenchmark(
  input: CalculationInput,
  pred: DealTermPrediction,
  adjustment: { upfront: number; totalDealValue: number },
  model: DealTermModel = DEAL_TERM_MODEL,
): DealTermBenchmark {
  const yn = (v: boolean | undefined) => (v === undefined ? 'unknown' : v ? 'yes' : 'no') as 'yes' | 'no' | 'unknown';
  return {
    method: 'deal-term-model',
    modelVersion: model.version,
    upfront: q(pred.upfront),
    totalDealValue: q(pred.total),
    assetAdjustment: adjustment,
    comparableDeals: {
      sameStageAndArea: pred.upfront.nCell,
      sameStage: pred.upfront.nStage,
      upfrontTotal: model.upfront.n,
      totalValueTotal: model.total.n,
    },
    confidence: pred.upfront.confidence,
    inputsUsed: {
      counterpartyTier: input.counterpartyTier ?? 'unknown',
      licensorInChina: yn(input.licensorInChina),
      multiAsset: yn(input.multiAsset),
    },
    fitWindow: model.trainWindow,
  };
}
