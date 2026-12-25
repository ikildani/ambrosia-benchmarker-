import { assembleBuyerView, documentDate, programName, noDashes, programLetter, usDate, type BuyerAssetInput } from '@/lib/radar/buyside/buyer-view';
import { bannedPhrasesIn, renderAssetBriefHtml, renderShortlistHtml, PRELIMINARY_LABEL } from '@/lib/radar/buyside/buyer-html';
import { buildDeterministicDraft, sanitizeModelDraft, UNCITED_LABEL, type EvidenceCandidate } from '@/lib/radar/buyside/rights-draft';

const asset = {
  id: '11111111-1111-4111-8111-111111111111', program_key: 'c1:d1', asset_name: 'ABC-101', display_name: 'ABC-101 — anti-CLDN18.2 ADC',
  company_id: 'c1', company_name: 'Example Bio', therapeutic_area: 'oncology', indication_specific: 'gastric_cancer', modality: 'adc',
  moa_short: 'CLDN18.2-directed ADC', phase: 'phase_2', lead_nct_id: 'NCT01234567', trial_count: 3, last_update_date: '2026-11-02',
  originator_region: 'south_korea', owner_type: 'industry', rights_available: ['us', 'japan', 'eu', 'row'],
};
const input = (over: Partial<BuyerAssetInput> = {}): BuyerAssetInput => ({
  asset, company: { name: 'Example Bio', company_type: 'mid_biotech' }, verification: null, ledger: null,
  deals: [{ id: 'd', licensee_name: 'China Partner', licensor_name: 'Example Bio', territory: 'Greater China', territories_included: null, announced_date: '2025-03-01', deal_type: 'license', source_url: 'https://www.prnewswire.com/x' }],
  readiness: { score: 60, band: 'high', factors: [
    { key: 'regional', label: 'Licenses by region', points: 12, max: 25, detail: '1 regional license on record', sources: [{ label: 'X to China Partner', url: 'https://www.prnewswire.com/x', date: '2025-03-01' }] },
    { key: 'intent', label: 'Partnering intent', points: 5, max: 15, detail: 'Strategic review', sources: [] },
  ] },
  ...over,
});
const verified = {
  status: 'verified' as const, verified_at: '2026-12-20T15:00:00Z', expires_at: '2027-03-20T15:00:00Z', owner_confirmed: 'Example Bio Co., Ltd.',
  approval_status: 'pipeline', approved_in: [], territories_confirmed_open: ['JP'], territories_confirmed_held: [{ territory: 'CN', holder: 'China Partner' }],
  evidence: [{ url: 'https://dart.fss.or.kr/report', kind: 'sec_filing' as const, accessed_at: '2026-12-20', quote: 'The Company holds global rights excluding Greater China.', supports: ['owner', 'approval', 'territory:JP', 'territory:CN'], title: 'Q3 2026 quarterly report' }],
};
const opts = { buyerTerritory: 'JP', asOf: '2026-12-24' };

