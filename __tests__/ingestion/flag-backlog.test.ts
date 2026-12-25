/**
 * Flagged backlog (Dec 24 2026): the fixer queue reaches every row, settled flags close without a
 * model call, placeholder dates widen the free lookup, dry runs write nothing, and the drift monitor
 * no longer re-opens rows a primary document already settles.
 */
jest.mock('@anthropic-ai/sdk', () => jest.fn());
jest.mock('@/lib/ingestion/edgar-fts', () => {
  const actual = jest.requireActual('@/lib/ingestion/edgar-fts');
  return { ...actual, eftsSearch: jest.fn() };
});

import { fixFlaggedDeals, pickQueue, retireSettledFlags, settledAction, type FlaggedDeal, type KeeperRow } from '@/lib/ingestion/flag-fixer';
import { segmentOf, spreadSample, type BacklogRow } from '@/lib/ingestion/flag-backlog';
import { APPROX_WINDOW_DAYS, isApproximateDate, lookupPrimaryCandidates, rankEdgarHits } from '@/lib/ingestion/primary-lookup';
import { driftFlagEligible } from '@/lib/ingestion/auto-remediate';
import { eftsSearch } from '@/lib/ingestion/edgar-fts';

/** Chainable Supabase stub: every read resolves to the table's rows; writes are recorded. */
function stubSupabase(tables: Record<string, unknown[]>) {
  const writes: Array<{ table: string; op: string; payload: unknown }> = [];
  const client = {
    writes,
    from(table: string) {
      const result = { data: tables[table] ?? [], error: null };
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'in', 'gte', 'lte', 'or', 'neq', 'eq', 'is', 'not', 'order', 'limit', 'range']) q[m] = () => q;
      q.maybeSingle = async () => ({ data: null, error: null });
      q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
      q.update = (payload: unknown) => { writes.push({ table, op: 'update', payload }); return q; };
      q.insert = (payload: unknown) => { writes.push({ table, op: 'insert', payload }); return q; };
      return q;
    },
  };
  return client;
}

const keeper = (over: Partial<KeeperRow> = {}): KeeperRow => ({
  id: 'k1', verification_status: 'verified', is_synthetic: false, duplicate_of: null,
  source_url: 'https://www.sec.gov/Archives/edgar/data/1/2/ex99.htm', press_release_url: null, source_filing_id: null, ...over,
});

const row = (over: Partial<BacklogRow> = {}): BacklogRow => ({
  id: 'r1', is_synthetic: false, duplicate_of: null, licensor_name: 'Karuna Therapeutics', licensee_name: 'Bristol Myers Squibb',
  announced_date: '2024-06-15', source_url: null, press_release_url: null, source_filing_id: null, source_type: 'manual',
  verification_notes: 'flagged by verifier', ...over,
});

describe('pickQueue', () => {
  const d = (id: string) => ({ id } as FlaggedDeal);
  it('keeps old, uncited rows (no 180-day or primary-citation gate any more)', () => {
    expect(pickQueue([d('old'), d('older')], new Set(), { maxDeals: 4 }).map(r => r.id)).toEqual(['old', 'older']);
  });
  it('skips rows tried recently unless named', () => {
    expect(pickQueue([d('a'), d('b'), d('c')], new Set(['a']), { maxDeals: 2 }).map(r => r.id)).toEqual(['b', 'c']);
    expect(pickQueue([d('a'), d('b')], new Set(['a']), { maxDeals: 2, explicitIds: true }).map(r => r.id)).toEqual(['a', 'b']);
  });
});

describe('settledAction', () => {
  const base = { id: 'r1', is_synthetic: false, duplicate_of: 'k1', verification_notes: null };
  it('retires a duplicate whose keeper is verified, cited and not itself retired', () => {
    expect(settledAction(base, keeper())).toBe('retire_duplicate');
  });
  it('leaves a duplicate for the fixer when the keeper is flagged, uncited, synthetic or a duplicate', () => {
    expect(settledAction(base, keeper({ verification_status: 'flagged' }))).toBeNull();
    expect(settledAction(base, keeper({ source_url: null }))).toBeNull();
    expect(settledAction(base, keeper({ is_synthetic: true }))).toBeNull();
    expect(settledAction(base, keeper({ duplicate_of: 'k0' }))).toBeNull();
    expect(settledAction(base, null)).toBeNull();
  });
  it('retires synthetic rows either way', () => {
    expect(settledAction({ ...base, is_synthetic: true }, keeper())).toBe('retire_duplicate');
    expect(settledAction({ ...base, is_synthetic: true, duplicate_of: null }, null)).toBe('retire_synthetic');
  });
});

