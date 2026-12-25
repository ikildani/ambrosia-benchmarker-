/**
 * lib/radar/territory-rights.ts — territory normalizer and per-program rights ledger
 * (migration 219 is the SQL twin; territory-rights-219.test.ts keeps them in step).
 */

import {
  TERRITORY_LEAVES,
  TERRITORY_ALIASES,
  cleanTerritoryText,
  normalizeToken,
  parseTerritoryLabel,
  parseRightsRetained,
  parseDealText,
  dealTerritoryScope,
  dealRightsStatus,
  deriveTerritoryLedger,
  summarizeLedger,
  isCompanyAcquisition,
  isSelfHeld,
  mandateTerritories,
  openWanted,
  UNKNOWN_SCOPE,
  type LedgerDeal,
  type TerritoryLeaf,
} from '@/lib/radar/territory-rights';
import { openInFilter, parseFilters, RADAR_OPEN_IN_OPTIONS } from '@/lib/radar/client/filter-schema';

const ALL = [...TERRITORY_LEAVES];
const without = (...ex: TerritoryLeaf[]) => ALL.filter(t => !ex.includes(t));
const GC: TerritoryLeaf[] = ['china', 'hong_kong_macau', 'taiwan'];

describe('vocabulary', () => {
  it('has 24 unique leaves and every alias points at leaves, ALL or ROW', () => {
    expect(new Set(TERRITORY_LEAVES).size).toBe(24);
    for (const [alias, target] of Object.entries(TERRITORY_ALIASES)) {
      if (target === 'ALL' || target === 'ROW') continue;
      expect(target.length).toBeGreaterThan(0);
      for (const leaf of target) expect(TERRITORY_LEAVES).toContain(leaf);
      // Keys are stored in cleaned form so SQL and TS look up the same string.
      expect(cleanTerritoryText(alias)).toBe(alias);
    }
  });

  it('filler words never swallow a whole alias that needs them', () => {
    expect(normalizeToken('asean member states')).toBe('asean');
    expect(normalizeToken('24 asia pacific countries')).toBe('asia pacific');
  });
});

describe('parseTerritoryLabel', () => {
  const cases: [string, TerritoryLeaf[] | null][] = [
    ['global', ALL],
    ['Worldwide', ALL],
    ['us', ['us']],
    ['us_only', ['us']],
    ['U.S.', ['us']],
    ['United States of America (including its territories)', ['us']],
    ['ex_us', without('us')],
    ['ex-US, excluding Canada and Japan', without('us', 'canada', 'japan')],
    ['Greater China', GC],
    ['greater_china', GC],
    ['china', ['china']],
    ['Mainland China (excluding Hong Kong, Macau, and Taiwan)', ['china']],
    ['China (including Hong Kong, Macau and Taiwan) for first two targets', GC],
    ['global excluding Greater China (mainland China, Hong Kong, Macau, Taiwan)', without(...GC)],
    ['ex-Greater China and South Korea', without(...GC, 'south_korea')],
    ['ex-Greater China (exclusive global rights outside Greater China)', without(...GC)],
    ['ex-China (overseas markets including US, Europe, Korea, Japan, Australia, India)', without('china')],
    ['Greater China, South Korea, and ASEAN', [...GC, 'south_korea', 'asean']],
    ['Asia-Pacific', ['japan', 'china', 'hong_kong_macau', 'taiwan', 'south_korea', 'asean', 'india', 'asia_other', 'australia_nz']],
    ['Asia (excluding Japan)', ['china', 'hong_kong_macau', 'taiwan', 'south_korea', 'asean', 'india', 'asia_other']],
    ['Japan', ['japan']],
    ['Japan (co-exclusive)', ['japan']],
    ['Middle East and North Africa (17 countries including Saudi Arabia, UAE)', ['gcc', 'mena']],
    ['MENA region', ['gcc', 'mena']],
    ['EEA, Switzerland and United Kingdom', ['eu', 'uk', 'switzerland']],
    ['Europe', ['eu', 'uk', 'switzerland', 'europe_other']],
    ['North America', ['us', 'canada']],
    ['Latin America', ['mexico', 'brazil', 'latam']],
    ['Australia and New Zealand', ['australia_nz']],
    ['US co-exclusive; ex-US exclusive', ALL],
    ['us|canada', ['us', 'canada']],
    ['Rest of World excluding Asia', without('japan', 'china', 'hong_kong_macau', 'taiwan', 'south_korea', 'asean', 'india', 'asia_other')],
    ['global via PCT and foreign filings', ALL],
    ['global excluding cardiovascular complications in end-stage kidney disease', ALL],
    // Never guess.
    ['regional', null],
    ['other', null],
    ['rest of world', null],
    ['New Zealand (ROFR)', null],
    ['Western Europe (retained by Alnylam)', null],
    ['potentially global pending licensee option', null],
    ['option for India', null],
    ['120 low- and lower-middle-income countries', null],
    ['', null],
    [null as unknown as string, null],
  ];
  it.each(cases)('%s', (label, expected) => {
    expect(parseTerritoryLabel(label)).toEqual(expected);
  });
});

