import { enrichStep, COMPANY_SIGNAL_MODES } from '@/lib/ingestion/company-signals';
import type { MatchSubject } from '@/lib/ingestion/signal-match';
import { cloneState, coverageStats, isCovered, overlaySubsidiaryLinks, type CoverageState } from '@/lib/ingestion/signal-coverage';
import {
  bodaccQuery, capitalIncreaseEvents, isFrSubject, matchBodaccCompany, noticeCapital, type BodaccNotice,
} from '@/lib/ingestion/bodacc';
import {
  buildIssuerIndex, classifyFinancingHeadline, dedupeFinancingRows, financingEvents, parseAmount, resolveIssuer,
} from '@/lib/ingestion/press-release-financing';
import { cleanFwbName, matchListings, parseFwbSheets, parseTickerSuffix, type ListingEntry } from '@/lib/ingestion/listings';
import { brandParentFor, brandParentProposals } from '@/lib/entities/company-family';

const subject = (id: string, name: string, extra: Partial<MatchSubject> = {}): MatchSubject => ({
  id, name, name_variations: null, country: null, ticker: null, cik: null, website_url: null, website_source: null,
  company_type: null, family_id: null, ...extra,
});

const entry = (e: Partial<ListingEntry> & Pick<ListingEntry, 'exchange' | 'ticker'>): ListingEntry => ({
  market: null, nameEn: null, nameLocal: null, listedAt: null, website: null, shares: null, cik: null, sourceUrl: 'https://example.com/list', ...e,
});

// ─── coverage mirror ─────────────────────────────────────────────────────────

function state(): CoverageState {
  return {
    feed: new Set(['own', 'sub', 'topless', 'merged', 'mergedBad', 'orphan']),
    companies: new Map([
      ['own', { family_id: null, merged_into: null }],
      ['root', { family_id: 'root', merged_into: null }],
      ['sub', { family_id: 'root', merged_into: null }],
      ['listedSub', { family_id: 'fam2', merged_into: null }],
      ['fam2', { family_id: 'fam2', merged_into: null }],
      ['topless', { family_id: 'fam2', merged_into: null }],
      ['merged', { family_id: null, merged_into: 'own' }],
      ['mergedBad', { family_id: null, merged_into: 'orphan' }],
      ['orphan', { family_id: null, merged_into: null }],
    ]),
    financials: new Set(), listingAny: new Set(['listedSub']), listingLive: new Set(['root', 'listedSub']),
    financing: new Set(['own']), grants: new Set(), intent: new Set(), subsidiaries: new Set(['listedSub']),
  };
}

describe('signal coverage mirror (company_signal_covered 207 + 209)', () => {
  it('own rows cover; a listed family root covers its members', () => {
    const s = state();
    expect(isCovered('own', s)).toBe(true);
    expect(isCovered('sub', s)).toBe(true);
  });
  it('a listed subsidiary never covers the rest of its family', () => {
    expect(isCovered('topless', state())).toBe(false);
  });
  it('merged rows are covered only with the 209 rule and only when the target is', () => {
    const s = state();
    expect(isCovered('merged', s)).toBe(false);
    expect(isCovered('merged', s, { mergedRule: true })).toBe(true);
    expect(isCovered('mergedBad', s, { mergedRule: true })).toBe(false);
    expect(coverageStats(s, { mergedRule: true })).toEqual({ feed: 6, covered: 3, pct: 50 });
  });
  it('a subsidiary link moves the child into the parent family and makes it a non-top member', () => {
    const s = cloneState(state());
    overlaySubsidiaryLinks(s, [{ company_id: 'orphan', parent_id: 'root' }]);
    expect(s.companies.get('orphan')?.family_id).toBe('root');
    expect(isCovered('orphan', s)).toBe(true);
    expect(s.subsidiaries.has('orphan')).toBe(true);
  });
});

// ─── BODACC ──────────────────────────────────────────────────────────────────

const notice = (id: string, date: string, desc: string | null, capital: string | null, extra: Partial<BodaccNotice> = {}): BodaccNotice => ({
  id, dateparution: date, familleavis: desc == null ? 'creation' : 'modification', commercant: 'ANTABIO', registre: ['517511291', '517 511 291'],
  tribunal: 'Greffe du Tribunal de Commerce de Toulouse',
  listepersonnes: capital ? JSON.stringify({ personne: { denomination: 'ANTABIO', capital: { montantCapital: capital, devise: 'EUR' } } }) : null,
  modificationsgenerales: desc == null ? null : JSON.stringify({ descriptif: desc }),
  url_complete: `https://www.bodacc.fr/pages/annonces-commerciales-detail/?q.id=id:${id}`,
  ...extra,
});