describe('retireSettledFlags', () => {
  const flagged = [
    { id: 's1', is_synthetic: true, duplicate_of: null, verification_notes: null },
    { id: 'd1', is_synthetic: false, duplicate_of: 'k1', verification_notes: 'x' },
    { id: 'd2', is_synthetic: false, duplicate_of: 'k2', verification_notes: null },
  ];
  it('plans without writing in a dry run', async () => {
    const sb = stubSupabase({ deals: [...flagged, keeper(), keeper({ id: 'k2', verification_status: 'flagged' })] });
    // The stub returns every deals row for both reads; keepers are looked up by id from that list.
    const res = await retireSettledFlags(sb as never, { dryRun: true });
    expect(res.retiredSynthetic).toBeGreaterThanOrEqual(1);
    expect(res.planned.find(p => p.id === 'd1')?.action).toBe('retire_duplicate');
    expect(res.planned.find(p => p.id === 'd2')).toBeUndefined();
    expect(sb.writes).toHaveLength(0);
  });
  it('rejects settled rows and logs each one when applied', async () => {
    const sb = stubSupabase({ deals: [flagged[1], keeper()] });
    const res = await retireSettledFlags(sb as never);
    expect(res.retiredDuplicate).toBe(1);
    const upd = sb.writes.find(w => w.table === 'deals' && w.op === 'update')!.payload as Record<string, unknown>;
    expect(upd.verification_status).toBe('rejected');
    expect(String(upd.verification_notes)).toMatch(/^x \| \[\d{4}-\d{2}-\d{2} flag-and-fix: retired, duplicate of k1/);
    expect(sb.writes.some(w => w.table === 'remediation_log')).toBe(true);
  });
});

describe('segmentOf', () => {
  const now = Date.parse('2026-12-24');
  it('puts settled rows first', () => {
    expect(segmentOf(row({ is_synthetic: true }), null, now)).toBe('A2_synthetic_other');
    expect(segmentOf(row({ duplicate_of: 'k1' }), keeper(), now)).toBe('B_dup_of_verified_keeper');
    expect(segmentOf(row({ duplicate_of: 'k1' }), keeper({ verification_status: 'rejected' }), now)).toBe('C_dup_keeper_unsettled');
  });
  it('separates primary-verify flags written by the pre-Dec-3 evidence matcher', () => {
    const cited = { source_url: 'https://www.sec.gov/Archives/edgar/data/1/2/ex99.htm', source_type: 'sec_8k' };
    expect(segmentOf(row({ ...cited, verification_notes: '[2026-11-29 primary-verify: flagged, extraction from https://www.sec.gov/x.htm was not supported by the document text]' }), null, now))
      .toBe('D_primary_cited_legacy_matcher');
    expect(segmentOf(row({ ...cited, verification_notes: '[2026-12-10 primary-verify: flagged, primary source https://www.sec.gov/x.htm did not describe this deal]' }), null, now))
      .toBe('E_primary_cited_other');
  });
  it('splits uncited rows by age and cause', () => {
    expect(segmentOf(row({ announced_date: '2026-12-01' }), null, now)).toBe('F_uncited_recent');
    expect(segmentOf(row({ verification_notes: 'Cron re-extract skipped: no source_url or source_filing_id available' }), null, now)).toBe('G_uncited_reextract_no_source');
    expect(segmentOf(row(), null, now)).toBe('H_uncited_old');
    expect(segmentOf(row({ source_url: 'https://www.fiercebiotech.com/x' }), null, now)).toBe('I_trade_press_cited_old');
  });
});

describe('spreadSample', () => {
  it('is stable and spread across the id order', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: `id${i}` }));
    expect(spreadSample(rows, 3).map(r => r.id)).toEqual(['id0', 'id3', 'id6']);
    expect(spreadSample(rows, 20)).toHaveLength(10);
    expect(spreadSample(rows, 0)).toEqual([]);
  });
});

