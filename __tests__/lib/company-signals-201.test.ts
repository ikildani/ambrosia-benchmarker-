import { zipSync, strToU8 } from 'fflate';
import {
  countryConsistent, datasetDate, datasetEventRows, matchFormDDatasets, parseFormDDataset, quartersForRun,
  type FormDDatasetFiling,
} from '@/lib/ingestion/form-d-datasets';
import { parseDartCompanyJson, parseDartCorpCodeXml } from '@/lib/ingestion/listings';

const TAB = (cells: string[]) => cells.join('\t');

function datasetZip(): Uint8Array {
  const issuers = [
    TAB(['ACCESSIONNUMBER', 'IS_PRIMARYISSUER_FLAG', 'CIK', 'ENTITYNAME', 'STATEORCOUNTRY']),
    TAB(['0001-24-000001', 'YES', '0001111111', 'Lassen Therapeutics, Inc.', 'CA']),
    TAB(['0001-24-000002', 'YES', '0002222222', 'Some Fund LP', 'NY']),
    TAB(['0001-24-000003', 'NO', '0003333333', 'Lassen Therapeutics, Inc.', 'CA']),
  ].join('\n');
  const offering = [
    TAB(['ACCESSIONNUMBER', 'INDUSTRYGROUPTYPE', 'ISAMENDMENT', 'SALE_DATE', 'YETTOOCCUR', 'TOTALOFFERINGAMOUNT', 'TOTALAMOUNTSOLD']),
    TAB(['0001-24-000001', 'Biotechnology', 'false', '2024-03-20', '', '85000000', '85000000']),
    TAB(['0001-24-000002', 'Pooled Investment Fund', 'false', '2024-03-01', '', '1000', '1000']),
    TAB(['0001-24-000003', 'Biotechnology', 'false', '2024-03-01', '', '1', '1']),
  ].join('\n');
  const subs = [
    TAB(['ACCESSIONNUMBER', 'FILING_DATE', 'SUBMISSIONTYPE']),
    TAB(['0001-24-000001', '29-MAR-2024', 'D']),
    TAB(['0001-24-000002', '29-MAR-2024', 'D']),
    TAB(['0001-24-000003', '29-MAR-2024', 'D']),
  ].join('\n');
  return zipSync({
    '2024Q1_d/ISSUERS.tsv': strToU8(issuers),
    '2024Q1_d/OFFERING.tsv': strToU8(offering),
    '2024Q1_d/FORMDSUBMISSION.tsv': strToU8(subs),
  });
}

const filing = (over: Partial<FormDDatasetFiling>): FormDDatasetFiling => ({
  adsh: 'a1', cik: '1', entityName: 'Acme Therapeutics, Inc.', stateOrCountry: 'MA', submissionType: 'D', fileDate: '2024-01-02',
  industryGroupType: 'Biotechnology', dateOfFirstSale: null, yetToOccur: false, isAmendment: false, rawOffering: '100', rawSold: '50',
  sourceDataset: '2024q1', ...over,
});

describe('Form D data sets (migration 201)', () => {
  it('parses dates in both DERA formats', () => {
    expect(datasetDate('29-MAR-2024')).toBe('2024-03-29');
    expect(datasetDate('2017-06-16 16:56:40')).toBe('2017-06-16');
    expect(datasetDate('')).toBeNull();
  });

  it('keeps primary-issuer health-care filings only', () => {
    const rows = parseFormDDataset(datasetZip(), '2024q1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cik: '1111111', entityName: 'Lassen Therapeutics, Inc.', fileDate: '2024-03-29', industryGroupType: 'Biotechnology' });
  });

  it('matches on the exact loose name and one CIK only', () => {
    const subj = [
      { id: 'c1', name: 'Acme Therapeutics', name_variations: null, country: 'US' },
      { id: 'c2', name: 'Acme Bio', name_variations: null, country: 'US' },
    ];
    const r = matchFormDDatasets(subj, [filing({}), filing({ adsh: 'a2', fileDate: '2025-01-01' })]);
    expect(r.matches.map(m => m.companyId)).toEqual(['c1']);
    expect(r.matches[0].filings.map(f => f.adsh)).toEqual(['a2', 'a1']);
  });

  it('drops names shared by two CIKs, taken CIKs and country conflicts', () => {
    const subj = [{ id: 'c1', name: 'Acme Therapeutics', name_variations: null, country: 'US' }];
    expect(matchFormDDatasets(subj, [filing({}), filing({ adsh: 'b', cik: '2' })]).ambiguous).toBe(1);
    expect(matchFormDDatasets(subj, [filing({})], new Map([['1', 'other']])).cikTaken).toBe(1);
    expect(matchFormDDatasets([{ ...subj[0], country: 'DE' }], [filing({})]).countryRejected).toBe(1);
    expect(countryConsistent(null, ['MA'])).toBe(true);
    expect(countryConsistent('GB', ['X0'])).toBe(true);
  });

  it('builds financing rows through the Form D guards', () => {
    const m = { companyId: 'c1', cik: '1', filings: [filing({}), filing({ adsh: 'x', industryGroupType: 'Banking' })] };
    const rows = datasetEventRows(m, ['Acme Therapeutics']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'sec_form_d', source_id: 'a1', event_type: 'form_d', amount_usd: 50 });
    expect(rows[0].source_url).toMatch(/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/1\/a1\/primary_doc\.xml$/);
  });

  it('plans the backfill, then the latest closed quarters', () => {
    const now = new Date('2026-11-30T00:00:00Z');
    expect(quartersForRun(null, now).quarters[0]).toEqual({ year: 2014, quarter: 1 });
    expect(quartersForRun(null, now).quarters).toHaveLength(8);
    expect(quartersForRun('2026q2', now).quarters).toEqual([{ year: 2026, quarter: 2 }, { year: 2026, quarter: 3 }]);
    const done = quartersForRun('done', now);
    expect(done.backfillDone).toBe(true);
    expect(done.quarters).toEqual([{ year: 2026, quarter: 2 }, { year: 2026, quarter: 3 }]);
  });
});

describe('OpenDART KRX listings (migration 201)', () => {
  it('keeps corpCode rows with a stock code', () => {
    const xml = `<result>
      <list><corp_code>00126380</corp_code><corp_name>보령</corp_name><corp_eng_name>Boryung Corp.</corp_eng_name><stock_code>003850</stock_code><modify_date>20240101</modify_date></list>
      <list><corp_code>00999999</corp_code><corp_name>비상장</corp_name><corp_eng_name>Private Co</corp_eng_name><stock_code> </stock_code><modify_date>20240101</modify_date></list>
    </result>`;
    const rows = parseDartCorpCodeXml(xml);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ exchange: 'KRX', ticker: '003850', nameEn: 'Boryung Corp.', nameLocal: '보령', extra: { dart_corp_code: '00126380' } });
    expect(rows[0].sourceUrl).not.toMatch(/crtfc_key/);
  });

  it('confirms listing only for KOSPI / KOSDAQ / KONEX', () => {
    expect(parseDartCompanyJson({ status: '000', corp_cls: 'K', stock_code: '123456', hm_url: 'www.x.co.kr' }))
      .toMatchObject({ market: 'KOSDAQ', website: 'http://www.x.co.kr' });
    expect(parseDartCompanyJson({ status: '000', corp_cls: 'E', stock_code: '' })).toBeNull();
    expect(parseDartCompanyJson({ status: '013' })).toBeNull();
  });
});
