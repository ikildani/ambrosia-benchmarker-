import { mapCtisRecord, productsFromCtisTitle } from '@/lib/ingestion/registries/ctis';

describe('productsFromCtisTitle (CTIS deferred Phase I products)', () => {
  it('takes development codes from the title', () => {
    expect(productsFromCtisTitle('First-in-human study of OT-A201 in patients with selected hematological malignancies', 'A20101', false)).toEqual(['OT-A201']);
    expect(productsFromCtisTitle('A study to test how well different doses of BI 4060107 are tolerated', '2035-0001', false)).toEqual(['BI-4060107']);
    expect(productsFromCtisTitle('A research study of how safe a new medicine called NNC0519‑0130 is', 'NN9541-8116', false)).toEqual(['NNC0519-0130']);
  });

  it('drops protocol numbers, trial acronyms, glued tokens, mutations and tracers', () => {
    expect(productsFromCtisTitle('A clinical study of MK-2828 in healthy people (MK-2828-002)', 'MK-2828-002', false)).toEqual(['MK-2828']);
    expect(productsFromCtisTitle('AKTive-001: A Phase 1/1b Trial of ALTA2618 in Patients with AKT1 E17K Mutation', '2618-001', false)).toEqual(['ALTA2618']);
    expect(productsFromCtisTitle('MB-CART2019.1 in refractory MS', 'M-2024-424', false)).toEqual([]);
    expect(productsFromCtisTitle('LAMSA2020: a phase II randomized study', null, false)).toEqual([]);
    expect(productsFromCtisTitle('Study of RMC-6291 in KRASG12C mutant solid tumours', null, false)).toEqual(['RMC-6291']);
    expect(productsFromCtisTitle('PET study of changes in [11C]AZ14132516 uptake following administration of AZD7798', null, false)).toEqual(['AZD7798']);
  });

  it('never names a product from an INN alone (probe drugs and comparators read the same)', () => {
    expect(productsFromCtisTitle('Effect of once-weekly petrelintide on energy intake and appetite in people with obesity', 'ZP8396-25170', false)).toEqual([]);
    expect(productsFromCtisTitle('A study of rosuvastatin pharmacokinetics with obefazimod in patients', null, false)).toEqual([]);
    expect(productsFromCtisTitle('Drug-Drug Interaction between Empagliflozin 25 mg Film-Coated Tablets and Alogliptin', null, false)).toEqual([]);
    expect(productsFromCtisTitle('A trial to learn how much budesonide, glycopyrronium, and formoterol fumarate gets into the lungs', null, false)).toEqual([]);
    expect(productsFromCtisTitle('A study in healthy volunteers to find out how long aticaprant stays in the body with rabeprazole', null, false)).toEqual([]);
  });

  it('returns nothing for bioequivalence trials or ambiguous titles', () => {
    expect(productsFromCtisTitle('Bioequivalence of semaglutide AB-123 solution', null, true)).toEqual([]);
    expect(productsFromCtisTitle('AB-101, CD-202 and EF-303 in solid tumours', null, false)).toEqual([]);
  });

  it('mapCtisRecord falls back to the title only when products are deferred', () => {
    const hit = { ctNumber: '2026-525870-20-00', ctTitle: 'A study to assess the safety of ARGX-118 in healthy adults', shortTitle: 'ARGX-118-1-HV-1001', product: '', trialPhase: 'Human Pharmacology (Phase I)- First administration to humans', sponsor: 'Argenx', sponsorType: 'Pharmaceutical company' };
    const rec = mapCtisRecord({ hit, detail: null });
    expect(rec.interventions).toEqual([{ name: 'ARGX-118', type: 'drug', role: 'experimental' }]);
    expect((rec.raw as { intervention_source: string }).intervention_source).toBe('title');
    const withProduct = mapCtisRecord({ hit: { ...hit, product: 'efgartigimod alfa' }, detail: null });
    expect(withProduct.interventions.map(i => i.name)).toEqual(['efgartigimod alfa']);
  });
});

import { pickFamilyCandidate } from '@/lib/ingestion/registries';

describe('pickFamilyCandidate (registry sponsor → corporate family)', () => {
  it('resolves a country affiliate to the family when every exact-key row shares it', () => {
    const rows = [
      { id: 'az', name: 'AstraZeneca', family_id: null },
      { id: 'azab', name: 'AstraZeneca AB', family_id: 'az' },
      { id: 'other', name: 'AstraZeneca Foundation Trust Partners', family_id: null },
    ];
    expect(pickFamilyCandidate('astrazeneca', rows)).toBe('az');
  });
  it('stays unresolved when exact-key rows belong to different families', () => {
    const rows = [
      { id: 'a', name: 'Merck', family_id: null },
      { id: 'b', name: 'Merck KGaA', family_id: null },
      { id: 'c', name: 'Merck GmbH', family_id: 'x' },
    ];
    expect(pickFamilyCandidate('merck', rows)).toBeNull();
  });
  it('ignores merged rows and rows whose key only contains the stripped key', () => {
    const rows = [
      { id: 'a', name: 'Boehringer Ingelheim', family_id: null },
      { id: 'b', name: 'Boehringer Ingelheim Vetmedica', family_id: null },
      { id: 'c', name: 'Boehringer Ingelheim GmbH', family_id: null, merged_into: 'a' },
    ];
    expect(pickFamilyCandidate('boehringer ingelheim', rows)).toBe('a');
  });
});
