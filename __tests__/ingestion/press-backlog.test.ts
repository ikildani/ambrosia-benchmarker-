/**
 * Stored-backlog press extraction (Dec 2 2026): free-screen outcomes are written back to
 * press_releases, and the backlog pass reads flagged, unprocessed, recent rows.
 * No model calls: every candidate here is settled before extraction.
 */
import { processPressCandidate, runPressBacklogExtraction } from '@/lib/ingestion/press-releases';
import { FunnelCounter } from '@/lib/ingestion/funnel';

type Call = { table: string; op: string; args: unknown[] };

/** Minimal chainable Supabase fake. `results[table]` is what a terminal read returns. */
function fakeSupabase(results: Record<string, { data: unknown; error?: unknown }>) {
  const calls: Call[] = [];
  const from = (table: string) => {
    const chain: Record<string, unknown> = {};
    const record = (op: string) => (...args: unknown[]) => { calls.push({ table, op, args }); return chain; };
    for (const op of ['select', 'eq', 'gte', 'like', 'order', 'limit', 'update', 'upsert', 'insert']) chain[op] = record(op);
    const settle = () => Promise.resolve(results[table] ?? { data: null, error: null });
    chain.maybeSingle = () => settle();
    chain.single = () => settle();
    chain.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => settle().then(res, rej);
    return chain;
  };
  return { client: { from } as never, calls };
}

const base = {
  link: 'https://example.com/pr/1',
  guid: 'g1',
  title: 'Acme and Beta enter exclusive license agreement for ABC-101',
  description: 'x'.repeat(200),
  pubDate: '2026-12-01T10:00:00Z',
  sourceName: 'PR_Newswire_Pharma',
  family: 'pr_newswire',
};

describe('processPressCandidate free outcomes', () => {
  it('a deal already on record links and marks the press row processed', async () => {
    const { client, calls } = fakeSupabase({ deals: { data: { id: 'deal-1' } } });
    const r = await processPressCandidate(client, 'k', base, { funnel: new FunnelCounter(), dryRun: false });
    expect(r).toMatchObject({ terminal: true, calledModel: false, note: 'deal already on record' });
    const upd = calls.find(c => c.table === 'press_releases' && c.op === 'update');
    expect(upd?.args[0]).toMatchObject({ processed: true, processing_notes: 'deal already on record', deal_id: 'deal-1' });
  });

  it('a screened title is recorded with its reason, without a model call', async () => {
    const { client, calls } = fakeSupabase({ deals: { data: null }, radar_sync_cursors: { data: null } });
    const r = await processPressCandidate(client, 'k', { ...base, title: 'Acme announces receipt of milestone payment from Beta' },
      { funnel: new FunnelCounter(), dryRun: false });
    expect(r.calledModel).toBe(false);
    expect(r.note).toMatch(/^title screen: title_payment_receipt/);
    expect(calls.some(c => c.table === 'press_releases' && c.op === 'update')).toBe(true);
  });

  it('dry run never writes back', async () => {
    const { client, calls } = fakeSupabase({ deals: { data: { id: 'deal-1' } } });
    await processPressCandidate(client, 'k', base, { funnel: new FunnelCounter(), dryRun: true });
    expect(calls.some(c => c.op === 'update')).toBe(false);
  });
});

describe('runPressBacklogExtraction', () => {
  it('reads flagged, unprocessed, recent http rows and judges each', async () => {
    // Stored text must pass the free stored-row screen (feed keywords + a life-science word).
    const body = 'Exclusive license for an antibody in autoimmune disease, with upfront and milestone payments.';
    const rows = [
      { source_url: 'https://example.com/a', source_id: null, headline: base.title, body_text: body, published_at: base.pubDate, feed: 'X', source: 'x' },
      { source_url: 'https://example.com/b', source_id: 'b', headline: base.title, body_text: body, published_at: base.pubDate, feed: 'X', source: 'x' },
    ];
    const { client, calls } = fakeSupabase({ press_releases: { data: rows }, deals: { data: { id: 'd' } } });
    const out = await runPressBacklogExtraction(client, 'k', { dryRun: true });
    expect(out).toMatchObject({ candidates: 2, judged: 2, inserted: 0, stopped: 'done' });
    const eqs = calls.filter(c => c.table === 'press_releases' && c.op === 'eq').map(c => c.args);
    expect(eqs).toEqual(expect.arrayContaining([['is_deal_announcement', true], ['processed', false]]));
    expect(calls.some(c => c.table === 'press_releases' && c.op === 'like' && c.args[1] === 'http%')).toBe(true);
  });

  it('screens stored text for free and records the reason; catch-up reaches back no further than Oct 10', async () => {
    const rows = [
      { source_url: 'https://example.com/hotel', source_id: null, headline: 'Acme announces termination of license agreement with Beta', body_text: '', published_at: base.pubDate, feed: 'PR_Newswire_APAC', source: 'prnewswire' },
    ];
    const { client, calls } = fakeSupabase({ press_releases: { data: rows } });
    const out = await runPressBacklogExtraction(client, 'k', { dryRun: false, since: '2026-01-01', spendSource: 'press-backlog' });
    expect(out.candidates).toBe(0);
    const upd = calls.find(c => c.table === 'press_releases' && c.op === 'update');
    expect(upd?.args[0]).toMatchObject({ processed: true, processing_notes: 'stored screen: title_termination' });
    const gte = calls.find(c => c.table === 'press_releases' && c.op === 'gte');
    expect(String(gte?.args[1])).toMatch(/^2026-10-10/);
  });

  it('a read failure returns cleanly with the error', async () => {
    const { client } = fakeSupabase({ press_releases: { data: null, error: { message: 'boom' } } });
    const out = await runPressBacklogExtraction(client, 'k', { dryRun: true });
    expect(out.candidates).toBe(0);
    expect(out.errors[0]).toMatch(/boom/);
  });
});

describe('summary-only extraction below 75 (Dec 3 regression)', () => {
  it('is inserted as a pending row, not discarded', async () => {
    jest.resetModules();
    const create = jest.fn().mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({
        licensor: 'Innogen Pharmaceuticals', licensee: 'Arcera Life Sciences', asset_name: 'efsubaglutide', modality: 'peptide',
        indication_category: 'metabolic', phase_at_signing: 'approved', deal_type: 'license', exclusivity: 'exclusive',
        upfront_usd: null, milestones_total_usd: null, total_deal_value_usd: null, confidence_score: 55,
      }) }],
    });
    jest.doMock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create } })));
    const mod = await import('@/lib/ingestion/press-releases');
    const funnelMod = await import('@/lib/ingestion/funnel');
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('blocked', { status: 403 }));
    const { client } = fakeSupabase({ deals: { data: null }, radar_sync_cursors: { data: null } });
    const funnel = new funnelMod.FunnelCounter();
    const r = await mod.processPressCandidate(client, 'k', {
      ...base, title: 'Innogen Pharmaceuticals Enters into Licensing Agreement with Arcera Life Sciences',
      description: 'Innogen Pharmaceuticals and Arcera Life Sciences entered into an exclusive licensing agreement for efsubaglutide in the Middle East.',
    }, { funnel, dryRun: true });
    fetchSpy.mockRestore();
    expect(create).toHaveBeenCalled();
    expect(r).toMatchObject({ calledModel: true, extracted: true, inserted: true });
    expect(funnel.get('dry_run_would_insert')).toBe(1);
    expect(funnel.get('confidence_gate')).toBe(0);
  });
});