describe('free-text fallbacks', () => {
  it('rights_retained outside X -> the deal covers X', () => {
    expect(parseRightsRetained('Zenas retains rights outside Greater China')).toEqual(GC);
    expect(parseRightsRetained('G1 retains all rights outside Greater China; G1 retains US commercialization rights')).toEqual(GC);
  });

  it('rights_retained in X -> the deal covers the rest', () => {
    expect(parseRightsRetained('Immutep retains all rights in North America, Europe, Japan, and Greater China; holds global manufacturing rights'))
      .toEqual(without('us', 'canada', 'eu', 'uk', 'switzerland', 'europe_other', 'japan', ...GC));
  });

  it('ignores retained text that is not a territory list', () => {
    expect(parseRightsRetained('Pharmacyclics retains rights in oncology indications')).toBeNull();
    expect(parseRightsRetained('Anwita retains rights outside the licensed territory')).toBeNull();
    expect(parseRightsRetained(null)).toBeNull();
  });

  it('deal text: rights in / outside a territory list', () => {
    expect(parseDealText('Grants exclusive rights in Japan and South Korea to develop the product.')).toEqual(['japan', 'south_korea']);
    expect(parseDealText('An exclusive license outside Greater China.')).toEqual(without(...GC));
    expect(parseDealText('Rights for oncology indications.')).toBeNull();
  });
});

describe('dealTerritoryScope', () => {
  it('territories_included wins over the coarse code', () => {
    expect(dealTerritoryScope({ territory: 'china', territories_included: ['mainland China', 'Hong Kong', 'Macau', 'Taiwan'] }))
      .toEqual({ scope: 'resolved', leaves: GC, source: 'territories_included' });
    expect(dealTerritoryScope({ territory: 'ex_us', territories_included: ['global excluding Greater China'] }))
      .toEqual({ scope: 'resolved', leaves: without(...GC), source: 'territories_included' });
  });

  it("'regional' / 'other' fall back to the itemized list, then rights_retained, then text", () => {
    expect(dealTerritoryScope({ territory: 'other', territories_included: ['China', 'Hong Kong', 'Macau', 'Taiwan'] }))
      .toEqual({ scope: 'resolved', leaves: GC, source: 'territories_included' });
    expect(dealTerritoryScope({ territory: 'regional', territories_included: [], rights_retained: 'Zenas retains rights outside Greater China' }))
      .toEqual({ scope: 'resolved', leaves: GC, source: 'rights_retained' });
    expect(dealTerritoryScope({ territory: null, territories_included: null, asset_description: 'Exclusive rights in Japan.' }))
      .toEqual({ scope: 'resolved', leaves: ['japan'], source: 'deal_text' });
  });

  it('unreadable -> unknown_scope', () => {
    expect(dealTerritoryScope({ territory: 'regional', territories_included: [] })).toEqual({ scope: 'unknown_scope' });
    expect(dealTerritoryScope({ territory: null, territories_included: ['other territories'] })).toEqual({ scope: 'unknown_scope' });
  });
});

describe('dealRightsStatus', () => {
  it('maps deal types', () => {
    expect(dealRightsStatus({ deal_type: 'license' })).toBe('licensed_out');
    expect(dealRightsStatus({ deal_type: 'option' })).toBe('optioned');
    expect(dealRightsStatus({ deal_type: 'collaboration' })).toBe('licensed_out');
    expect(dealRightsStatus({ deal_type: 'collaboration', includes_co_development: true })).toBe('co_development');
    expect(dealRightsStatus({ deal_type: 'co_promotion' })).toBe('co_development');
    expect(dealRightsStatus({ deal_type: 'acquisition', exclusivity: 'non_exclusive' })).toBe('acquired');
    expect(dealRightsStatus({ deal_type: 'license', exclusivity: 'non_exclusive' })).toBe('non_exclusive');
    expect(dealRightsStatus({ deal_type: 'other' })).toBeNull();
  });
});

function deal(over: Partial<LedgerDeal> & { id: string }): LedgerDeal {
  return {
    deal_type: 'license', territory: 'global', territories_included: [], verification_status: 'verified', deal_status: 'active',
    announced_date: '2024-01-01', licensee_id: null, licensee_name: 'Partner', source_url: 'https://example.com/pr', method: 'deal_link',
    ...over,
  };
}

