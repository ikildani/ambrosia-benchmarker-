/**
 * Deal-term benchmark model: feature mapping, the partial-pooling fit, golden predictions on the committed
 * coefficients (data/deal-term-model.json) and the calculator integration.
 *
 * Golden values change only when the coefficients are refit (scripts/fit-deal-term-model.ts); update them in the
 * same PR as the refit and the benchmark report.
 */
jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => { throw new Error('no network in unit tests'); }),
}));

import model from '@/data/deal-term-model.json';
import {
  dealFeatures, dealTypeKey, groupIds, licenseeTier, modalityKey, stageKey, territoryKey, type ValuationDeal,
} from '@/lib/valuation/deal-features';
import {
  fitAdditive, linearPredictor, predictDealTerm, confidenceFor, type DealTermModel, type PartialFeatures,
} from '@/lib/valuation/deal-term-model';
import { featuresFromInput, neutralInput, benchmarkPrediction } from '@/lib/valuation/calculator-benchmark';
import { calculateDealTerms, type CalculationInput } from '@/lib/calculations';

const M = model as unknown as DealTermModel;

describe('deal features', () => {
  it.each([
    ['global', null, 'global'], ['worldwide', null, 'global'], ['global ex-Greater China', null, 'global'],
    ['ex-China (excluding mainland China, Hong Kong, Macau, and Taiwan)', null, 'global'],
    ['china', null, 'china'], ['Greater China', null, 'china'], ['Japan', null, 'japan'], ['us', null, 'us'],
    ['ex_us', null, 'ex_us'], ['europe', null, 'europe'], ['South Korea', null, 'asia_other'],
    ['regional', ['United States', 'Canada'], 'us'], ['other', ['China mainland', 'Hong Kong'], 'china'],
    ['regional', ['Japan', 'South Korea'], 'asia_other'], ['regional', ['Europe', 'India'], 'regional_other'],
    [null, null, 'unspecified'], ['regional', [], 'unspecified'],
  ] as Array<[string | null, string[] | null, string]>)('territory %s %j -> %s', (t, inc, want) => {
    expect(territoryKey(t, inc)).toBe(want);
  });

  it('maps deal type, stage, modality and licensee tier', () => {
    expect(dealTypeKey('acquisition', 'asset_purchase')).toBe('acquisition_asset');
    expect(dealTypeKey('acquisition', null)).toBe('acquisition_company');
    expect(dealTypeKey('co_development', null)).toBe('codevelopment');
    expect(dealTypeKey('co_promotion', null)).toBeNull();
    expect(stageKey('phase_2')).toBe('phase2');
    expect(stageKey('unknown')).toBeNull();
    expect(modalityKey('car_t')).toBe('cellTherapy');
    expect(modalityKey('antibody')).toBe('antibody');
    expect(modalityKey(null)).toBe('other');
    expect(licenseeTier('Eli Lilly and Company')).toBe('top20');
    expect(licenseeTier('Genentech, a member of the Roche Group')).toBe('top20');
    expect(licenseeTier('Merck KGaA, Darmstadt')).toBe('top20');
    expect(licenseeTier('Jazz Pharmaceuticals')).toBe('other');
    expect(licenseeTier(null)).toBe('other');
  });

  const deal = (o: Partial<ValuationDeal>): ValuationDeal => ({
    id: 'x', licensor_name: 'A Bio', licensee_name: 'Pfizer', asset_name: 'AB-101', target: null, modality: 'antibody',
    therapeutic_area: 'oncology', indication_category: null, indication_specific: null, phase_at_signing: 'phase_2',
    deal_type: 'license', deal_subtype: null, territory: 'global', territories_included: null, upfront_usd: 1e8,
    total_deal_value_usd: 1e9, milestones_total_usd: null, announced_date: '2024-07-01', licensor_country: 'China',
    licensor_region: null, licensee_country: null, licensee_region: null, indications_licensed: null, dedupe_group_id: null,
    ...o,
  });

  it('builds features, including China licensor and platform deals', () => {
    const f = dealFeatures(deal({}))!;
    expect(f).toMatchObject({ stage: 'phase2', ta: 'oncology', modality: 'antibody', dealType: 'license', territory: 'global', licenseeTier: 'top20', chinaLicensor: true, multiAsset: false });
    expect(f.year).toBeCloseTo(2024.5, 1);
    expect(dealFeatures(deal({ asset_name: 'Bispecific antibody platform' }))!.multiAsset).toBe(true);
    expect(dealFeatures(deal({ therapeutic_area: 'pulmonology' }))!.ta).toBe('other');
    expect(dealFeatures(deal({ phase_at_signing: 'unknown' }))).toBeNull();
  });

  it('groups rows about the same asset or the same counterparties in one year', () => {
    const g = groupIds([
      deal({ id: '1', asset_name: 'AB-101 (tablet)' }),
      deal({ id: '2', asset_name: 'AB-101', licensee_name: 'Novartis', announced_date: '2025-02-01' }),
      deal({ id: '3', asset_name: 'ZZ-9', licensee_name: 'Novartis', announced_date: '2025-06-01' }),
      deal({ id: '4', asset_name: 'QQ-1', licensor_name: 'Other Co', licensee_name: 'Bayer' }),
    ]);
    expect(g[0]).toBe(g[1]); // same licensor + asset
    expect(g[2]).toBe(g[1]); // same counterparties, same year
    expect(g[3]).not.toBe(g[0]);
  });
});

