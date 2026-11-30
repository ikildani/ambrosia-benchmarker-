import { purgeLabelOverlap, TEST_FROM, type LoadedSnapshot } from '@/lib/radar/backtest/run';
import { bootstrapMonthlyDiff, bootstrapGate, BOOTSTRAP_RESAMPLES, EVAL_PROTOCOL, computeMonthlyMetrics, prepareMonthlyOrders, weightedMonthlyMetrics } from '@/lib/radar/backtest/metrics';
import { buildActivityFeatures, ACTIVITY_FEATURE_NAMES, MODEL_FEATURE_NAMES } from '@/lib/radar/backtest/features';

function row(p: Partial<LoadedSnapshot> & { asset_id: string; as_of: string }): LoadedSnapshot {
  return { features: {}, label: 0, weight: 1, ...p };
}

describe('purgeLabelOverlap', () => {
  const rows: LoadedSnapshot[] = [
    // Program A: deal D1 in 2025-03 labels both a 2024 training row and 2025 test rows.
    row({ asset_id: 'A', as_of: '2024-04-01', label: 1, label_deal_id: 'D1' }),
    row({ asset_id: 'A', as_of: '2025-01-01', label: 1, label_deal_id: 'D1' }),
    // Program B: positive in training by another deal, and in test by D2.
    row({ asset_id: 'B', as_of: '2023-05-01', label: 1, label_deal_id: 'D0' }),
    row({ asset_id: 'B', as_of: '2023-01-01', label: 0 }),
    row({ asset_id: 'B', as_of: '2025-02-01', label: 1, label_deal_id: 'D2' }),
    // Program C: clean negative, one row inside the embargo.
    row({ asset_id: 'C', as_of: '2024-01-01', label: 0 }),
    row({ asset_id: 'C', as_of: '2024-12-01', label: 0 }),
    row({ asset_id: 'C', as_of: '2025-01-01', label: 0 }),
  ];

  test('drops same-deal and same-program positives and the embargo, never test rows', () => {
    const { rows: out, stats } = purgeLabelOverlap(rows, { embargoMonths: 3 });
    const keys = out.map(r => `${r.asset_id}@${r.as_of}`);
    expect(keys).not.toContain('A@2024-04-01');
    expect(keys).not.toContain('B@2023-05-01');
    expect(keys).toContain('B@2023-01-01'); // a negative row of a later-positive program carries no outcome
    expect(keys).not.toContain('C@2024-12-01');
    expect(keys).toContain('C@2024-01-01');
    for (const r of rows.filter(r => r.as_of >= TEST_FROM)) expect(keys).toContain(`${r.asset_id}@${r.as_of}`);
    expect(stats).toMatchObject({ test_positive_deals: 2, dropped_same_deal: 1, dropped_same_program_positive: 1, dropped_embargo: 1 });
  });

  test('embargo 0 keeps the row just before the test months', () => {
    const { rows: out } = purgeLabelOverlap(rows, { embargoMonths: 0 });
    expect(out.map(r => `${r.asset_id}@${r.as_of}`)).toContain('C@2024-12-01');
  });
});

