import { readFileSync } from 'fs';
import { join } from 'path';
import { lifeScienceNameMismatch, secNameMatches } from '@/lib/ingestion/sec-name-match';
import { buildCikIndex, filerIsHealthCare, matchCikEntry } from '@/lib/ingestion/company-financials';
import { confirmDartListings, LISTING_SOURCES, KRX_KIND_URL, type ListingMatch } from '@/lib/ingestion/listings';

const root = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('wrong SEC CIKs by name (migration 210)', () => {
  it('flags a life-science company name against a non-life-science filer name', () => {
    expect(lifeScienceNameMismatch('TOYO Pharmaceutical Co., Ltd.', 'TOYO Co., Ltd')).toBe(true);
    expect(lifeScienceNameMismatch('Celsius Therapeutics', 'Celsius Holdings, Inc.')).toBe(true);
    expect(lifeScienceNameMismatch('Frontier Medicines Corporation', 'Frontier Group Holdings, Inc.')).toBe(true);
    expect(lifeScienceNameMismatch('Vertex Pharmaceuticals', 'VERTEX PHARMACEUTICALS INC / MA')).toBe(false);
    expect(lifeScienceNameMismatch('Moderna Therapeutics', 'Moderna, Inc.')).toBe(true);
    expect(lifeScienceNameMismatch('Moderna', 'Moderna, Inc.')).toBe(false);
    expect(lifeScienceNameMismatch('Pluri Biotech', 'Pluri Biotherapeutics Inc')).toBe(false);
    expect(lifeScienceNameMismatch(null, 'X Inc')).toBe(false);
  });

  it('secNameMatches still agrees on the root (the filer index and SIC decide those)', () => {
    expect(secNameMatches('TOYO Co., Ltd', ['TOYO Pharmaceutical Co., Ltd.'])).toBe(true);
  });

  it('matchCikEntry marks a pharma name on a non-pharma filer for the SEC SIC check', () => {
    const index = buildCikIndex([
      { cik_str: 1985273, ticker: 'TOYO', title: 'TOYO Co., Ltd' },
      { cik_str: 1341766, ticker: 'CELH', title: 'Celsius Holdings, Inc.' },
      { cik_str: 875045, ticker: 'VRTX', title: 'Vertex Pharmaceuticals Inc' },
    ]);
    expect(matchCikEntry({ name: 'TOYO Pharmaceutical Co., Ltd.' }, index)).toMatchObject({ cik: '1985273', needsSicCheck: true });
    expect(matchCikEntry({ name: 'Celsius Therapeutics' }, index)).toMatchObject({ cik: '1341766', needsSicCheck: true });
    expect(matchCikEntry({ name: 'Vertex Pharmaceuticals, Inc.' }, index)?.needsSicCheck).toBeUndefined();
    // a ticker is still trusted as before
    expect(matchCikEntry({ name: 'Celsius Therapeutics', ticker: 'CELH' }, index)).toMatchObject({ cik: '1341766', method: 'ticker' });
  });

  it('filerIsHealthCare keeps health SICs and renamed filers, drops the rest', async () => {
    const realFetch = global.fetch;
    const answer = (body: unknown) => jest.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
    try {
      global.fetch = answer({ sic: '3674', formerNames: [] }) as unknown as typeof fetch;
      expect(await filerIsHealthCare('1985273', ['TOYO Pharmaceutical Co., Ltd.'])).toBe(false);
      global.fetch = answer({ sic: '2834' }) as unknown as typeof fetch;
      expect(await filerIsHealthCare('1', ['Annexon Biosciences'])).toBe(true);
      global.fetch = answer({ sic: '3826', formerNames: [{ name: 'EyePoint Pharmaceuticals, Inc.' }] }) as unknown as typeof fetch;
      expect(await filerIsHealthCare('2', ['EyePoint Pharmaceuticals, Inc.'])).toBe(true);
    } finally {
      global.fetch = realFetch;
    }
  });
});

