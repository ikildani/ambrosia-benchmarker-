import { checkVerifiable, effectiveStatus, evidenceGaps, isValidEvidence, expiresAt, type VerificationDraft, type EvidenceItem } from '@/lib/radar/buyside/verification';
import { reconcileWithVerification, transitionError } from '@/lib/radar/buyside/shortlist';

const ev = (over: Partial<EvidenceItem> = {}): EvidenceItem => ({
  url: 'https://www.sec.gov/Archives/edgar/data/1/000000000026000001/10q.htm',
  kind: 'sec_filing',
  accessed_at: '2026-12-20',
  quote: 'We retain worldwide rights to ABC-101 outside Greater China.',
  supports: ['owner', 'approval', 'territory:JP'],
  ...over,
});

const draft = (over: Partial<VerificationDraft> = {}): VerificationDraft => ({
  owner_confirmed: 'Example Bio Inc.',
  approval_status: 'pipeline',
  approved_in: [],
  territories_confirmed_open: ['JP'],
  territories_confirmed_held: [],
  evidence: [ev()],
  ...over,
});

describe('evidence items', () => {
  it('accepts a fetchable URL with a quote and date', () => expect(isValidEvidence(ev())).toBe(true));
  it('accepts a deal record by id without a URL', () => {
    expect(isValidEvidence(ev({ url: null, kind: 'deal_record', deal_id: '7f0c6b8e-1d2a-4c55-9a77-0b1e2f3a4b5c' }))).toBe(true);
  });
  it('rejects model knowledge: no URL and not a deal record', () => {
    expect(isValidEvidence(ev({ url: null }))).toBe(false);
    expect(isValidEvidence(ev({ url: 'model knowledge' }))).toBe(false);
    expect(isValidEvidence({ ...ev(), kind: 'model' as never })).toBe(false);
  });
  it('rejects an item with no quote', () => expect(isValidEvidence(ev({ quote: '  ' }))).toBe(false));
  it('rejects an item with no access date', () => expect(isValidEvidence(ev({ accessed_at: '' }))).toBe(false));
});

describe('checkVerifiable', () => {
  it('passes when owner, approval and each territory are cited', () => {
    expect(checkVerifiable(draft())).toEqual({ ok: true, missing: [], gaps: [] });
  });

  it('refuses when a confirmed territory has no cited source', () => {
    const r = checkVerifiable(draft({ territories_confirmed_open: ['JP', 'KR'] }));
    expect(r.ok).toBe(false);
    expect(r.gaps).toEqual(['territory:KR']);
    expect(r.missing).toContain('Cite a source for KR');
  });

  it('refuses when the only evidence for the owner is uncited', () => {
    const r = checkVerifiable(draft({ evidence: [ev({ supports: ['approval', 'territory:JP'] }), ev({ url: null, supports: ['owner'] })] }));
    expect(r.ok).toBe(false);
    expect(r.gaps).toEqual(['owner']);
  });

  it('needs owner, approval and at least one territory', () => {
    const r = checkVerifiable(draft({ owner_confirmed: '', approval_status: null, territories_confirmed_open: [], evidence: [] }));
    expect(r.missing).toEqual(expect.arrayContaining([
      'Confirm the current owner (rights holder)',
      'Confirm the approval status',
      'Confirm at least one territory as open or held',
    ]));
  });

  it('needs where it is approved for an approved product', () => {
    expect(checkVerifiable(draft({ approval_status: 'approved' })).missing).toContain('Name where it is approved');
  });

  it('cites held territories too, and names the holder', () => {
    const r = checkVerifiable(draft({ territories_confirmed_held: [{ territory: 'CN', holder: '' }] }));
    expect(r.gaps).toEqual(['territory:CN']);
    expect(r.missing).toContain('Name the holder of each held territory');
  });

  it('rejects a territory both open and held, and unknown codes', () => {
    const r = checkVerifiable(draft({ territories_confirmed_open: ['JP', 'XX'], territories_confirmed_held: [{ territory: 'JP', holder: 'Partner' }] }));
    expect(r.missing).toEqual(expect.arrayContaining(['Unknown territory code: XX', 'Marked both open and held: JP']));
  });

  it('matches territory tags case-insensitively', () => {
    expect(evidenceGaps(draft({ evidence: [ev({ supports: ['owner', 'approval', 'territory:jp'] })] }))).toEqual([]);
  });
});

describe('effectiveStatus (staleness)', () => {
  const now = new Date('2026-12-24T12:00:00Z');
  const v = { status: 'verified' as const, verified_at: '2026-12-01T00:00:00Z', expires_at: expiresAt(new Date('2026-12-01T00:00:00Z')).toISOString(), linked_deal_ids: ['d1'] };

  it('no row is unverified', () => expect(effectiveStatus(null, [], now).status).toBe('unverified'));
  it('fresh verification stays verified', () => expect(effectiveStatus(v, [{ deal_id: 'd1', created_at: '2026-11-01T00:00:00Z' }], now)).toEqual({ status: 'verified', reason: null }));
  it('expires after 90 days', () => {
    expect(effectiveStatus(v, [], new Date('2027-03-02T00:00:00Z'))).toEqual({ status: 'stale', reason: 'expired' });
  });
  it('goes stale when a new deal is linked after verification', () => {
    expect(effectiveStatus(v, [{ deal_id: 'd2', created_at: '2026-12-10T00:00:00Z' }], now)).toEqual({ status: 'stale', reason: 'new_deal_linked' });
  });
  it('a deal already in the snapshot does not make it stale, even if relinked later', () => {
    expect(effectiveStatus(v, [{ deal_id: 'd1', created_at: '2026-12-10T00:00:00Z' }], now).status).toBe('verified');
  });
  it('rejected stays rejected', () => expect(effectiveStatus({ ...v, status: 'rejected' }, [], now).status).toBe('rejected'));
});

describe('shortlist item transitions', () => {
  it('candidate -> verified needs a current verification', () => {
    expect(transitionError({ from: 'candidate', to: 'verified', verification: 'unverified' })).toMatch(/Verify/);
    expect(transitionError({ from: 'candidate', to: 'verified', verification: 'verified' })).toBeNull();
  });
  it('cannot send on a stale verification', () => {
    expect(transitionError({ from: 'verified', to: 'sent', verification: 'stale' })).toMatch(/stale/);
  });
  it('cannot skip from candidate to sent', () => {
    expect(transitionError({ from: 'candidate', to: 'sent', verification: 'verified' })).toMatch(/Cannot move/);
  });
  it('pass needs a reason; interested does not', () => {
    expect(transitionError({ from: 'sent', to: 'pass', verification: 'verified' })).toMatch(/reason/);
    expect(transitionError({ from: 'sent', to: 'pass', verification: 'verified', reason: 'Already has a CGRP asset' })).toBeNull();
    expect(transitionError({ from: 'sent', to: 'interested', verification: 'stale' })).toBeNull();
  });
  it('reconcile: unsent items follow the verification; sent items keep their history', () => {
    expect(reconcileWithVerification('verified', 'stale')).toBe('candidate');
    expect(reconcileWithVerification('candidate', 'verified')).toBe('verified');
    expect(reconcileWithVerification('sent', 'stale')).toBe('sent');
  });
});