describe('cluster bootstrap gate', () => {
  function mulberry32(seed: number): () => number {
    let a = seed;
    return () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function data(sep: number, seed: number) {
    const r = mulberry32(seed);
    const months: string[] = []; const labels: number[] = []; const clusters: string[] = []; const base: number[] = []; const cand: number[] = [];
    for (let i = 0; i < 3000; i++) {
      const y = r() < 0.05 ? 1 : 0;
      months.push(`2025-0${1 + (i % 3)}-01`); labels.push(y); clusters.push(`c${i % 600}`);
      const noise = r();
      base.push(y * 0.3 + noise);
      cand.push(y * (0.3 + sep) + noise);
    }
    return { months, labels, clusters, weights: labels.map(() => 1), baseline: base, candidate: cand };
  }

  test('a real gain passes, an identical model does not', () => {
    const strong = bootstrapMonthlyDiff({ ...data(0.6, 1), resamples: 200 });
    expect(strong.roc_auc.lo).toBeGreaterThan(0);
    expect(strong.lift_top_decile.lo).toBeGreaterThan(0);
    // 200 resamples is below the gate's floor: never activates on a thin bootstrap.
    expect(bootstrapGate(strong).pass).toBe(false);
    expect(bootstrapGate({ ...strong, resamples: BOOTSTRAP_RESAMPLES }).pass).toBe(true);

    const d = data(0, 2);
    const same = bootstrapMonthlyDiff({ ...d, candidate: d.baseline, resamples: 50 });
    expect(same.roc_auc.diff).toBe(0);
    expect(bootstrapGate({ ...same, resamples: BOOTSTRAP_RESAMPLES }).pass).toBe(false);
    expect(bootstrapGate(null).pass).toBe(false);
  });

  test('the fast weighted walk equals computeMonthlyMetrics at multiplicity 1, and duplication at 2', () => {
    const d = data(0.2, 3);
    const w = d.labels.map((y, i) => (y === 1 ? 1 : 1 + (i % 7)));
    const ref = computeMonthlyMetrics(d.months, d.candidate, d.labels, w);
    const fast = weightedMonthlyMetrics(prepareMonthlyOrders(d.months, d.candidate), d.labels, w, new Float64Array(d.labels.length).fill(1));
    expect(fast.roc_auc).toBeCloseTo(ref.roc_auc, 10);
    expect(fast.precision_at_100).toBeCloseTo(ref.precision_at_100, 10);
    expect(fast.lift_at_100).toBeCloseTo(ref.lift_at_100, 10);
    expect(fast.lift_top_decile).toBeCloseTo(ref.lift_top_decile, 10);
    // Multiplicity 2 everywhere = every weight doubled: AUC, lift unchanged.
    const twice = weightedMonthlyMetrics(prepareMonthlyOrders(d.months, d.candidate), d.labels, w, new Float64Array(d.labels.length).fill(2));
    expect(twice.roc_auc).toBeCloseTo(ref.roc_auc, 10);
    expect(twice.lift_top_decile).toBeCloseTo(ref.lift_top_decile, 6);
  });

  test('protocol id records the purge', () => {
    expect(EVAL_PROTOCOL).toBe('feed_monthly_v3_purged');
  });
});

describe('v7 activity features are point-in-time', () => {
  const asOf = new Date('2024-01-01T00:00:00Z');
  const bundle = {
    sourceErrors: {},
    grants: [
      { program: 'nih_sbir', awarded_at: '2023-06-01', award_amount_usd: 1_500_000 },
      { program: 'nih_sttr', awarded_at: '2020-06-01', award_amount_usd: 300_000 }, // > 36 months
      { program: 'nih_sbir', awarded_at: '2024-06-01', award_amount_usd: 2_000_000 }, // after as_of
      { program: 'nih_sbir', awarded_at: null, award_amount_usd: 9_000_000 }, // undated: never counts
    ],
    dealRecords: [
      { signal_type: 'in_licensing_deal', observed_at: '2022-03-01' },
      { signal_type: 'in_licensing_deal', observed_at: '2024-02-01' }, // after as_of
      { signal_type: 'out_licensing_deal', observed_at: '2021-01-01' },
      { signal_type: 'acquirer', observed_at: '2019-01-01' }, // > 36 months
      { signal_type: 'acquired', observed_at: '2025-01-01' }, // after as_of
    ],
  };

  test('only rows dated on or before as_of count', () => {
    const f = buildActivityFeatures(bundle, asOf);
    expect(f.sbir_awards_36m).toBe(1);
    expect(f.log_sbir_usd_36m).toBeCloseTo(Math.log1p(1.5), 2);
    expect(f.in_licensing_36m).toBe(1);
    expect(f.acquirer_36m).toBe(0);
    expect(f.acquired_before).toBe(0);
    expect(f.months_since_last_out_license).toBeCloseTo(36, 0);
  });

  test('unloaded or failed sources give nulls, not zeros', () => {
    const f = buildActivityFeatures({ sourceErrors: {} }, asOf);
    for (const n of ACTIVITY_FEATURE_NAMES) expect(f[n]).toBeNull();
    const g = buildActivityFeatures({ ...bundle, sourceErrors: { company_grants: 'x' } }, asOf);
    expect(g.sbir_awards_36m).toBeNull();
    expect(g.in_licensing_36m).toBe(1);
  });

  test('activity features are not model inputs unless they passed the gate', () => {
    for (const n of ACTIVITY_FEATURE_NAMES) expect(MODEL_FEATURE_NAMES).not.toContain(n);
  });
});