describe('BODACC', () => {
  it('looks up French companies only', () => {
    expect(isFrSubject(subject('a', 'Antabio', { country: 'FR' }))).toBe(true);
    expect(isFrSubject(subject('a', 'Antabio', { country: 'France' }))).toBe(true);
    expect(isFrSubject(subject('a', 'Emercell SAS'))).toBe(true);
    expect(isFrSubject(subject('a', 'Laboratoires Thea S.A.'))).toBe(true);
    // "S.A." alone is also Spanish / Swiss / Latin American
    expect(isFrSubject(subject('a', 'Laboratorios Silanes S.A.'))).toBe(false);
    expect(isFrSubject(subject('a', 'Emercell SAS', { country: 'DE' }))).toBe(false);
    expect(bodaccQuery('Emercell SAS')).toBe('Emercell');
  });

  it('needs exactly one SIREN among name-equal notices', () => {
    const s = subject('c1', 'Antabio SAS', { country: 'FR' });
    expect(matchBodaccCompany(s, [notice('B1', '2025-01-01', 'x', null)])?.siren).toBe('517511291');
    const twin = notice('B2', '2025-01-01', 'x', null, { registre: ['999999999'] });
    expect(matchBodaccCompany(s, [notice('B1', '2025-01-01', 'x', null), twin])).toBeNull();
    expect(matchBodaccCompany(s, [notice('B3', '2025-01-01', 'x', null, { commercant: 'ANTABIO VET' })])).toBeNull();
  });

  it('reads the published share capital', () => {
    expect(noticeCapital(notice('B1', '2025-01-01', 'x', '288659'))).toEqual({ amount: 288659, currency: 'EUR' });
    expect(noticeCapital(notice('B1', '2025-01-01', 'x', null))).toBeNull();
  });

  it('writes explicit increases and generic changes that raised capital; never decreases', () => {
    const rows = capitalIncreaseEvents('c1', '517511291', [
      notice('B1', '2020-01-01', null, '100000'),                                   // registration
      notice('B2', '2021-01-01', 'Modification du capital.', '120000'),             // rose -> event
      notice('B3', '2022-01-01', 'Modification du capital.', '90000'),              // fell -> none
      notice('B4', '2023-01-01', "Modification de l'administration.", '90000'),     // not capital -> none
      notice('B5', '2025-03-30', 'modification survenue sur le capital (augmentation)', '95000'), // explicit
      notice('B6', '2025-06-01', 'modification survenue sur le capital (réduction)', '200000'),   // explicit down -> none
    ]);
    expect(rows.map(r => r.source_id)).toEqual(['517511291:B2', '517511291:B5']);
    expect(rows[0]).toMatchObject({ event_type: 'capital_increase', source: 'bodacc', amount_usd: null, announced_at: '2021-01-01', currency: 'EUR' });
    expect(rows[0].metadata).toMatchObject({ capital_before: 100000, capital_after: 120000, explicit: false });
    expect(rows[1].source_url).toMatch(/^https:\/\/www\.bodacc\.fr\//);
  });
});

// ─── press-release financing ────────────────────────────────────────────────

describe('press-release financing rounds', () => {
  it.each([
    ['Arctic Therapeutics closes oversubscribed US$21.5 million financing', 'Arctic Therapeutics', 'equity_round'],
    ['KymaThera Announces $80 Million Series B Financing to Advance K-1728', 'KymaThera', 'equity_round'],
    ['Bambusa Therapeutics Announces Pricing of Upsized Initial Public Offering', 'Bambusa Therapeutics', 'ipo'],
    ['Atrium Therapeutics Announces $50 Million Private Placement', 'Atrium Therapeutics', 'private_placement'],
    ['INOVIO Announces Pricing of Approximately $75 Million Public Offering', 'INOVIO', 'public_offering'],
    ['eit pharma closes oversubscribed 35 million series a round led by propel bio partners', 'eit pharma', 'equity_round'],
    ['Astrocyte Pharmaceuticals Secures $9.5 Million Series B with participation from X Ventures', 'Astrocyte Pharmaceuticals', 'equity_round'],
  ])('%s', (h, issuer, type) => {
    expect(classifyFinancingHeadline(h)).toMatchObject({ issuer, type });
  });

  it.each([
    'Leads Biolabs Announces Partner Oblenio Bio’s $62 Million Oversubscribed Series B Financing',
    'Nxera Pharma Announces Progress of Out-Licensing of GPCR-targeted Program and Participation in Series A Financing',
    'Spero Therapeutics Announces $105 Million Non-Recourse Non-Dilutive Financing Backed by a Royalty',
    'Athyrium Capital Management and Esperion Enter Into $50 Million Japan Royalty Financing',
    'Halozyme Therapeutics, Inc. Announces Pricing of Upsized Private Offering of $1.3 Billion Convertible Senior Notes',
    'Adial Pharmaceuticals Announces Acquisition of Azora Therapeutics and up to $64 Million Financing',
    'Lilly reports third-quarter 2026 financial results, raises full-year guidance',
    'Acme Bio Announces Proposed Public Offering',
    'Formation Bio unveils $600M fund tied to existing model',
  ])('not a round of the issuer: %s', h => {
    expect(classifyFinancingHeadline(h)).toBeNull();
  });

  it('parses amounts and keeps only plain USD as amount_usd', () => {
    expect(parseAmount('closes US$21.5 million financing')).toEqual({ amount: 21_500_000, currency: 'USD', upTo: false });
    expect(parseAmount('NT$900 Million Series B')).toEqual({ amount: 900_000_000, currency: 'TWD', upTo: false });
    expect(parseAmount('raises up to $1.2 billion')).toEqual({ amount: 1_200_000_000, currency: 'USD', upTo: true });
    expect(parseAmount('€12 Million')).toMatchObject({ currency: 'EUR' });
  });

  it('reads the three wires only and resolves one owner', () => {
    const idx = buildIssuerIndex([subject('k1', 'KymaThera, Inc.'), subject('a1', 'Acme Bio'), subject('a2', 'Acme Bio GmbH', { family_id: 'other' })]);
    const pr = { id: 'p1', source: 'prnewswire', source_url: 'https://www.prnewswire.com/x', headline: 'KymaThera Announces $80 Million Series B Financing', published_at: '2026-10-01T12:00:00Z' };
    const rows = financingEvents(pr, idx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ company_id: 'k1', event_type: 'equity_round', amount_usd: 80_000_000, source: 'press_release', source_id: 'press_release:p1', announced_at: '2026-10-01' });
    expect(financingEvents({ ...pr, source: 'news' }, idx)).toEqual([]);
    // "Acme Bio" names two unrelated rows: skipped.
    expect(resolveIssuer('Acme Bio', idx)).toEqual([]);
  });
});

