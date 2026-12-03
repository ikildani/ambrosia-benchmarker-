/**
 * Deal intake repair (Dec 2 2026): stored-row extraction, the free primary lookup for trade-press
 * leads, and the verbatim-evidence check that rejected faithful quotes.
 */
jest.mock('@anthropic-ai/sdk', () => jest.fn());
jest.mock('@/lib/ingestion/edgar-fts', () => {
  const actual = jest.requireActual('@/lib/ingestion/edgar-fts');
  return { ...actual, eftsSearch: jest.fn() };
});

import { readFileSync } from 'fs';
import { join } from 'path';
import { countedAttempts, documentText, evidenceSupported, withinLookupWindow } from '@/lib/ingestion/flag-fixer';
import { lookupPrimaryCandidates, partyStem, rankEdgarHits, scoreWireRow, searchName } from '@/lib/ingestion/primary-lookup';
import { isRunStoppingError, pressConfidenceGate, rankStoredRows, storedRowScreen, type StoredReleaseRow } from '@/lib/ingestion/press-releases';
import { eftsSearch } from '@/lib/ingestion/edgar-fts';

describe('evidenceSupported (Dec 2 2026 matcher)', () => {
  it('matches a straight-quoted quote against an SEC filing that writes curly quotes as entities', () => {
    const text = documentText('<p>On November 5, 2026, the Company and Caldera Therapeutics, Inc. (&#8220;Caldera&#8221;) entered into an exclusive license agreement (the &#x201C;License Agreement&#x201D;).</p>');
    expect(evidenceSupported(['the Company and Caldera Therapeutics, Inc. ("Caldera") entered into an exclusive license agreement'], text)).toBe(true);
  });

  it('matches quotes against HKEX PDF text with curly quotes', () => {
    const text = 'the Company and Caldera Therapeutics, Inc. (“Caldera Therapeutics”) have entered into an out-license agreement (the “License Agreement”) covering a preclinical-stage bispecific antibody program';
    expect(evidenceSupported(['Caldera Therapeutics, Inc. ("Caldera Therapeutics") have entered into an out-license agreement'], text)).toBe(true);
  });

  it('matches CJK quotes against PDF text with line-wrap spaces between characters (CNINFO, TDnet)', () => {
    const cninfo = '2、财务条款 在协议生效后 Visara 将向 公司支付 700 万美元的首付款及近期里程碑款。 根据临床开发和商业化进程，海特生物还将有权收取';
    expect(evidenceSupported(['在协议生效后Visara将向公司支付700万美元的首付款及近期里程碑款'], cninfo)).toBe(true);
    const tdnet = '本契約には、Minghui 社が受領する契約一時金 110 百万米ドル（2026 年 10 月 26 日の中心相 場 1 米ドル＝157.20 円換算で約 173 億円）のほか';
    expect(evidenceSupported(['Minghui社が受領する契約一時金110百万米ドル(2026年10月26日の中心相場1米ドル=157.20円換算で約173億円)'], tdnet)).toBe(true);
  });

  it('accepts an elided quote only when every piece is long and present', () => {
    const text = 'Hansoh will receive an upfront payment of US$200 million. Hansoh is also eligible to receive up to US$3.05 billion in milestone payments.';
    expect(evidenceSupported(['Hansoh will receive an upfront payment of US$200 million ... eligible to receive up to US$3.05 billion'], text)).toBe(true);
    expect(evidenceSupported(['Hansoh will receive an upfront payment of US$200 million ... US$3.05'], text)).toBe(false);
  });

  it('still rejects a changed number, a short quote, or no quote', () => {
    const text = documentText('<p>Hansoh Pharma will receive an upfront payment of $112 million.</p>');
    expect(evidenceSupported(['Hansoh Pharma will receive an upfront payment of $150 million'], text)).toBe(false);
    expect(evidenceSupported(['$112 million'], text)).toBe(false);
    expect(evidenceSupported(['112百万'], '契約一時金 112 百万米ドル')).toBe(false);
    expect(evidenceSupported([], text)).toBe(false);
  });
});

describe('countedAttempts', () => {
  it('ignores attempts that failed only the old evidence matcher before the fix', () => {
    const rows = [
      { action_taken: 'attempt 1 of 3: extraction from https://static.cninfo.com.cn/x.PDF was not supported by the document text', created_at: '2026-11-27T00:42:00+00:00' },
      { action_taken: 'attempt 2 of 3: primary source https://static.cninfo.com.cn/x.PDF did not describe this deal', created_at: '2026-11-30T00:42:00+00:00' },
      { action_taken: 'attempt 3 of 3: extraction from https://x was not supported by the document text', created_at: '2026-12-05T00:00:00+00:00' },
    ];
    expect(countedAttempts(rows)).toBe(2);
    expect(countedAttempts([])).toBe(0);
  });
});