describe('deriveTerritoryLedger', () => {
  it('Sciwind: Verdiva ex-Greater China and Korea, then Pfizer China', () => {
    const rows = deriveTerritoryLedger([
      deal({ id: 'a', licensee_name: 'Verdiva Bio', territory: 'ex-Greater China and South Korea', announced_date: '2025-01-10' }),
      deal({ id: 'b', licensee_name: 'Pfizer', territory: 'china', announced_date: '2026-02-24' }),
    ]);
    const by = new Map(rows.map(r => [r.territory, r]));
    expect(by.get('china')?.holder_name).toBe('Pfizer');
    expect(by.get('us')?.holder_name).toBe('Verdiva Bio');
    expect(by.has('south_korea')).toBe(false);
    expect(by.has('hong_kong_macau')).toBe(false);
    const s = summarizeLedger(rows);
    expect(s.open_territories).toEqual(['hong_kong_macau', 'taiwan', 'south_korea']);
    expect(s.rights_confidence).toBe('deal_evidence');
  });

  it('Aldeyra: an option holds every territory', () => {
    const rows = deriveTerritoryLedger([deal({ id: 'o', deal_type: 'option', licensee_name: 'AbbVie', territory: 'US co-exclusive; ex-US exclusive' })]);
    expect(rows).toHaveLength(24);
    expect(rows.every(r => r.status === 'optioned' && r.holder_name === 'AbbVie')).toBe(true);
    expect(summarizeLedger(rows).open_territories).toEqual([]);
  });

  it('a later deal overrides an earlier one in the same territory', () => {
    const rows = deriveTerritoryLedger([
      deal({ id: 'old', licensee_name: 'Old', territory: 'Japan', announced_date: '2018-01-01' }),
      deal({ id: 'new', licensee_name: 'New', territory: 'Japan', announced_date: '2023-01-01' }),
    ]);
    expect(rows).toEqual([expect.objectContaining({ territory: 'japan', holder_name: 'New', deal_id: 'new' })]);
  });

  it('a verified deal outranks a newer pending one', () => {
    const rows = deriveTerritoryLedger([
      deal({ id: 'v', licensee_name: 'Verified', territory: 'Japan', announced_date: '2018-01-01' }),
      deal({ id: 'p', licensee_name: 'Pending', territory: 'Japan', announced_date: '2024-01-01', verification_status: 'pending' }),
    ]);
    expect(rows[0].holder_name).toBe('Verified');
  });

  it("the owner's acquisition does not take a territory a licensee already holds", () => {
    const rows = deriveTerritoryLedger([
      deal({ id: 'lic', licensee_name: 'Visirna', territory: 'Greater China', announced_date: '2022-04-25' }),
      deal({ id: 'acq', deal_type: 'acquisition', licensee_name: 'Novartis', territory: 'global', announced_date: '2025-10-26', method: 'company_acquisition' }),
    ]);
    const by = new Map(rows.map(r => [r.territory, r]));
    expect(by.get('china')?.holder_name).toBe('Visirna');
    expect(by.get('us')).toEqual(expect.objectContaining({ status: 'acquired', holder_name: 'Novartis', scope_source: 'territory' }));
  });

  it('an acquisition with an unreadable territory covers everything', () => {
    const rows = deriveTerritoryLedger([deal({ id: 'acq', deal_type: 'acquisition', territory: null, licensee_name: 'Buyer' })]);
    expect(rows).toHaveLength(24);
    expect(rows[0].scope_source).toBe('acquisition');
  });

  it('a license with an unreadable territory blocks every territory as unknown_scope', () => {
    const rows = deriveTerritoryLedger([deal({ id: 'x', territory: 'regional' })]);
    expect(rows).toEqual([expect.objectContaining({ territory: UNKNOWN_SCOPE, status: 'licensed_out' })]);
    const s = summarizeLedger(rows);
    expect(s.rights_confidence).toBe('unknown_scope');
    expect(s.open_territories).toEqual([]);
  });

  it('terminated deals return the territory to the owner; non-exclusive grants do not close it', () => {
    const rows = deriveTerritoryLedger([
      deal({ id: 't', territory: 'Japan', deal_status: 'terminated' }),
      deal({ id: 'n', territory: 'Europe', exclusivity: 'non_exclusive' }),
    ]);
    const by = new Map(rows.map(r => [r.territory, r]));
    expect(by.get('japan')).toEqual(expect.objectContaining({ status: 'retained_by_owner', holder_name: null }));
    expect(by.get('eu')?.status).toBe('non_exclusive');
    expect(summarizeLedger(rows).open_territories).toEqual(ALL);
  });

  it('no deals -> no_deal_found, everything open as far as we know', () => {
    expect(summarizeLedger([])).toEqual({ open_territories: ALL, blocked_territories: [], held_territories: {}, rights_confidence: 'no_deal_found' });
  });

  it("deal type 'other' says nothing about rights", () => {
    expect(deriveTerritoryLedger([deal({ id: 'o', deal_type: 'other' })])).toEqual([]);
  });
});

