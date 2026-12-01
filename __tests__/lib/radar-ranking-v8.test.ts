import { buildProgramEntryIndex, buildCompetitionFeatures, COMPETITION_FEATURE_NAMES } from '@/lib/radar/backtest/competition';
import { BUYER_DEMAND_FEATURE_NAMES } from '@/lib/radar/backtest/buyer-demand';
import { trainGam } from '@/lib/radar/backtest/gam';
import {
  recencyWeight, augmentRowsInMemory, trainAndEvaluate, V6_GAM_SETTINGS, V8_GAM_SETTINGS, GAM_SETTINGS, TRAIN_TO, type LoadedSnapshot,
} from '@/lib/radar/backtest/run';
import {
  MODEL_FEATURE_NAMES, V6_MODEL_FEATURE_NAMES, V8_CANDIDATE_FEATURE_NAMES, NEUTRAL_MISSING_FEATURES,
  buildFeatureVector, emptyFeatureBundle,
} from '@/lib/radar/backtest/features';

const universe = [
  { target: 'HER2', indication_category: 'breast_cancer', modality: 'adc', first_posted_date: '2019-05-01' },
  { target: 'her2 ', indication_category: 'breast_cancer', modality: 'adc', first_posted_date: '2022-03-10' },
  { target: 'HER2', indication_category: 'gastric_cancer', modality: 'antibody', first_posted_date: '2024-02-01' },
  { target: 'HER2', indication_category: 'breast_cancer', modality: 'adc', first_posted_date: '2026-01-15' },
  { target: null, indication_category: 'breast_cancer', modality: 'small_molecule', first_posted_date: '2021-01-01' },
  { target: 'KRAS', indication_category: 'lung_cancer', modality: 'small_molecule', first_posted_date: null },
];

describe('competition features (point in time)', () => {
  const idx = buildProgramEntryIndex(universe);
  const asset = { target: 'HER2', indication_category: 'breast_cancer', modality: 'adc', first_posted_date: '2022-03-10' };

  test('counts only programs whose first trial was posted on or before asOf', () => {
    const f = buildCompetitionFeatures(asset, idx, new Date('2023-01-01T00:00:00Z'));
    expect(f.comp_target_programs).toBeCloseTo(Math.log1p(2), 5); // 2019 + 2022; 2024 and 2026 not yet posted
    expect(f.comp_target_new_24m).toBeCloseTo(Math.log1p(1), 5); // only the 2022 entry
    expect(f.comp_target_earlier).toBeCloseTo(Math.log1p(1), 5); // the 2019 program was ahead
    expect(f.comp_ind_programs).toBeCloseTo(Math.log1p(3), 5); // 2019, 2021, 2022 breast cancer
    expect(f.comp_ind_mod_programs).toBeCloseTo(Math.log1p(2), 5);
    const later = buildCompetitionFeatures(asset, idx, new Date('2026-06-01T00:00:00Z'));
    expect(later.comp_target_programs).toBeCloseTo(Math.log1p(4), 5);
  });

  test('missing target or index → null, never zero; own trial after asOf → no "earlier" value', () => {
    expect(buildCompetitionFeatures({ ...asset, target: null }, idx, new Date('2023-01-01T00:00:00Z')).comp_target_programs).toBeNull();
    const none = buildCompetitionFeatures(asset, null, new Date('2023-01-01T00:00:00Z'));
    for (const n of COMPETITION_FEATURE_NAMES) expect(none[n]).toBeNull();
    expect(buildCompetitionFeatures(asset, idx, new Date('2021-01-01T00:00:00Z')).comp_target_earlier).toBeNull();
  });

  test('buildFeatureVector carries them when the bundle has the index', () => {
    const b = emptyFeatureBundle({ id: 'a', company_id: 'c', company_name: 'Co', asset_name: 'X', phase: null, therapeutic_area: null, indication_category: 'breast_cancer', modality: 'adc', partnership_status: null, nct_ids: [], target: 'HER2' });
    expect(buildFeatureVector(b, new Date('2023-01-01T00:00:00Z')).values.comp_target_programs).toBeNull();
    b.programEntries = idx;
    expect(buildFeatureVector(b, new Date('2023-01-01T00:00:00Z')).values.comp_target_programs).toBeCloseTo(Math.log1p(2), 5);
  });
});