// ─── Frankfurt list and five-letter keys ────────────────────────────────────

describe('Frankfurt listings (FWB)', () => {
  it('strips the share line from Deutsche Börse names', () => {
    expect(cleanFwbName('BAYER AG NA O.N.')).toBe('BAYER AG');
    expect(cleanFwbName('EVOTEC SE  INH O.N.')).toBe('EVOTEC SE');
    expect(cleanFwbName('AD PEPPER MEDIA   EO 0,05')).toBe('AD PEPPER MEDIA');
    expect(cleanFwbName('QIAGEN NV EO -,01')).toBe('QIAGEN NV');
    expect(cleanFwbName('DRAEGERWERK ST.A.O.N.')).toBe('DRAEGERWERK');
    expect(cleanFwbName('PAION O.N')).toBe('PAION');
    expect(cleanFwbName('PATRIZIA SE NA ON')).toBe('PATRIZIA SE');
    expect(cleanFwbName('FRESENIUS SE+CO.KGAA O.N.')).toBe('FRESENIUS SE & CO. KGAA');
    expect(cleanFwbName('E.ON SE')).toBe('E.ON SE');
  });

  it('parses every segment sheet', () => {
    const header = ['ISIN', 'Trading Symbol', 'Company', 'Sector', 'Subsector', 'Country', 'Instrument Exchange', 'Index'];
    const out = parseFwbSheets([
      [['Report: Listed Companies Frankfurt Stock Exchange']],
      [['Companies in Prime Standard'], header, ['DE000BAY0017', 'BAYN', 'BAYER AG NA O.N.', 'Pharma & Healthcare', 'Pharmaceuticals', 'Germany', 'XETRA + FRANKFURT', 'DAX']],
      [['Companies in General Standard'], header, ['NL0012169213', 'QIA', 'QIAGEN NV EO -,01', 'Pharma & Healthcare', 'Biotechnology', 'Netherlands', 'XETRA', '-'], ['bad', 'X', 'Y']],
    ]);
    expect(out.map(e => [e.ticker, e.nameEn, e.country, e.market])).toEqual([
      ['BAYN', 'BAYER AG', 'DE', 'Prime Standard'], ['QIA', 'QIAGEN NV', 'NL', 'General Standard'],
    ]);
    expect(parseTickerSuffix('BAYN.DE')).toEqual({ exchange: 'FWB', code: 'BAYN' });
  });

  it('matches a five-letter key only when the countries agree and one issuer has it', () => {
    const entries = [
      entry({ exchange: 'FWB', ticker: 'BAYN', nameEn: 'BAYER AG', country: 'DE' }),
      entry({ exchange: 'JPX', ticker: '4523', nameEn: 'Eisai Co.,Ltd.' }),
      entry({ exchange: 'JPX', ticker: '1111', nameEn: 'Alpha Co.,Ltd.' }),
      entry({ exchange: 'ASX', ticker: 'ALP', nameEn: 'ALPHA LIMITED' }),
    ];
    const { matches } = matchListings([
      subject('b1', 'Bayer', { country: 'Germany' }),
      subject('b2', 'Bayer'),                                   // no country: no short-key match
      subject('e1', 'Eisai Co., Ltd. (Japan)', { country: 'JP' }),
      subject('e2', 'Eisai Inc.', { country: 'US' }),           // country disagrees
      subject('a1', 'Alpha', { country: 'JP' }),                // two issuers named alpha
    ], entries);
    expect(matches.map(m => `${m.companyId}:${m.entry.ticker}`).sort()).toEqual(['b1:BAYN', 'e1:4523']);
  });
});

