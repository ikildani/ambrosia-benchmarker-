import { excelDate, first8a12b, ipoFrom8a12b, listingCik, parseHkexNlr } from '@/lib/ingestion/listing-dates';
import { readXlsRows } from '@/lib/ingestion/xls';

describe('listing dates (206)', () => {
  it('reads Excel serial days and dd/mm/yy text', () => {
    expect(excelDate('45296')).toBe('2024-01-05');
    expect(excelDate(43104)).toBe('2018-01-04');
    expect(excelDate('05/01/24')).toBe('2024-01-05');
    expect(excelDate('')).toBeNull();
    expect(excelDate('N/A')).toBeNull();
  });

  it('parses a New Listing Report: header columns, ditto rows skipped, codes padded', () => {
    const rows = [
      ['Year 2024 (up to 30 December 2024)'],
      ['', 'Stock Code', 'Company Name at time of listing\r\n(exclude Chapter 20 cases)', 'Date of Prospectus (dd/mm/yy)', 'Date of Listing (dd/mm/yy)'],
      ['1', '2498', 'ROBOSENSE TECHNOLOGY CO., LTD', '45287', '45296'],
      ['', '"', '"', '"', '"'],
      ['2', '06959', 'Changjiu Holdings Limited', '45289', '45300'],
    ];
    const m = parseHkexNlr(rows);
    expect([...m.entries()]).toEqual([
      ['02498', { listedAt: '2024-01-05', name: 'ROBOSENSE TECHNOLOGY CO., LTD' }],
      ['06959', { listedAt: '2024-01-09', name: 'Changjiu Holdings Limited' }],
    ]);
  });

  it('takes the earliest Form 8-A12B and the CIK from the listing evidence', () => {
    expect(first8a12b({ form: ['10-K', '8-A12B', '8-A12B', '8-A12B/A'], filingDate: ['2024-02-01', '2019-05-01', '2015-10-20', '2014-01-01'], accessionNumber: ['a', 'b', 'c', 'd'] }))
      .toEqual({ date: '2015-10-20', accession: 'c' });
    expect(first8a12b({ form: ['10-K'], filingDate: ['2024-02-01'] })).toBeNull();
    expect(listingCik('SEC company_tickers_exchange: CIK 318154 = AMGN on Nasdaq', null)).toBe('318154');
    expect(listingCik('NASDAQ X listed name', '0001434265')).toBe('1434265');
  });

  it('keeps only IPO 8-A12Bs: not after a periodic report, not under a blank-check name', () => {
    const ipo = { form: ['8-A12B', '424B4', '10-Q'], filingDate: ['2020-02-03', '2020-02-06', '2020-05-01'], accessionNumber: ['x', 'p', 'y'] };
    expect(ipoFrom8a12b([ipo])).toEqual({ date: '2020-02-06', accession: 'p' });
    expect(ipoFrom8a12b([{ form: ['8-A12B'], filingDate: ['2020-02-03'] }])).toEqual({ rejected: expect.stringMatching(/no final prospectus/) });
    expect(ipoFrom8a12b([{ form: ['20FR12B', '8-A12B', '424B4'], filingDate: ['2022-06-01', '2022-11-02', '2022-11-03'] }])).toEqual({ rejected: expect.stringMatching(/20FR12B/) });
    const withProspectus = { form: ['8-A12B', '424B4', '424B4'], filingDate: ['2012-07-24', '2012-11-08', '2014-01-01'], accessionNumber: ['a', 'p', 'q'] };
    expect(ipoFrom8a12b([withProspectus])).toEqual({ date: '2012-11-08', accession: 'p' });
    const old = { form: ['8-A12B', '10-K'], filingDate: ['2008-05-15', '1999-03-01'] };
    expect(ipoFrom8a12b([old])).toEqual({ rejected: expect.stringMatching(/periodic report 10-K/) });
    expect(ipoFrom8a12b([ipo], [{ name: 'GX Acquisition Corp', from: '2018-01-01', to: '2021-07-16' }])).toEqual({ rejected: expect.stringMatching(/blank-check/) });
    expect(ipoFrom8a12b([ipo], [{ name: 'Social Capital Suvretta Holdings Corp. III', from: '2020-01-01', to: '2022-07-12' }])).toEqual({ rejected: expect.stringMatching(/blank-check/) });
    expect(ipoFrom8a12b([ipo], [{ name: 'Aeglea BioTherapeutics, Inc.', from: '2015-01-01', to: '2023-11-27' }])).toEqual({ date: '2020-02-06', accession: 'p' });
  });

  it('rejects a file that is not an OLE2 workbook', () => {
    expect(() => readXlsRows(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toThrow(/OLE2/);
  });
});
