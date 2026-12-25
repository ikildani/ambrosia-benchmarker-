import { trainGam, gamTerm } from '@/lib/radar/backtest/gam';
import { sameEntityGroups, groupSignals, buildV10SignalFeatures, type V10CompanySignals } from '@/lib/radar/backtest/signals-v10';

const at = (d: string) => new Date(`${d}T00:00:00Z`);

describe('GAM monotone constraints', () => {
  // y rises with x except a dip at x = 5..6 that an unconstrained model fits.
  const X: (number | null)[][] = [];
  const y: number[] = [];
  for (let i = 0; i < 4000; i++) {
    const x = i % 10;
    const p = x >= 5 && x <= 6 ? 0.05 : 0.1 + x * 0.06;
    X.push([x]);
    y.push(((i * 7919) % 1000) / 1000 < p ? 1 : 0);
  }
  const terms = (fit: ReturnType<typeof trainGam>) => Array.from({ length: 10 }, (_, x) => gamTerm(fit.params, 0, x));

  test('unconstrained fit learns the dip', () => {
    const t = terms(trainGam(X, y, { rounds: 200, minChildHessian: 1 }));
    expect(t[5]).toBeLessThan(t[4]);
  });

  test('+1 constraint gives a non-decreasing shape', () => {
    const t = terms(trainGam(X, y, { rounds: 200, minChildHessian: 1, monotone: new Map([[0, 1]]) }));
    for (let x = 1; x < 10; x++) expect(t[x]).toBeGreaterThanOrEqual(t[x - 1] - 1e-9);
    expect(t[9]).toBeGreaterThan(t[0]);
  });

  test('-1 constraint gives a non-increasing shape', () => {
    const t = terms(trainGam(X, y, { rounds: 200, minChildHessian: 1, monotone: new Map([[0, -1]]) }));
    for (let x = 1; x < 10; x++) expect(t[x]).toBeLessThanOrEqual(t[x - 1] + 1e-9);
  });

  test('missing bin stays free under a constraint', () => {
    const Xm = X.map((r, i) => (i % 5 === 0 ? [null] : r));
    const ym = y.map((v, i) => (i % 5 === 0 ? 1 : v));
    const fit = trainGam(Xm, ym, { rounds: 100, minChildHessian: 1, monotone: new Map([[0, 1]]) });
    expect(fit.params.missing[0]).toBeGreaterThan(gamTerm(fit.params, 0, 9));
  });
});

describe('v10 company signals (point in time)', () => {
  const s: V10CompanySignals = {
    financing: [
      { company_id: 'a', event_type: 'form_d', announced_at: '2022-06-01' },
      { company_id: 'a', event_type: 'form_d_amendment', announced_at: '2023-03-01' },
      { company_id: 'a', event_type: 'capital_increase', announced_at: '2024-02-01' },
      { company_id: 'a', event_type: 'placing', announced_at: null },
    ],
    listings: [{ company_id: 'a', exchange: 'NASDAQ', listed_at: '2023-01-10', ceased_at: '2025-05-01' }],
    grants: [
      { company_id: 'a', program: 'nih_research', awarded_at: '2021-09-30' },
      { company_id: 'a', program: 'nih_sbir', awarded_at: '2024-09-30' },
      { company_id: 'a', program: 'nih_sbir', awarded_at: null },
    ],
  };

  test('events count only from their public date; amendments and undated rows never count', () => {
    const f = buildV10SignalFeatures(s, at('2023-06-01'));
    expect(f.v10_months_since_financing).toBeCloseTo(12, 0);
    expect(f.v10_financing_count_24m).toBe(1);
    expect(f.v10_nih_awards_36m).toBe(1);
    const g = buildV10SignalFeatures(s, at('2024-12-01'));
    expect(g.v10_months_since_financing).toBeCloseTo(10, 0);
    expect(g.v10_financing_count_24m).toBe(1); // the 2022-06 raise is 30 months back
    expect(g.v10_nih_awards_36m).toBe(1); // the 2021-09 award is 38 months back
    expect(buildV10SignalFeatures(s, at('2022-01-01')).v10_months_since_financing).toBeNull();
  });

  test('a listing counts between listed_at and ceased_at only', () => {
    expect(buildV10SignalFeatures(s, at('2022-12-31')).v10_listed_dated).toBe(0);
    expect(buildV10SignalFeatures(s, at('2023-02-01')).v10_listed_dated).toBe(1);
    expect(buildV10SignalFeatures(s, at('2025-06-01')).v10_listed_dated).toBe(0);
  });

  test('undated exchange listing is unknown, not unlisted; SEC_FILER rows are ignored', () => {
    const undated = { financing: [], grants: [], listings: [{ company_id: 'b', exchange: 'KRX', listed_at: null, ceased_at: null }] };
    expect(buildV10SignalFeatures(undated, at('2024-01-01')).v10_listed_dated).toBeNull();
    const filer = { financing: [], grants: [], listings: [{ company_id: 'b', exchange: 'SEC_FILER', listed_at: null, ceased_at: null }] };
    expect(buildV10SignalFeatures(filer, at('2024-01-01')).v10_listed_dated).toBe(0);
    const both = { financing: [], grants: [], listings: [...undated.listings, { company_id: 'b', exchange: 'NYSE', listed_at: '2020-01-01', ceased_at: null }] };
    expect(buildV10SignalFeatures(both, at('2024-01-01')).v10_listed_dated).toBe(1);
  });

  test('roll-up uses accepted same_entity relations only (never subsidiaries)', () => {
    const groups = sameEntityGroups([
      { company_id: 'zh', parent_id: 'en', relation: 'same_entity', status: 'accepted' },
      { company_id: 'en2', parent_id: 'en', relation: 'same_entity', status: 'accepted' },
      { company_id: 'sub', parent_id: 'en', relation: 'subsidiary', status: 'accepted' },
      { company_id: 'x', parent_id: 'en', relation: 'same_entity', status: 'rejected' },
    ]);
    expect(groups.get('zh')).toEqual(['en', 'en2', 'zh']);
    expect(groups.get('sub')).toBeUndefined();
    expect(groups.get('x')).toBeUndefined();
    const by = new Map<string, V10CompanySignals>([
      ['en', { financing: [{ company_id: 'en', event_type: 'form_d', announced_at: '2024-01-01' }], listings: [], grants: [] }],
      ['sub', { financing: [{ company_id: 'sub', event_type: 'form_d', announced_at: '2024-02-01' }], listings: [], grants: [] }],
    ]);
    expect(groupSignals('zh', groups, by).financing).toHaveLength(1);
    expect(groupSignals('sub', groups, by).financing).toHaveLength(1);
    expect(groupSignals('lonely', groups, by).financing).toHaveLength(0);
  });
});
