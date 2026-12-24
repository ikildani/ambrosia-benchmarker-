/**
 * Data rules behind S&E forward-test misses and top-of-feed errors (migration 214, Dec 24 2026).
 * The SQL halves live in supabase/migrations/214_*.sql; these cover the TypeScript halves and the
 * TypeScript mirrors of the SQL predicates.
 */
import { isCombinationName, isTargetSymbolCode } from '@/lib/radar/drug-name';
import { codeTokens, matchAssetName, isStampEligible } from '@/lib/radar/partnership';
import { companyAnchorToken, normalizeCompanyName } from '@/lib/entities/normalize';

describe('R1 isCombinationName (mirror of radar_is_combination_named)', () => {
  it.each([
    'LONCASTUXIMAB TESIRINE (ADCT-402) / TRUXIMA (RITUXIMAB) / GEMCITABINE / OXALIPLATIN',
    'HS-20122+Adbrelimab+Platinum-based Chemo',
    'IK-175 + nivolumab',
    'Loncastuximab Tesirine and Durvalumab',
    'Intravesical Gemcitabine with anti-CD40 antibody 2141-V11',
    'PD-L1 inhibitor combined with apatinib',
  ])('%s is a combination', name => expect(isCombinationName(name)).toBe(true));

  it.each([
    'LONCASTUXIMAB TESIRINE',
    'Loncastuximab tesirine 150 µg/Kg',
    'Drug X 5 mg/mL',
    '注射用HS-20122',
    'KJ103 for Injection',
  ])('%s is single-agent', name => expect(isCombinationName(name)).toBe(false));

  it('handles empty input', () => {
    expect(isCombinationName(null)).toBe(false);
    expect(isCombinationName('')).toBe(false);
  });
});

describe('R8 target symbols are not drug codes', () => {
  it.each(['cd40', 'CD-40', 'IL23', 'il-17a', 'CLDN18', 'CXCR4', 'covid19', 'HER2', 'CD123'])('%s is a target symbol', t =>
    expect(isTargetSymbolCode(t)).toBe(true));

  it.each(['CD388', 'CYP-001', 'PD-0332991', 'KJ103', 'MK-3475', 'DNTH103', 'NTLA-2001', 'CD-1234567'])('%s is a drug code', t =>
    expect(isTargetSymbolCode(t)).toBe(false));

  it('codeTokens drops target symbols and keeps codes', () => {
    expect([...codeTokens('Intravesical Gemcitabine with anti-CD40 antibody 2141-V11')]).not.toContain('cd40');
    expect([...codeTokens('CD388 Injection')]).toContain('cd388');
    expect([...codeTokens('Pembrolizumab (MK-3475)')]).toContain('mk3475');
  });

  it('the MSK gemcitabine + anti-CD40 row no longer matches the Ankyra CD40 mAb deal', () => {
    expect(matchAssetName(['Intravesical Gemcitabine with anti-CD40 antibody 2141-V11'], 'CD40 agonist monoclonal antibody')).toBeNull();
    // A real code still matches.
    expect(matchAssetName(['CD388 Injection'], 'CD388')).toBe('code');
    expect(matchAssetName(['KJ103 for Injection'], 'KJ103')).toBe('code');
  });
});

describe('R4 the unpartnered stamp skips programs on the deal ledger', () => {
  const base = { partnershipCheckedAt: null, dealIds: [], licensorDealCount: 0, collaboratorTrialRows: 0, pressMentions: 0 };
  it('no evidence and no ledger link: stamp', () => expect(isStampEligible(base)).toBe(true));
  it('a ledger link sends the row to derivation', () => expect(isStampEligible({ ...base, ledgerLinks: 1 })).toBe(false));
});

describe('R6 company pool anchors on the distinctive word', () => {
  const key = (s: string) => normalizeCompanyName(s);
  it('skips generic words and places', () => {
    expect(companyAnchorToken(key('Shanghai Bao Pharmaceuticals Co., Ltd.'))).toBe('bao');
    expect(companyAnchorToken(key('Abbisko Therapeutics'))).toBe('abbisko');
    // Nothing distinctive left: fall back to the longest token.
    expect(companyAnchorToken(key('Shanghai Pharmaceuticals'))).toBe('pharmaceuticals');
  });
});