describe('fitAdditive', () => {
  it('recovers known effects and shrinks a thin level toward zero', () => {
    const rows: Array<{ f: Record<string, unknown> & { stage: string; licenseeTier: string }; y: number; w: number }> = [];
    const stages = ['phase1', 'phase2', 'phase3'] as const;
    const eff = { phase1: -1, phase2: 0, phase3: 1 };
    for (let i = 0; i < 300; i++) {
      const stage = stages[i % 3];
      const top = i % 4 === 0;
      const noise = ((i * 7919) % 101) / 101 - 0.5; // deterministic, mean ~0
      rows.push({
        f: { stage, ta: 'oncology', modality: 'antibody', dealType: 'license', territory: 'global', licenseeTier: top ? 'top20' : 'other', chinaLicensor: false, multiAsset: false, year: 2020 + (i % 5) } as const,
        y: 3 + eff[stage] + (top ? 1.5 : 0) + noise * 0.2,
        w: 1,
      });
    }
    // One deal in a lone territory: its effect must be shrunk well below its raw residual.
    rows.push({ f: { ...rows[1].f, territory: 'japan' }, y: rows[1].y + 2, w: 1 });
    const fit = fitAdditive(rows as never, { lambdaMain: 5, lambdaInteraction: 30, trend: false });
    const fx = fit.factors;
    // The stage gap is shared between the stage effect and its (collinear here) interaction cells: compare predictions.
    const at = (stage: 'phase1' | 'phase3') => linearPredictor(fit, { ...rows[0].f, stage, licenseeTier: 'other' } as never);
    // Shrinkage pulls slightly toward zero (n = 100 per stage vs lambda = 5).
    expect(at('phase3') - at('phase1')).toBeGreaterThan(1.85);
    expect(at('phase3') - at('phase1')).toBeLessThan(2.02);
    expect(fx.licenseeTier.effects.top20 - fx.licenseeTier.effects.other).toBeGreaterThan(1.35);
    expect(fx.licenseeTier.effects.top20 - fx.licenseeTier.effects.other).toBeLessThan(1.52);
    expect(fx.territory.effects.japan - fx.territory.effects.global).toBeLessThan(2 / 3);
    expect(fx.territory.effects.japan - fx.territory.effects.global).toBeGreaterThan(0);
    const p = linearPredictor(fit, rows[2].f as never);
    expect(p).toBeCloseTo(rows[2].y, 0);
  });
});