describe('withinLookupWindow', () => {
  const now = Date.parse('2026-12-02T00:00:00Z');
  it('covers the last 180 days only', () => {
    expect(withinLookupWindow('2026-10-19', now)).toBe(true);
    expect(withinLookupWindow('2026-05-01', now)).toBe(false);
    expect(withinLookupWindow(null, now)).toBe(false);
  });
});

describe('primary lookup helpers', () => {
  it('derives search names and stems', () => {
    expect(searchName('Insmed Incorporated')).toBe('Insmed');
    expect(searchName('Merck KGaA')).toBe('Merck KGaA');
    expect(searchName('荣昌生物制药（烟台）股份有限公司 (RemeGen)')).toBe('RemeGen');
    expect(searchName('Sanofi SA')).toBe('Sanofi');
    expect(partyStem('F2G')).toBe('f2g');
    expect(partyStem('Silence Therapeutics')).toBe('silence');
  });

  it('scores an issuer release only when it names both parties', () => {
    const deal = { id: 'd', licensor_name: 'Brise Pharmaceuticals', licensee_name: 'AbbVie', asset_name: 'BR005', announced_date: '2026-11-03' };
    expect(scoreWireRow({ headline: 'Brise Pharmaceuticals Announces Global License Agreement with AbbVie', body_text: 'BR005 CGRP antagonist' }, deal)).toBe(4);
    expect(scoreWireRow({ headline: 'AbbVie reports third-quarter results', body_text: '' }, deal)).toBe(0);
  });

  it('prefers the press-release exhibit of a filing', () => {
    const hit = (id: string, type: string) => ({ _id: id, _source: { adsh: id.split(':')[0], ciks: ['0001104506'], file_type: type, form: '8-K' } });
    const urls = rankEdgarHits([hit('0001104506-26-000100:form8k.htm', '8-K'), hit('0001104506-26-000101:ex99-1.htm', 'EX-99.1')]);
    expect(urls[0]).toMatch(/ex99-1\.htm$/);
  });
});

describe('lookupPrimaryCandidates', () => {
  function supabaseWith(tables: Record<string, unknown[]>) {
    return {
      from(table: string) {
        const rows = tables[table] ?? [];
        const q: Record<string, unknown> = {};
        for (const m of ['select', 'in', 'gte', 'lte', 'or', 'neq', 'eq']) q[m] = () => q;
        q.limit = async () => ({ data: rows, error: null });
        return q;
      },
    } as never;
  }

  it('finds the issuer newswire release first, then a primary-cited twin row, then EDGAR', async () => {
    (eftsSearch as jest.Mock).mockResolvedValue({ hits: [{ _id: '0000950170-26-000001:ex99.htm', _source: { adsh: '0000950170-26-000001', ciks: ['1104506'], file_type: 'EX-99.1', form: '8-K' } }], total: 1, status: 200 });
    const supabase = supabaseWith({
      press_releases: [
        { source_url: 'https://www.prnewswire.com/news-releases/sanofi-to-acquire-insmed-302.html', headline: 'Sanofi to acquire Insmed', body_text: 'Insmed Incorporated and Sanofi announced', published_at: '2026-11-24' },
        { source_url: 'https://www.prnewswire.com/news-releases/other-302.html', headline: 'Insmed presents data', body_text: '', published_at: '2026-11-24' },
      ],
      deals: [{ id: 'x', licensor_name: 'Insmed Inc.', licensee_name: 'Sanofi SA', source_url: 'https://www.bioworld.com/articles/1', press_release_url: null }],
    });
    const out = await lookupPrimaryCandidates(supabase, { id: 'd', licensor_name: 'Insmed', licensee_name: 'Sanofi', announced_date: '2026-11-24' });
    expect(out.urls).toEqual([
      'https://www.prnewswire.com/news-releases/sanofi-to-acquire-insmed-302.html',
      'https://www.sec.gov/Archives/edgar/data/1104506/000095017026000001/ex99.htm',
    ]);
    expect(out.via).toEqual(['wire', 'edgar']);
    expect(out.complete).toBe(true);
  });

  it('returns nothing without a date or two distinct parties', async () => {
    const out = await lookupPrimaryCandidates(supabaseWith({}), { id: 'd', licensor_name: 'Roche', licensee_name: null, announced_date: '2026-10-13' });
    expect(out.urls).toEqual([]);
  });
});

