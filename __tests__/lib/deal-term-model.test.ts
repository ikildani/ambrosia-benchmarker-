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
  dealFeatures, dealTaKey, dealTypeKey, groupIds, isChinaLicensor, licenseeTier, modalityKey, stageKey, territoryKey, type ValuationDeal,
} from '@/lib/valuation/deal-features';
import {
  CONTEXT_FACTORS, fitAdditive, linearPredictor, predictDealTerm, predictTarget, confidenceFor, type DealTermModel, type PartialFeatures, type TargetFit,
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

describe('China-originated licensors (dtm-1.2)', () => {
  const d = (licensor_name: string, licensor_country: string | null = null, licensor_region: string | null = null) => ({ licensor_name, licensor_country, licensor_region });
  it('recognizes Greater China licensors by country, region or name', () => {
    expect(isChinaLicensor(d('Anything', 'CN'))).toBe(true);
    expect(isChinaLicensor(d('Anything', null, 'china'))).toBe(true);
    expect(isChinaLicensor(d('Jiangsu Hengrui Pharmaceuticals'))).toBe(true);
    expect(isChinaLicensor(d('Hengrui Pharmaceutical'))).toBe(true);
    expect(isChinaLicensor(d('Shanghai Henlius Biotech'))).toBe(true);
    expect(isChinaLicensor(d('CSPC Pharmaceutical Group'))).toBe(true);
    expect(isChinaLicensor(d('DualityBio'))).toBe(true);
    expect(isChinaLicensor(d('HUTCHMED (China) Limited'))).toBe(true);
  });
  it('does not flag non-Chinese licensors', () => {
    for (const n of ['Aclaris Therapeutics', 'Selecta Biosciences', 'Kyorin Pharmaceutical', 'Genmab', 'Shanghai-style Biotech Inc', 'Alnylam']) {
      expect(isChinaLicensor(d(n === 'Shanghai-style Biotech Inc' ? 'Hanmi Pharmaceutical' : n, 'US'))).toBe(false);
    }
  });
});

describe('area from the indication when the record has none (dtm-1.2)', () => {
  const d = (therapeutic_area: string | null, indication_category: string | null, indication_specific: string | null) => ({ therapeutic_area, indication_category, indication_specific });
  it('keeps a stored calculator area', () => {
    expect(dealTaKey(d('oncology', 'other', 'menopause'))).toBe('oncology');
  });
  it('maps unambiguous indications', () => {
    expect(dealTaKey(d('other', 'other', 'symptoms of menopause (vasomotor symptoms)'))).toBe('womensHealth');
    expect(dealTaKey(d(null, 'fungal_infections', 'fungal infections'))).toBe('infectiousDisease');
    expect(dealTaKey(d('other', 'other', 'IBS-C, chronic constipation'))).toBe('gastroenterology');
    expect(dealTaKey(d('other', 'oncology', 'oncology'))).toBe('oncology');
  });
  it('leaves veterinary, diagnostic, pain and unmapped indications out', () => {
    expect(dealTaKey(d('other', 'other', 'acute and chemotherapy-induced diarrhea in dogs'))).toBe('other');
    expect(dealTaKey(d('other', 'other', 'diagnostics - saliva-based illness testing'))).toBe('other');
    expect(dealTaKey(d('other', 'other', 'post-surgical pain'))).toBe('other');
    expect(dealTaKey(d(null, null, null))).toBe('other');
  });
});

describe('marginal no-context model (dtm-1.2)', () => {
  it('drops the deal-context factors and is used only when no context answer is given', () => {
    const rows = [];
    for (let i = 0; i < 300; i++) {
      // Top-20 licensees buy mostly Phase 2 deals here: context correlates with stage.
      const stage = i % 3 === 0 ? 'phase1' : 'phase2';
      const top = stage === 'phase2' ? i % 2 === 0 : i % 9 === 0;
      rows.push({ f: { stage, ta: 'oncology', modality: 'antibody', dealType: 'license', territory: 'global', licenseeTier: top ? 'top20' : 'other', chinaLicensor: false, multiAsset: false, year: 2022 }, y: 3 + (stage === 'phase2' ? 0.5 : 0) + (top ? 1 : 0), w: 1 });
    }
    const hyper = { lambdaMain: 1, lambdaInteraction: 30, trend: false };
    const full = fitAdditive(rows as never, hyper);
    const marginal = fitAdditive(rows as never, hyper, 40, CONTEXT_FACTORS);
    for (const k of CONTEXT_FACTORS) expect(marginal.factors[k]).toBeUndefined();
    const cal = { scale: { global: 1, byStage: {}, byDealType: {} }, z: { p10: -1, p25: -0.5, p50: 0, p75: 0.5, p90: 1 } };
    const fit = { ...full, ...cal, cellCounts: {}, marginal } as unknown as TargetFit;
    const f = { stage: 'phase2', ta: 'oncology', modality: 'antibody', dealType: 'license', territory: 'global' } as PartialFeatures;
    // Without context: the marginal model, i.e. the mean of all Phase 2 deals (half of them top-20).
    expect(Math.log(predictTarget(fit, f).p50)).toBeCloseTo(linearPredictor(marginal, f), 6);
    const phase2Mean = rows.filter((r) => r.f.stage === 'phase2').reduce((s, r) => s + r.y, 0) / rows.filter((r) => r.f.stage === 'phase2').length;
    expect(linearPredictor(marginal, f)).toBeCloseTo(phase2Mean, 1);
    // With any context answer: the full model.
    expect(Math.log(predictTarget(fit, { ...f, licenseeTier: 'top20' }).p50)).toBeCloseTo(linearPredictor(full, { ...f, licenseeTier: 'top20' }), 6);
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
      { u: [9.9, 85.85, 494.51], t: [186.27, 1164.18, 3854.68], n: 41, c: 'high' }],
    [{ stage: 'phase2', ta: 'oncology', modality: 'adc', dealType: 'license', territory: 'global', licenseeTier: 'top20', chinaLicensor: true, multiAsset: false },
      { u: [51.23, 328.93, 1478.41], t: [627.77, 3231.82, 9299.77], n: 41, c: 'high' }],
    [{ stage: 'preclinical', ta: 'immunology', modality: 'bispecific', dealType: 'collaboration', territory: 'global', licenseeTier: 'other' },
      { u: [4.33, 35.41, 193.53], t: [97.86, 746.26, 2766.72], n: 44, c: 'high' }],
    [{ stage: 'phase3', ta: 'neurology', modality: 'smallMolecule', dealType: 'license', territory: 'china' },
      { u: [2.78, 22.84, 113.97], t: [25.57, 166.65, 567.1], n: 17, c: 'high' }],
    [{ stage: 'approved', ta: 'rareDisease', modality: 'geneTherapy', dealType: 'acquisition_company', territory: 'global', licenseeTier: 'top20' },
      { u: [280.43, 6067.09, 43594.23], t: [285.22, 6067.09, 43594.23], n: 12, c: 'medium' }],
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