describe('stage trend and weighted calibration', () => {
  it('the committed model carries a per-stage trend and its calibration half-life', () => {
    expect(M.hyper.stageTrendLambda).toBeGreaterThan(0);
    expect(M.hyper.calibrationHalfLife).toBe(2);
    expect(M.upfront.trend?.byStage?.preclinical).toBeGreaterThan(0);
    expect(M.hyper.stageTrendGroups).toBe('clinicalAndPreclinical');
    expect(M.upfront.trend?.byStage?.discovery).toBe(0);
  });

  it('a per-stage slope is recovered and shrunk toward the common trend', () => {
    const rows = [];
    for (let i = 0; i < 400; i++) {
      const stage = i % 2 === 0 ? 'preclinical' : 'phase2';
      const year = 2017 + (i % 9);
      const slope = stage === 'preclinical' ? 0.2 : 0;
      rows.push({ f: { stage, ta: 'oncology', modality: 'antibody', dealType: 'license', territory: 'global', licenseeTier: 'other', chinaLicensor: false, multiAsset: false, year }, y: 3 + slope * (year - 2021), w: 1 });
    }
    const fit = fitAdditive(rows as never, { lambdaMain: 5, lambdaInteraction: 30, trend: true, stageTrendLambda: 10 });
    const dev = fit.trend!.byStage!;
    expect(fit.trend!.slope + dev.preclinical).toBeGreaterThan(0.15);
    expect(fit.trend!.slope + dev.preclinical).toBeLessThanOrEqual(0.2001);
    expect(Math.abs(fit.trend!.slope + dev.phase2)).toBeLessThan(0.05);
  });
});

describe('committed model: golden predictions', () => {
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const golden: Array<[PartialFeatures, { u: number[]; t: number[]; n: number; c: string }]> = [
    [{ stage: 'phase2', ta: 'oncology', modality: 'adc', dealType: 'license', territory: 'global' },
      { u: [8.88, 91.71, 570.32], t: [162.25, 1189.71, 3752.36], n: 39, c: 'high' }],
    [{ stage: 'phase2', ta: 'oncology', modality: 'adc', dealType: 'license', territory: 'global', licenseeTier: 'top20', chinaLicensor: true, multiAsset: false },
      { u: [45.23, 310.08, 1320.09], t: [524.93, 2705.08, 8381.91], n: 39, c: 'high' }],
    [{ stage: 'preclinical', ta: 'immunology', modality: 'bispecific', dealType: 'collaboration', territory: 'global', licenseeTier: 'other' },
      { u: [5.32, 45.83, 231.7], t: [126.01, 925.97, 3664.87], n: 40, c: 'high' }],
    [{ stage: 'phase3', ta: 'neurology', modality: 'smallMolecule', dealType: 'license', territory: 'china' },
      { u: [5.91, 48.62, 252.92], t: [46.63, 322.55, 983.66], n: 15, c: 'high' }],
    [{ stage: 'approved', ta: 'rareDisease', modality: 'geneTherapy', dealType: 'acquisition_company', territory: 'global', licenseeTier: 'top20' },
      { u: [274.59, 5241.41, 40074.51], t: [274.59, 5241.41, 40074.51], n: 12, c: 'medium' }],
  ];

  it.each(golden)('%j', (f, want) => {
    const p = predictDealTerm(M, f);
    expect([r2(p.upfront.p10), r2(p.upfront.p50), r2(p.upfront.p90)]).toEqual(want.u);
    expect([r2(p.total.p10), r2(p.total.p50), r2(p.total.p90)]).toEqual(want.t);
    expect(p.upfront.nCell).toBe(want.n);
    expect(p.upfront.confidence).toBe(want.c);
  });

  it('quantiles are ordered and upfront never exceeds total', () => {
    for (const stage of ['discovery', 'preclinical', 'phase1', 'phase2', 'phase3', 'approved'] as const) {
      for (const dealType of ['license', 'collaboration', 'option', 'acquisition_asset', 'acquisition_company'] as const) {
        const p = predictDealTerm(M, { stage, ta: 'oncology', modality: 'smallMolecule', dealType, territory: 'global' });
        for (const q of [p.upfront, p.total]) {
          expect(q.p10).toBeLessThan(q.p25); expect(q.p25).toBeLessThan(q.p50);
          expect(q.p50).toBeLessThan(q.p75); expect(q.p75).toBeLessThan(q.p90);
        }
        expect(p.upfront.p50).toBeLessThanOrEqual(p.total.p50);
        expect(p.upfront.p90).toBeLessThanOrEqual(p.total.p90);
      }
    }
  });

  it('upfronts rise through the clinical stages; top-20 licensees pay more; unknown sits between', () => {
    const f = (o: Partial<PartialFeatures>) => predictDealTerm(M, { stage: 'phase1', ta: 'immunology', modality: 'antibody', dealType: 'license', territory: 'global', ...o } as PartialFeatures).upfront.p50;
    expect(f({ stage: 'phase2' })).toBeGreaterThanOrEqual(f({ stage: 'phase1' }));
    expect(f({ stage: 'phase3' })).toBeGreaterThanOrEqual(f({ stage: 'phase2' }));
    expect(f({ stage: 'preclinical' })).toBeLessThan(f({ stage: 'phase1' }));
    const top = f({ licenseeTier: 'top20' }); const other = f({ licenseeTier: 'other' }); const unk = f({});
    expect(top).toBeGreaterThan(unk); expect(unk).toBeGreaterThan(other);
    expect(f({ territory: 'china' })).toBeLessThan(f({ territory: 'global' }));
  });

  it('confidence follows the comparable-deal count', () => {
    expect(confidenceFor(15, 100)).toBe('high');
    expect(confidenceFor(6, 40)).toBe('medium');
    expect(confidenceFor(6, 20)).toBe('low');
    expect(confidenceFor(2, 200)).toBe('low');
  });
});

