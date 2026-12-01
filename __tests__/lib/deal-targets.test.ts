import { normalizeTargetText, extractTargetFromText, sameTarget, normKey } from '@/lib/deals/target-normalize';
import { decideDealTarget, isPlatformLike, chemblGeneSets } from '@/lib/deals/target-fill';
import { TARGET_INDEX as idx } from '@/lib/deals/target-index';
import { buildDemandIndex, buildBuyerDemandFeatures } from '@/lib/radar/backtest/buyer-demand';

describe('normalizeTargetText', () => {
  test('familiar name first, HGNC symbols added', () => {
    expect(normalizeTargetText('HER2', idx)?.display).toBe('HER2 (ERBB2)');
    expect(normalizeTargetText('PD-1', idx)?.genes).toEqual(['PDCD1']);
    expect(normalizeTargetText('GnRH receptor', idx)?.genes).toEqual(['GNRHR']);
    expect(normalizeTargetText('Claudin18.2/CD3', idx)?.genes).toEqual(['CLDN18', 'CD3E']);
  });
  test('keeps text that already names the symbol, and is idempotent', () => {
    expect(normalizeTargetText('CTLA-4', idx)?.display).toBe('CTLA-4');
    expect(normalizeTargetText('IRAK-4', idx)?.display).toBe('IRAK-4');
    const once = normalizeTargetText('TROP2', idx)!.display;
    expect(normalizeTargetText(once, idx)?.display).toBe(once);
  });
  test('ambiguous or unknown names never resolve to an unrelated gene', () => {
    expect(normalizeTargetText('PKR', idx)?.unresolved).toEqual(['PKR']);
    expect(normalizeTargetText('ghrelin receptor', idx)?.genes ?? []).not.toContain('GHRL');
    expect(normalizeTargetText('TF', idx)?.genes).toEqual(['F3']); // tissue factor, not transferrin
    expect(normalizeTargetText('Undisclosed', idx)).toBeNull();
  });
  test('family names stay family-level labels', () => {
    const jak = normalizeTargetText('JAK', idx)!;
    expect(jak.genes).toEqual([]);
    expect(jak.labels).toEqual(['JAK family']);
    expect(sameTarget(jak, normalizeTargetText('JAK1', idx)!)).toBe(true);
  });
  test('normKey spells Greek letters', () => {
    expect(normKey('TNF-α')).toBe('TNFA');
  });
});

describe('extractTargetFromText', () => {
  test('targeting phrases only, strict symbols', () => {
    expect(extractTargetFromText('PRA023 (TL1A antibody)', idx)?.genes).toEqual(['TNFSF15']);
    expect(extractTargetFromText('HTL-0048149 (GPR52 agonist)', idx)?.genes).toEqual(['GPR52']);
    expect(extractTargetFromText('TNB-486 (CD19xCD3 bispecific antibody)', idx)?.genes).toEqual(['CD19', 'CD3E']);
    expect(extractTargetFromText('Imipridone that selectively induces cell death', idx)).toBeNull();
    expect(extractTargetFromText('ADC delivering a tubulin inhibitor payload', idx)).toBeNull(); // payload, not target
  });
  test('two different targets named → nothing', () => {
    expect(extractTargetFromText('anti-PD-1 and anti-LAG3 antibodies', idx)).toBeNull();
  });
});