describe('buyer view', () => {
  it('every fact has a source and a date; dashes are removed', () => {
    const v = assembleBuyerView(input(), opts);
    expect(v.facts.length).toBeGreaterThan(2);
    for (const f of v.facts) { expect(f.source).not.toBeNull(); expect(f.date).toBeTruthy(); }
    expect(v.title).toBe('ABC-101, anti-CLDN18.2 ADC');
  });
  it('unverified: buyer territory reads "to be confirmed", deal-backed holds are shown with their source', () => {
    const v = assembleBuyerView(input(), opts);
    const jp = v.rights.find(r => r.territory === 'JP')!;
    expect(jp.state).toBe('unknown');
    expect(jp.label).toMatch(/confirmed with the owner/);
    const cn = v.rights.find(r => r.territory === 'CN')!;
    expect(cn.state).toBe('held');
    expect(cn.source).not.toBeNull();
  });
  it('verified: territory and owner come from the verification with its citation', () => {
    const v = assembleBuyerView(input({ verification: verified }), opts);
    expect(v.rights.find(r => r.territory === 'JP')).toMatchObject({ state: 'open', verified: true, label: 'Available (verified)' });
    expect(v.facts.find(f => f.label === 'Rights holder')?.value).toBe('Example Bio Co., Ltd.');
    expect(v.sources.some(s => s.url === 'https://dart.fss.or.kr/report')).toBe(true);
  });
  it('anonymized: no names, no partner, Program A', () => {
    const v = assembleBuyerView(input({ verification: verified }), { ...opts, anonymize: true, index: 0 });
    expect(v.title).toBe('Program A');
    expect(JSON.stringify({ ...v, sources: [] })).not.toMatch(/Example Bio|China Partner|ABC-101/);
  });
  it('never prints our inferences about an owner, even when they carry a source', () => {
    const src = [{ label: 'Filing', url: 'https://www.sec.gov/x', date: '2026-11-01' }];
    const factors = (['cash', 'financing', 'intent', 'asia', 'owner', 'engine'] as const).map(key => ({ key, label: key, points: 5, max: 10, detail: 'inference', sources: src }));
    expect(assembleBuyerView(input({ readiness: { score: 60, band: 'high', factors } }), opts).momentum).toEqual([]);
  });
  it('cleans names and acronyms, and dates documents in New York time', () => {
    expect(programName('luveltamab TAZEVIBULIN')).toBe('Luveltamab tazevibulin');
    expect(programName('HMPL-523')).toBe('HMPL-523');
    const v = assembleBuyerView(input({ asset: { ...asset, indication_specific: 'Cll' } }), opts);
    expect(v.facts.find(f => f.label === 'Indication')?.value).toBe('CLL');
    expect(v.facts.find(f => f.label === 'Modality')?.value).toBe('ADC');
    expect(documentDate(new Date('2026-12-25T00:09:00Z'))).toBe('2026-12-24');
  });
  it('drops momentum without a source', () => {
    const v = assembleBuyerView(input(), opts);
    expect(v.momentum.map(m => m.text)).toEqual(['Licenses by region: 1 regional license on record']);
  });
});

describe('buyer HTML', () => {
  const unv = assembleBuyerView(input(), opts);
  const ver = assembleBuyerView(input({ verification: verified }), opts);

  it('asset brief passes the house-style check and stamps the verification date', () => {
    const html = renderAssetBriefHtml(ver, { asOf: '2026-12-24', buyerTerritory: 'JP' });
    expect(bannedPhrasesIn(html)).toEqual([]);
    expect(html).toContain('Rights verified December 20, 2026');
    expect(html).not.toContain(PRELIMINARY_LABEL);
    expect(html).toMatch(/break-inside:avoid/);
    expect(html).toMatch(/size:letter/);
  });
  it('unverified asset brief is clearly preliminary', () => {
    const html = renderAssetBriefHtml(unv, { asOf: '2026-12-24', buyerTerritory: 'JP' });
    expect(html).toContain(PRELIMINARY_LABEL);
    expect(bannedPhrasesIn(html)).toEqual([]);
  });
  it('shortlist: verified-only render has no preview banner; preview render says so on every page', () => {
    const clean = renderShortlistHtml([ver], { asOf: '2026-12-24', buyerTerritory: 'JP', criteria: ['Oncology'], withheld: 2 });
    expect(clean).not.toMatch(/Do not send/);
    expect(clean).toMatch(/2 further programs met the brief/);
    expect(bannedPhrasesIn(clean)).toEqual([]);
    const preview = renderShortlistHtml([ver, unv], { asOf: '2026-12-24', buyerTerritory: 'JP', criteria: [], preview: true });
    expect(preview).toMatch(/Do not send/);
    expect(preview).toMatch(/Not for distribution/);
    expect(preview).toContain(PRELIMINARY_LABEL);
  });
  it('the banned-phrase check catches house-rule breaks', () => {
    expect(bannedPhrasesIn('<p>Prepared for Acme</p>')).toEqual(['prepared for']);
    expect(bannedPhrasesIn('<p>Confidential programme — licence</p>').length).toBe(4);
    expect(bannedPhrasesIn('<p>Monthly fee applies</p>').length).toBeGreaterThan(0);
  });
  it('helpers', () => {
    expect(usDate('2026-12-24')).toBe('December 24, 2026');
    expect(programLetter(0)).toBe('Program A');
    expect(programLetter(27)).toBe('Program AB');
    expect(noDashes('A — B – C')).toBe('A, B, C');
  });
});