describe('calculator integration', () => {
  const base = {
    therapeuticArea: 'oncology', phase: 'phase2', dealType: 'licensing', modality: 'adc', territory: 'global',
    biomarker: 'unselected', lineOfTherapy: '2L', dataQuality: 'promising', competitivePosition: 'racing',
    combinationPotential: 'standalone', treatmentApproach: 'symptomatic',
    regulatoryDesignations: { prime: false, orphan: false, fastTrack: false, breakthrough: false },
  } as unknown as CalculationInput;

  it('a neutral profile gets the model benchmark as its headline (asset adjustment 1)', () => {
    const input = neutralInput(base);
    const r = calculateDealTerms(input);
    const p = benchmarkPrediction(input);
    expect(r.dealTermBenchmark?.assetAdjustment.upfront).toBeCloseTo(1, 6);
    expect(r.terms.upfront.median).toBeCloseTo(p.upfront.p50, -0.5);
    expect(r.terms.totalDealValue.median).toBeCloseTo(p.total.p50, -0.5);
    expect(r.terms.upfront.low).toBeCloseTo(p.upfront.p10, 0);
    expect(r.dealTermBenchmark?.comparableDeals.sameStageAndArea).toBe(p.upfront.nCell);
    expect(r.drillDown.upfront.baseline?.method).toBe('deal-term-model');
  });

  it('keeps every output field and coherent milestones', () => {
    const r = calculateDealTerms({ ...base, counterpartyTier: 'top20' });
    for (const k of ['upfront', 'devMilestones', 'regMilestones', 'commMilestones', 'totalDealValue'] as const) {
      expect(r.terms[k].low).toBeLessThanOrEqual(r.terms[k].median);
      expect(r.terms[k].median).toBeLessThanOrEqual(r.terms[k].high);
    }
    const ms = r.terms.devMilestones.median + r.terms.regMilestones.median + r.terms.commMilestones.median;
    expect(Math.abs(ms - (r.terms.totalDealValue.median - r.terms.upfront.median))).toBeLessThanOrEqual(2);
    expect(r.dealRecommendation.upfrontPercent).toBe(Math.round((r.terms.upfront.median / r.terms.totalDealValue.median) * 100));
    expect(r.tieredRoyalties.base.low).toBeGreaterThan(0);
    expect(r.dealTermBenchmark?.inputsUsed.counterpartyTier).toBe('top20');
  });

  it('the counterparty answer moves the headline; asset-specific inputs still adjust it', () => {
    const unk = calculateDealTerms(base).terms.upfront.median;
    expect(calculateDealTerms({ ...base, counterpartyTier: 'top20' }).terms.upfront.median).toBeGreaterThan(unk);
    expect(calculateDealTerms({ ...base, counterpartyTier: 'other' }).terms.upfront.median).toBeLessThan(unk);
    const strong = calculateDealTerms({ ...base, competitivePosition: 'firstInClass', dataQuality: 'strongPhase2' });
    expect(strong.terms.upfront.median).toBeGreaterThan(unk);
    expect(strong.dealTermBenchmark!.assetAdjustment.upfront).toBeGreaterThan(1);
  });

  it('prices intermediate phases between their neighbors', () => {
    const at = (phase: string) => calculateDealTerms({ ...base, phase } as CalculationInput).terms.upfront.median;
    expect(at('phase1_2')).toBeGreaterThanOrEqual(at('phase1'));
    expect(at('phase1_2')).toBeLessThanOrEqual(at('phase2'));
  });

  it('maps calculator inputs to model features', () => {
    expect(featuresFromInput({ ...base, phase: 'nda_filed', territory: 'south_korea', dealType: 'acquisition', acquisitionScope: 'asset', modality: 'antiVegf' } as CalculationInput))
      .toMatchObject({ stage: 'phase3', territory: 'asia_other', dealType: 'acquisition_asset', modality: 'antibody' });
    expect(featuresFromInput({ ...base, licensorInChina: true } as CalculationInput).chinaLicensor).toBe(true);
    expect(featuresFromInput(base).licenseeTier).toBeUndefined();
  });
});