describe('stored-row extraction screen', () => {
  const row = (over: Partial<StoredReleaseRow>): StoredReleaseRow => ({
    source: 'prnewswire', feed: 'PR_Newswire_Pharma', source_url: 'https://www.prnewswire.com/news-releases/x.html', source_id: null,
    headline: 'Kaigene Enters into Exclusive Global Licensing Agreement with Celltrion', body_text: 'antibody for autoimmune disease; upfront and milestone payments', published_at: '2026-10-23T00:00:00Z', ...over,
  });

  it('keeps a licensing release; drops only non-deal titles, missing links, and long non-life-science bodies', () => {
    expect(storedRowScreen(row({}))).toEqual({ keep: true });
    expect(storedRowScreen(row({ headline: 'Company announces termination of license agreement' })).keep).toBe(false);
    expect(storedRowScreen(row({ source_url: 'urn:press:abc' })).keep).toBe(false);
    const longHotel = 'The hotel group signs a partnership agreement covering luxury rooms, dining and spa venues. '.repeat(5);
    expect(storedRowScreen(row({ feed: 'PR_Newswire_APAC', headline: 'Hotel group signs partnership agreement', body_text: longHotel }))).toEqual({ keep: false, reason: 'body_no_life_science' });
  });

  it('Dec 3 regression: a trade-press headline with an empty or short summary goes to the model', () => {
    // Closed as "stored screen: body_no_life_science" by the first catch-up run.
    expect(storedRowScreen(row({ source: 'news', feed: 'BioWorld_Deals', headline: 'Zymeworks and Roche sign deal for T-cell engager ZW-209', body_text: '' }))).toEqual({ keep: true });
    expect(storedRowScreen(row({ source: 'news', feed: 'BioWorld_Deals', headline: 'Zymeworks and Roche sign deal for T-cell engager ZW-209', body_text: null }))).toEqual({ keep: true });
    // No feed-keyword re-screen: rows of dropped feeds (FierceBiotech) are judged too.
    expect(storedRowScreen(row({ source: 'news', feed: 'FierceBiotech', headline: 'Shionogi to buy F2G for $800M upfront', body_text: 'antifungal' }))).toEqual({ keep: true });
    expect(storedRowScreen(row({ source: 'globenewswire', feed: 'GlobeNewswire_MA', headline: 'PAI Pharma Acquires Nexus Pharmaceuticals', body_text: 'Expanding portfolio' }))).toEqual({ keep: true });
  });

  it('ranks issuer releases before trade press, newest first', () => {
    const rows = [
      row({ source: 'news', source_url: 'n1', published_at: '2026-11-30T00:00:00Z' }),
      row({ source: 'prnewswire', source_url: 'w-old', published_at: '2026-10-20T00:00:00Z' }),
      row({ source: 'globenewswire', source_url: 'w-new', published_at: '2026-11-29T00:00:00Z' }),
    ];
    expect(rankStoredRows(rows).map(r => r.source_url)).toEqual(['w-new', 'w-old', 'n1']);
  });

  it('stops the run on budget, credit or key refusals only', () => {
    expect(isRunStoppingError(new Error('429 {"message":"Daily AI budget reached (background $6.01 of $6.00); resumes 00:00 UTC"}'))).toBe(true);
    expect(isRunStoppingError(new Error('400 Your credit balance is too low to access the Anthropic API'))).toBe(true);
    expect(isRunStoppingError(new Error('no JSON object in the model reply'))).toBe(false);
  });
});

describe('pressConfidenceGate', () => {
  it('a summary-only deal below 75 (down to 30) is inserted pending with a review note, never dropped', () => {
    expect(pressConfidenceGate(55, false)).toEqual({ floor: 30, insert: true, needsReview: true });
    expect(pressConfidenceGate(30, false).insert).toBe(true);
    expect(pressConfidenceGate(29, false).insert).toBe(false);
  });
  it('an article-backed deal keeps the 60 floor; 75+ needs no review note', () => {
    expect(pressConfidenceGate(59, true).insert).toBe(false);
    expect(pressConfidenceGate(65, true)).toEqual({ floor: 60, insert: true, needsReview: true });
    expect(pressConfidenceGate(80, false)).toEqual({ floor: 30, insert: true, needsReview: false });
  });
});

describe('sourcing rules in the newswire reader', () => {
  const src = readFileSync(join(__dirname, '../../lib/ingestion/press-releases.ts'), 'utf8');
  it('sends only the declared research User-Agent', () => {
    expect(src).not.toMatch(/Mozilla\/5\.0/);
    expect(src).not.toMatch(/BROWSER_UA/);
  });
  it('reads no feed that blocks the declared agent or that robots.txt disallows', () => {
    expect(src).not.toMatch(/url: 'https:\/\/www\.fiercebiotech\.com\/rss\/xml'/);
    expect(src).not.toMatch(/url: 'https:\/\/endpoints\.news\/feed\/'/);
    expect(src).not.toMatch(/url: 'https:\/\/feed\.businesswire\.com\/rss\//);
  });
});