describe('placeholder dates widen the free lookup', () => {
  it('treats the 1st and 15th as approximate', () => {
    expect(isApproximateDate('2024-06-15')).toBe(true);
    expect(isApproximateDate('2025-07-01')).toBe(true);
    expect(isApproximateDate('2023-12-22')).toBe(false);
    expect(isApproximateDate(null)).toBe(false);
  });

  it('searches EDGAR APPROX_WINDOW_DAYS either side and keeps the earliest exhibit first', async () => {
    const hit = (adsh: string, date: string) => ({ _id: `${adsh}:ex99.htm`, _source: { adsh, ciks: ['1'], file_type: 'EX-99.1', form: '8-K', file_date: date } });
    (eftsSearch as jest.Mock).mockResolvedValue({ hits: [hit('0000000001-24-000002', '2024-03-01'), hit('0000000001-23-000001', '2023-12-22')], total: 2, status: 200 });
    const sb = stubSupabase({});
    const res = await lookupPrimaryCandidates(sb as never, { id: 'r1', licensor_name: 'Karuna Therapeutics', licensee_name: 'Bristol Myers Squibb', announced_date: '2024-06-15' });
    const call = (eftsSearch as jest.Mock).mock.calls.at(-1)[0];
    const days = (Date.parse('2024-06-15') - Date.parse(call.startdt)) / 86_400_000;
    expect(days).toBe(APPROX_WINDOW_DAYS);
    expect(res.urls[0]).toContain('000000000123000001');
  });

  it('keeps a tight window (a week back for trade-press lag) for an exact date', async () => {
    (eftsSearch as jest.Mock).mockResolvedValue({ hits: [], total: 0, status: 200 });
    await lookupPrimaryCandidates(stubSupabase({}) as never, { id: 'r1', licensor_name: 'Karuna Therapeutics', licensee_name: 'Bristol Myers Squibb', announced_date: '2023-12-22' });
    expect((eftsSearch as jest.Mock).mock.calls.at(-1)[0].startdt).toBe('2023-12-15');
  });

  it('rankEdgarHits keeps type order first', () => {
    const h = (adsh: string, type: string, date: string) => ({ _id: `${adsh}:f.htm`, _source: { adsh, ciks: ['1'], file_type: type, form: '8-K', file_date: date } });
    const urls = rankEdgarHits([h('0000000001-20-000001', '8-K', '2020-01-01'), h('0000000001-21-000001', 'EX-99.1', '2021-01-01')], { earliestFirst: true });
    expect(urls[0]).toContain('000000000121000001');
  });
});

describe('fixFlaggedDeals dry run', () => {
  it('reports the outcome without writing a deal row or a log row', async () => {
    (eftsSearch as jest.Mock).mockResolvedValue({ hits: [], total: 0, status: 200 });
    const deal = { id: 'f1', licensor_name: 'Vedere Bio', licensee_name: 'Novartis', asset_name: null, deal_type: 'acquisition', announced_date: '2020-10-29',
      upfront_usd: null, milestones_total_usd: null, total_deal_value_usd: null, phase_at_signing: null, source_url: null, press_release_url: null, verification_notes: 'flagged' };
    const sb = stubSupabase({ deals: [deal], remediation_log: [] });
    const res = await fixFlaggedDeals(sb as never, null, 'unused', { ids: ['f1'], dryRun: true, anthropic: {} as never });
    expect(res.attempted).toBe(1);
    expect(res.outcomes[0].kind).toBe('unresolved');
    expect(sb.writes).toHaveLength(0);
  });
});

describe('driftFlagEligible', () => {
  it('never re-opens a rejected, flagged or duplicate row', () => {
    expect(driftFlagEligible({ verification_status: 'rejected' })).toBe(false);
    expect(driftFlagEligible({ verification_status: 'flagged' })).toBe(false);
    expect(driftFlagEligible({ verification_status: 'pending', duplicate_of: 'k1' })).toBe(false);
  });
  it('leaves a verified row cited to its filing alone, but still checks uncited or pending outliers', () => {
    expect(driftFlagEligible({ verification_status: 'verified', source_filing_id: '0001-26-1' })).toBe(false);
    expect(driftFlagEligible({ verification_status: 'verified', source_url: 'https://www.fiercebiotech.com/x', source_type: 'perplexity_discovery' })).toBe(true);
    expect(driftFlagEligible({ verification_status: 'pending', press_release_url: 'https://www.prnewswire.com/x' })).toBe(true);
  });
});

describe('announcementCheck', () => {
  it('refuses a document that only mentions the deal', () => {
    const { announcementCheck } = jest.requireActual('@/lib/ingestion/flag-fixer');
    expect(announcementCheck({ is_announcement: false })).toMatch(/not its announcement/);
    expect(announcementCheck({ is_announcement: true })).toBeNull();
    expect(announcementCheck({})).toBeNull();
  });
});

describe('primaryCitationFields', () => {
  const { primaryCitationFields } = jest.requireActual('@/lib/ingestion/flag-fixer');
  it('adds the SEC accession and a primary source_type to a manual row', () => {
    expect(primaryCitationFields('https://www.sec.gov/Archives/edgar/data/1739614/000110465924033457/tm248501d1_8k.htm', { source_type: 'manual', source_filing_id: null }))
      .toEqual({ source_filing_id: '0001104659-24-033457', source_type: 'sec_8k' });
  });
  it('types exchange PDFs and wire releases, and never overwrites', () => {
    expect(primaryCitationFields('https://static.cninfo.com.cn/finalpage/2024-08-02/1220778246.PDF', { source_type: 'perplexity_discovery' })).toEqual({ source_type: 'cninfo' });
    expect(primaryCitationFields('https://www.prnewswire.com/news-releases/x-302514566.html', { source_type: null })).toEqual({ source_type: 'press_release' });
    expect(primaryCitationFields('https://www.sec.gov/Archives/edgar/data/1/000110465924033457/x.htm', { source_type: 'sec_8k', source_filing_id: '0000000000-00-000000' })).toEqual({});
  });
});