describe('phase monotonicity of the live headline', () => {
  const ladder = ['discovery', 'preclinical', 'phase1', 'phase1_2', 'phase2', 'phase2_3', 'phase3', 'nda_filed'];
  const cases: Array<Record<string, unknown>> = [];
  for (const therapeuticArea of ['oncology', 'immunology', 'neurology', 'rareDisease', 'metabolic'])
    for (const dealType of ['licensing', 'acquisition', 'collaboration', 'option'])
      for (const modality of ['smallMolecule', 'peptide', 'mab']) cases.push({ therapeuticArea, dealType, modality });

  it.each(cases)('%j: upfront (and acquisition total) never fall with phase', (c) => {
    const run = (phase: string) => calculateDealTerms({
      territory: 'global', biomarker: 'unselected', lineOfTherapy: '2L', dataQuality: 'promising', competitivePosition: 'crowded',
      combinationPotential: 'standalone', treatmentApproach: 'symptomatic', indication: 'prostate', peakSalesOverrideM: 200,
      regulatoryDesignations: { prime: false, orphan: false, fastTrack: false, breakthrough: false }, ...c, phase,
    } as unknown as CalculationInput);
    const rs = ladder.map(run);
    for (let i = 1; i < rs.length; i++) {
      expect(rs[i].terms.upfront.median).toBeGreaterThanOrEqual(rs[i - 1].terms.upfront.median);
      if (c.dealType === 'acquisition') expect(rs[i].terms.totalDealValue.median).toBeGreaterThanOrEqual(rs[i - 1].terms.totalDealValue.median);
    }
  });
});
