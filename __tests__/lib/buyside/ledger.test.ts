import { ledgerEntriesFromRow, isMissingRelation, phaseWindow } from '@/lib/radar/buyside/loader';

describe('territory ledger adapter (migration 219 optional)', () => {
  it('reads the per-program array shape', () => {
    expect(ledgerEntriesFromRow({ program_key: 'k', open_territories: ['jp', 'KR'], held_territories: ['CN'], holder: 'Partner', evidence_url: 'https://x' })).toEqual([
      { territory: 'JP', state: 'open', holder: null, url: 'https://x' },
      { territory: 'KR', state: 'open', holder: null, url: 'https://x' },
      { territory: 'CN', state: 'held', holder: 'Partner', url: 'https://x' },
    ]);
  });
  it('reads the per-territory row shape', () => {
    expect(ledgerEntriesFromRow({ program_key: 'k', territory: 'cn', status: 'licensed', holder_name: 'Partner' })).toEqual([{ territory: 'CN', state: 'held', holder: 'Partner', url: null }]);
    expect(ledgerEntriesFromRow({ program_key: 'k', territory: 'JP', state: 'available' })[0].state).toBe('open');
  });
  it('treats a missing table as absent, not an error', () => {
    expect(isMissingRelation({ code: '42P01' })).toBe(true);
    expect(isMissingRelation({ code: 'PGRST205', message: 'Could not find the table' })).toBe(true);
    expect(isMissingRelation({ code: '23505' })).toBe(false);
  });
  it('phase window', () => {
    expect(phaseWindow('phase_2', 'phase_3')).toEqual(['phase_2', 'phase_2_3', 'phase_3']);
    expect(phaseWindow(null, null)).toBeNull();
  });
});