describe('decideDealTarget', () => {
  const base = { target: null, asset_name: 'X-101', mechanism_of_action: null, programTargets: [], drugProgramTargets: [], chemblGenes: null };
  test('program-only fills are medium (not written); ChEMBL agreement makes them high', () => {
    expect(decideDealTarget({ ...base, programTargets: ['CD19'] }, idx)).toMatchObject({ action: 'fill', confidence: 'medium' });
    expect(decideDealTarget({ ...base, programTargets: ['CD19'], chemblGenes: [['CD19']] }, idx)).toMatchObject({ action: 'fill', confidence: 'high' });
  });
  test('disagreement or an unresolvable linked program → skip', () => {
    expect(decideDealTarget({ ...base, programTargets: ['CD19'], chemblGenes: [['MS4A1']] }, idx).action).toBe('skip');
    expect(decideDealTarget({ ...base, programTargets: ['CD19', 'hepcidin pathway'] }, idx).action).toBe('skip');
  });
  test('platform and multi-product deals get no program target', () => {
    expect(isPlatformLike('Galapagos pipeline and discovery platform including filgotinib')).toBe(true);
    expect(isPlatformLike('KN056/KN069')).toBe(true);
    expect(isPlatformLike('Tafasitamab')).toBe(false);
    expect(decideDealTarget({ ...base, asset_name: 'Royalty financing (BMS-986442, AGEN2373)', programTargets: ['CD137'] }, idx).action).toBe('skip');
  });
  test('existing values normalize, unresolvable ones are kept as is', () => {
    expect(decideDealTarget({ ...base, target: 'HER2' }, idx)).toMatchObject({ action: 'normalize' });
    expect(decideDealTarget({ ...base, target: 'some novel thing' }, idx).action).toBe('keep');
  });
  test('ChEMBL: only single human proteins count', () => {
    const targets = new Map([
      ['T1', { target_chembl_id: 'T1', target_type: 'SINGLE PROTEIN', organism: 'Homo sapiens', genes: ['BTK'] }],
      ['T2', { target_chembl_id: 'T2', target_type: 'PROTEIN COMPLEX', organism: 'Homo sapiens', genes: ['GABRA1', 'GABRB2'] }],
    ]);
    expect(chemblGeneSets('M1', [{ molecule_chembl_id: 'M1', target_chembl_id: 'T1' }], targets, idx)).toEqual([['BTK']]);
    expect(chemblGeneSets('M2', [{ molecule_chembl_id: 'M2', target_chembl_id: 'T2' }], targets, idx)).toBeNull();
  });
});

describe('buyer-demand features (point in time)', () => {
  const index = buildDemandIndex([
    { id: 'a', announced_date: '2022-03-01', target: 'HER2', upfront_usd: 100e6 },
    { id: 'b', announced_date: '2023-06-01', target: 'HER2 (ERBB2)', upfront_usd: 50e6 },
    { id: 'c', announced_date: '2023-12-15', target: 'HER3', upfront_usd: null },
    { id: 'd', announced_date: '2024-02-01', target: 'HER2', upfront_usd: 1e9 }, // after asOf
  ], idx);
  test('counts only deals announced before asOf, by shared gene and family', () => {
    const f = buildBuyerDemandFeatures('HER2', index, idx, new Date('2024-01-01T00:00:00Z'), Math.log1p(3));
    expect(f.bd_target_deals_36m).toBeCloseTo(Math.log1p(2), 5);
    expect(f.bd_target_deals_12m).toBeCloseTo(Math.log1p(1), 5);
    expect(f.bd_target_value_36m).toBeCloseTo(Math.log1p(150), 5);
    expect(f.bd_family_deals_36m).toBeCloseTo(Math.log1p(3), 5); // ERBB family includes HER3
    expect(f.bd_months_since_target_deal).toBeGreaterThan(6);
    expect(f.bd_demand_per_program).toBeCloseTo(Math.log1p(2) - Math.log1p(3), 4);
  });
  test('bispecific programs see deals on either arm; unknown target → null', () => {
    expect(buildBuyerDemandFeatures('HER2 x CD3', index, idx, new Date('2024-01-01T00:00:00Z')).bd_target_deals_36m).toBeCloseTo(Math.log1p(2), 5);
    expect(buildBuyerDemandFeatures(null, index, idx, new Date('2024-01-01T00:00:00Z')).bd_target_deals_36m).toBeNull();
    expect(buildBuyerDemandFeatures('KRAS', index, idx, new Date('2024-01-01T00:00:00Z')).bd_months_since_target_deal).toBe(60);
  });
});