describe('Frankfurt brand parents', () => {
  it('Bayer, Merck KGaA names and Fresenius brands name one Frankfurt listing; "Merck" alone none', () => {
    expect(brandParentFor('Bayer Schering Pharma AG')).toMatchObject({ exchange: 'FWB', ticker: 'BAYN' });
    expect(brandParentFor('Merck Serono S.A., Geneva')).toMatchObject({ exchange: 'FWB', ticker: 'MRK' });
    expect(brandParentFor('EMD Serono Research & Development Institute')).toMatchObject({ exchange: 'FWB', ticker: 'MRK' });
    expect(brandParentFor('Merck Sharp & Dohme LLC')).toMatchObject({ exchange: 'NYSE', ticker: 'MRK' });
    expect(brandParentFor('Merck')).toBeNull();
    expect(brandParentFor('Merck Biopharma Co., Ltd.')).toBeNull();
    expect(brandParentFor('Fresenius Kabi Deutschland GmbH')).toMatchObject({ ticker: 'FRE' });
    expect(brandParentFor('Fresenius Medical Care North America')).toMatchObject({ ticker: 'FME' });
    expect(brandParentFor('Fresenius Biotech GmbH')).toBeNull();
    expect(brandParentFor('Bayer/Regeneron')).toBeNull();
  });

  it('never links an MSD row to the Merck KGaA listing', () => {
    const parents = new Map([
      ['FWB:MRK', { id: 'kgaa', name: 'Merck KGaA', family_id: null, listed_name: 'MERCK KGAA' }],
      ['NYSE:MRK', { id: 'mrk', name: 'Merck & Co., Inc.', family_id: null, listed_name: 'MERCK & CO., INC.' }],
    ]);
    const props = brandParentProposals([{ id: 'x', name: 'MSD International GmbH' }, { id: 'y', name: 'Merck Serono SA' }], parents);
    expect(props.map(p => `${p.company_id}->${p.parent_id}`)).toEqual(['x->mrk', 'y->kgaa']);
  });
});

describe('schedule (209)', () => {
  it('BODACC takes the Wednesday and Saturday morning enrich runs', () => {
    const st = { listingsRunAt: '2026-11-23T06:20:00Z', edgarPending: 5 };
    expect(enrichStep(st, new Date('2026-11-25T06:20:00Z'))).toBe('bodacc'); // Wednesday
    expect(enrichStep(st, new Date('2026-11-28T06:20:00Z'))).toBe('bodacc'); // Saturday
    expect(enrichStep(st, new Date('2026-11-26T06:20:00Z'))).toBe('edgar_index'); // Thursday
    expect(enrichStep({ listingsRunAt: '2026-11-10T06:20:00Z', edgarPending: 5 }, new Date('2026-11-25T06:20:00Z'))).toBe('listings');
    expect(COMPANY_SIGNAL_MODES).toEqual(expect.arrayContaining(['bodacc', 'pr_financing']));
  });
});

describe('press-release dedupe', () => {
  it('keeps one event when the same release is stored under two feeds', () => {
    const idx = buildIssuerIndex([subject('o1', 'Onward Therapeutics')]);
    const base = { source: 'prnewswire', source_url: 'https://www.prnewswire.com/x', headline: 'Onward Therapeutics Closes NT$900 Million Series B Financing', published_at: '2026-11-17T01:00:00Z' };
    const rows = [...financingEvents({ ...base, id: 'b' }, idx), ...financingEvents({ ...base, id: 'a' }, idx)];
    expect(rows).toHaveLength(2);
    const kept = dedupeFinancingRows(rows);
    expect(kept.map(r => r.source_id)).toEqual(['press_release:a']);
  });
});

