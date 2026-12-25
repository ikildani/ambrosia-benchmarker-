import { ledgerEntriesFromRow, isMissingRelation, phaseWindow } from '@/lib/radar/buyside/loader';
import { resolveTerritoryRights } from '@/lib/radar/buyside/rights';
import { BUYSIDE_TERRITORIES } from '@/lib/radar/buyside/territories';

describe('territory ledger adapter (migration 219 optional)', () => {
  const row = (territory: string, status: string) => ledgerEntriesFromRow({ program_key: 'k', territory, status, holder_name: 'Partner', source_url: 'https://x' });
  it.each(['licensed_out', 'optioned', 'co_development', 'acquired'])('reads %s as held under the buyer territory code', status => {
    expect(row('japan', status)).toEqual([{ territory: 'JP', state: 'held', holder: 'Partner', url: 'https://x' }]);
  });
  it('maps every buyer territory from at least one whole ledger territory', () => {
    const leaves = ['us', 'canada', 'mexico', 'brazil', 'latam', 'eu', 'uk', 'switzerland', 'europe_other', 'russia_cis', 'turkey', 'israel', 'gcc', 'mena', 'africa', 'japan', 'china', 'hong_kong_macau', 'taiwan', 'south_korea', 'asean', 'india', 'asia_other', 'australia_nz'];
    const held = new Set(leaves.flatMap(l => row(l, 'licensed_out')).filter(e => e.state === 'held').map(e => e.territory));
    expect([...held].sort()).toEqual(BUYSIDE_TERRITORIES.map(t => t.code).sort());
  });
  it('partial, non-exclusive or unstated scope is never called open', () => {
    const resolve = (ledger: ReturnType<typeof row>, territory = 'CN') => resolveTerritoryRights({ territory, verification: null, ledger, deals: [], engine_rights: ['global'] }).state;
    expect(resolve([])).toBe('open');
    expect(resolve(row('taiwan', 'licensed_out'))).toBe('unknown');
    expect(resolve([...row('taiwan', 'licensed_out'), ...row('china', 'optioned')])).toBe('held');
    expect(resolve(row('china', 'non_exclusive'))).toBe('unknown');
    expect(resolve(row('unknown_scope', 'licensed_out'), 'JP')).toBe('unknown');
    expect(resolve(row('china', 'retained_by_owner'))).toBe('open');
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