describe('rights-check draft', () => {
  const evidence: EvidenceCandidate[] = [
    { id: 'E1', kind: 'deal_record', url: 'https://www.prnewswire.com/x', deal_id: 'd', accessed_at: '2025-03-01', quote: 'Example Bio grants China Partner exclusive rights in Greater China', verbatim: true, title: 'License', hints: ['owner', 'territory'], deal: { territory: 'Greater China', territories_included: null, licensee_name: 'China Partner', deal_type: 'license' } },
    { id: 'E2', kind: 'registry', url: 'https://clinicaltrials.gov/study/NCT01234567', deal_id: null, accessed_at: '2026-11-02', quote: 'Sponsor: Example Bio. Phase: phase_2.', verbatim: true, title: 'Registry', hints: ['owner'] },
  ];
  it('deterministic draft cites deals for held territories and leaves the rest unknown', () => {
    const d = buildDeterministicDraft(asset, evidence, ['JP', 'CN']);
    expect(d.owner).toMatchObject({ value: 'Example Bio', cites: ['E1', 'E2'], label: 'cited' });
    expect(d.territories).toEqual([
      expect.objectContaining({ code: 'JP', value: 'unknown' }),
      expect.objectContaining({ code: 'CN', value: 'held', holder: 'China Partner', cites: ['E1'] }),
    ]);
  });
  it('approved per engine fields only is labeled uncited', () => {
    const d = buildDeterministicDraft({ ...asset, phase: 'phase_4', fda_approval_date: '2020-01-01' }, evidence, ['JP']);
    expect(d.approval.label).toBe(UNCITED_LABEL);
    expect(d.uncited).toContain('Approval: approved_some');
  });
  it('model draft: invented citations are dropped and the claim is labeled uncited', () => {
    const base = buildDeterministicDraft(asset, evidence, ['JP', 'CN']);
    const reply = JSON.stringify({
      owner: { value: 'Example Bio', cites: ['E2', 'E9'] },
      approval: { value: 'pipeline', approved_in: [], cites: [] },
      territories: [
        { code: 'JP', state: 'open', holder: null, cites: ['E7'] },
        { code: 'CN', state: 'held', holder: 'China Partner', cites: ['E1'] },
        { code: 'US', state: 'open', holder: null, cites: ['E2'] },
      ],
      notes: 'ok',
    });
    const d = sanitizeModelDraft(`Here you go: ${reply}`, evidence, ['JP', 'CN'], base);
    expect(d.owner.cites).toEqual(['E2']);
    expect(d.approval.label).toBe(UNCITED_LABEL);
    expect(d.territories.find(t => t.code === 'JP')).toMatchObject({ value: 'open', cites: [], label: UNCITED_LABEL });
    expect(d.territories.find(t => t.code === 'CN')).toMatchObject({ label: 'cited', cites: ['E1'] });
    expect(d.territories.some(t => t.code === 'US')).toBe(false);
    expect(d.uncited).toEqual(['Approval: pipeline', 'JP: open']);
  });
  it('unreadable model output falls back to the evidence-only draft', () => {
    const base = buildDeterministicDraft(asset, evidence, ['JP']);
    expect(sanitizeModelDraft('sorry', evidence, ['JP'], base).notes).toMatch(/could not be read/);
  });
});