describe('KRX listings (migration 210)', () => {
  const match = (corp: string, ticker: string): ListingMatch => ({
    companyId: `c-${ticker}`, method: 'exact_name_en', confidence: 90, evidence: 'name',
    entry: { exchange: 'KRX', market: null, ticker, nameEn: 'Boryung Corp.', nameLocal: '보령', listedAt: null, website: null, shares: null, cik: null, sourceUrl: LISTING_SOURCES.KRX, extra: { dart_corp_code: corp } },
  });
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  it('fetches OpenDART, never kind.krx.co.kr', () => {
    expect(LISTING_SOURCES.KRX).toMatch(/opendart\.fss\.or\.kr/);
    expect(KRX_KIND_URL).toMatch(/kind\.krx\.co\.kr/);
  });

  it('reuses a confirmation stored in the last 30 days without calling company.json', async () => {
    const spy = jest.fn();
    global.fetch = spy as unknown as typeof fetch;
    const prior = new Map([['00126380', { market: 'KOSPI', website: 'https://www.boryung.co.kr', nameEn: 'Boryung' }]]);
    const r = await confirmDartListings([match('00126380', '003850')], 'k', { prior });
    expect(spy).not.toHaveBeenCalled();
    expect(r).toMatchObject({ reused: 1, checked: 0, deferred: 0, dropped: 0 });
    expect(r.kept[0].entry.market).toBe('KOSPI');
  });

  it('defers new confirmations once the time budget is spent instead of running past the function limit', async () => {
    const spy = jest.fn();
    global.fetch = spy as unknown as typeof fetch;
    const r = await confirmDartListings([match('1', '000001'), match('2', '000002')], 'k', { deadline: 0, now: () => 1 });
    expect(spy).not.toHaveBeenCalled();
    expect(r).toMatchObject({ kept: [], deferred: 2, checked: 0, dropped: 0 });
  });

  it('skips KRX without a DART key and keeps a time budget in the cron', () => {
    const src = read('lib/ingestion/listings.ts');
    expect(src).toContain("key === 'KRX' && !process.env.DART_API_KEY");
    expect(src).toContain("healthy.delete('KRX')");
    expect(read('app/api/cron/company-financials/route.ts')).toMatch(/runListings\(supabase, \{[^}]*timeBudgetMs/);
  });
});

describe('feed coverage (migration 210)', () => {
  const sql = read('supabase/migrations/210_radar_feed_coverage.sql');

  it('defines the hourly no-AI steps and the cron calls them', () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.radar_mark_declined_programs/);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.radar_classify_from_siblings/);
    expect(sql).toMatch(/'disclosure_excerpt'/);
    const route = read('app/api/cron/asset-classify/route.ts');
    expect(route).toContain("rpc('radar_mark_declined_programs'");
    expect(route).toContain("rpc('radar_classify_from_siblings'");
  });

  it('keeps licensable products the v1 prompt declined out of not_a_program', () => {
    expect(sql).toMatch(/DELETE FROM tmp_declined\s+WHERE r ~\* '\(botanical\|herbal\|traditional chinese/);
    expect(sql).toMatch(/NOT public\.radar_has_dev_code\(a\.asset_name\)/);
    expect(sql).toMatch(/NOT public\.radar_is_radiolabel_named\(a\.asset_name\)/);
    expect(sql).toMatch(/AND NOT t\.trusted_drug/);
  });

  it('sibling reuse never overwrites and caps confidence like planSiblingPatch', () => {
    expect(sql).toMatch(/LEAST\(r\.classification_confidence, 75\)/);
    expect(sql).toMatch(/target = coalesce\(a\.target, r\.target\)/);
    expect(sql).toMatch(/classification_model NOT LIKE '%:sibling'/);
  });

  it('anchors the two keywords that matched inside other words', () => {
    expect(sql).toContain("'|candid(a|iasis|emia)|'");
    expect(sql).toContain("'|\\mskin|'");
  });

  it('repairs TOYO and the other wrong CIKs', () => {
    expect(sql).toContain("'0206677b-c693-40d2-8614-d480e4c486da'::uuid,'1985273'");
    expect((sql.match(/'::uuid,'\d+'\)/g) ?? []).length).toBe(44);
  });
});