describe('GAM neutralMissing', () => {
  // Missing rows are all positive: an ordinary missing bin learns that (the leak); a neutral one cannot.
  const X: (number | null)[][] = [];
  const y: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const missing = i % 10 === 0;
    const v = missing ? null : (i % 7) / 7;
    X.push([v]);
    y.push(missing ? 1 : (i % 7 >= 5 ? 1 : 0));
  }
  test('missing scores like an average present value', () => {
    const plain = trainGam(X, y, { maxRounds: 100, minChildWeightShare: 0.01 });
    const neutral = trainGam(X, y, { maxRounds: 100, minChildWeightShare: 0.01, neutralMissing: new Set([0]) });
    const maxPresent = (p: typeof plain.params) => Math.max(...p.values[0]);
    expect(plain.params.missing[0]).toBeGreaterThanOrEqual(maxPresent(plain.params)); // leak learned: missing scores with the best bin
    const vals = neutral.params.values[0];
    expect(neutral.params.missing[0]).toBeLessThan(Math.max(...vals));
    expect(neutral.params.missing[0]).toBeGreaterThan(Math.min(...vals));
  });
  test('competition and buyer-demand features are the neutral list', () => {
    expect([...NEUTRAL_MISSING_FEATURES].sort()).toEqual([...COMPETITION_FEATURE_NAMES, ...BUYER_DEMAND_FEATURE_NAMES].sort());
  });
});

describe('v8 recipe plumbing', () => {
  test('the active recipe stays v6; the v8 candidate is opt-in', () => {
    expect(MODEL_FEATURE_NAMES).toEqual(V6_MODEL_FEATURE_NAMES);
    expect(GAM_SETTINGS).toEqual(V6_GAM_SETTINGS);
    expect(V8_CANDIDATE_FEATURE_NAMES.length).toBe(V6_MODEL_FEATURE_NAMES.length + 9);
    expect(V8_GAM_SETTINGS.recencyHalfLifeMonths).toBe(12);
  });

  test('recencyWeight halves per half-life before TRAIN_TO and is 1 when off', () => {
    expect(recencyWeight(TRAIN_TO, 12)).toBeCloseTo(1, 6);
    expect(recencyWeight('2023-06-01', 12)).toBeCloseTo(0.5, 2);
    expect(recencyWeight('2022-06-01', 0)).toBe(1);
  });

  test('explicit settings never inherit recency; params record the recipe', () => {
    const rows: LoadedSnapshot[] = [];
    let k = 0;
    for (const m of ['2023-01-01', '2023-06-01', '2024-01-01', '2024-06-01', '2024-09-01', '2025-02-01']) {
      for (let i = 0; i < 120; i++) {
        const x = (i % 10) / 10;
        rows.push({ asset_id: `a${i}`, as_of: m, features: { phase_prior: x }, label: (k++ % 9 === 0 || x > 0.85) ? 1 : 0, weight: 1, company_id: `c${i % 30}` });
      }
    }
    const v6 = trainAndEvaluate(rows, 't6', new Date('2026-12-01T00:00:00Z'), { featureNames: ['phase_prior'], settings: V6_GAM_SETTINGS });
    expect(v6.params.train_settings?.recencyHalfLifeMonths).toBe(0);
    const v8 = trainAndEvaluate(rows, 't8', new Date('2026-12-01T00:00:00Z'), { featureNames: ['phase_prior', 'comp_target_programs'], settings: V8_GAM_SETTINGS });
    expect(v8.params.train_settings?.recencyHalfLifeMonths).toBe(12);
    expect(v8.params.neutral_missing).toEqual(['comp_target_programs']);
  });

  test('augmentRowsInMemory fills missing v8 features at each row as_of and keeps stored ones', () => {
    const idx = buildProgramEntryIndex(universe);
    const rows: LoadedSnapshot[] = [
      { asset_id: 'a', as_of: '2023-01-01', features: {}, label: 0, weight: 1, company_id: 'c' },
      { asset_id: 'a', as_of: '2025-01-01', features: { comp_ind_programs: 9, in_licensing_36m: 7 }, label: 0, weight: 1, company_id: 'c' },
    ];
    const assets = new Map([['a', { id: 'a', target: 'HER2', indication_category: 'breast_cancer', modality: 'adc', first_posted_date: '2022-03-10' }]]);
    const deals = new Map([['c', [
      { signal_type: 'in_licensing_deal', observed_at: '2022-06-01' },
      { signal_type: 'in_licensing_deal', observed_at: '2024-06-01' }, // after the first row's as_of
    ]]]);
    const n = augmentRowsInMemory(rows, assets, idx, deals);
    expect(n).toEqual({ competition: 1, activity: 1 });
    expect(rows[0].features.comp_target_programs).toBeCloseTo(Math.log1p(2), 5);
    expect(rows[0].features.in_licensing_36m).toBe(1);
    expect(rows[1].features.comp_ind_programs).toBe(9);
    expect(rows[1].features.in_licensing_36m).toBe(7);
  });
});