describe('isSelfHeld', () => {
  it('the owner as licensee is an in-license, not a holder', () => {
    expect(isSelfHeld({ licensee_id: 'az', licensee_name: 'AstraZeneca' }, { company_id: 'az', company_name: 'AstraZeneca' })).toBe(true);
    expect(isSelfHeld({ licensee_id: null, licensee_name: 'Inmagene Biopharmaceuticals' }, { company_id: 'x', company_name: 'Inmagene LLC' })).toBe(true);
    expect(isSelfHeld({ licensee_id: 'nvs', licensee_name: 'Novartis' }, { company_id: 'bgn', company_name: 'BeiGene' })).toBe(false);
  });

  it('drops self-held deals from the ledger', () => {
    const rows = deriveTerritoryLedger([deal({ id: 'in', licensee_id: 'az', licensee_name: 'AstraZeneca' })], { company_id: 'az', company_name: 'AstraZeneca' });
    expect(rows).toEqual([]);
  });
});

describe('isCompanyAcquisition', () => {
  const base = { deal_type: 'acquisition', licensee_name: 'AstraZeneca plc' };
  it('asset named after the licensor', () => {
    expect(isCompanyAcquisition({ ...base, asset_name: 'Rhythm Pharmaceuticals', licensor_name: 'Rhythm Pharmaceuticals Inc.' })).toBe(true);
  });
  it('not once the target row was folded into the acquirer (licensor_id = the acquirer)', () => {
    const celgene = { ...base, asset_name: 'Celgene Portfolio', licensor_name: 'Celgene', licensee_name: 'Bristol Myers Squibb' };
    expect(isCompanyAcquisition({ ...celgene, licensor_id: 'bms', licensee_id: 'bms' })).toBe(false);
    expect(isCompanyAcquisition({ ...celgene, licensor_id: 'bms', licensee_id: 'bms2' }, 'Bristol-Myers Squibb')).toBe(false);
    expect(isCompanyAcquisition({ ...celgene, licensor_id: 'cel', licensee_id: 'bms' }, 'Celgene Corporation')).toBe(true);
  });

  it('asset acquisitions, reverse mergers and SPACs are not', () => {
    expect(isCompanyAcquisition({ ...base, asset_name: 'CER-1236', licensor_name: 'CERo Therapeutics' })).toBe(false);
    expect(isCompanyAcquisition({ ...base, asset_name: 'Fulcrum Therapeutics (reverse merger)', licensor_name: 'Fulcrum Therapeutics' })).toBe(false);
    expect(isCompanyAcquisition({ ...base, asset_name: 'Epicrispr', licensor_name: 'Epicrispr Biotechnologies', licensee_name: 'Rainier Acquisition Corporation' })).toBe(false);
    expect(isCompanyAcquisition({ ...base, asset_name: null, licensor_name: 'Adagene' })).toBe(false);
    expect(isCompanyAcquisition({ ...base, deal_type: 'license', asset_name: 'Rhythm', licensor_name: 'Rhythm' })).toBe(false);
  });
});

describe('mandates and the feed filter', () => {
  it('mandateTerritories merges rights_open_in with the legacy atoms that name a territory', () => {
    expect(mandateTerritories({ rights_open_in: ['south_korea', 'bogus'], rights_available: ['japan', 'global', 'row'] })).toEqual(['japan', 'south_korea']);
    expect(mandateTerritories({})).toEqual([]);
  });

  it('openWanted: no ledger evidence is open as far as we know', () => {
    expect(openWanted(['japan'], null)).toEqual(['japan']);
    expect(openWanted(['japan', 'south_korea'], ['japan', 'china'])).toEqual(['south_korea']);
    expect(openWanted(['japan'], ALL)).toEqual([]);
  });

  it('parses ?oi= into whitelisted leaves and builds the PostgREST expression', () => {
    const f = parseFilters(new URLSearchParams('oi=japan&oi=south_korea&oi=nowhere'));
    expect(f.open_in).toEqual(['japan', 'south_korea']);
    expect(openInFilter(f.open_in)).toBe('rights_blocked_territories.is.null,rights_blocked_territories.not.cs.{japan,south_korea}');
    expect(RADAR_OPEN_IN_OPTIONS.map(o => o.value)).toEqual(ALL);
  });
});
