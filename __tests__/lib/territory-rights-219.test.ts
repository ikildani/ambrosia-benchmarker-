/**
 * Migration 219 (rights by territory): structure, and the SQL twin of
 * lib/radar/territory-rights.ts kept in step with the TypeScript.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { TERRITORY_ALIASES, TERRITORY_LEAVES, FILLER_WORDS } from '@/lib/radar/territory-rights';

const sql = readFileSync(join(process.cwd(), 'supabase/migrations/219_radar_territory_rights.sql'), 'utf8');
const refresh = sql.slice(
  sql.indexOf('CREATE OR REPLACE FUNCTION public.radar_refresh_territory_rights()'),
  sql.indexOf('-- ── Per-program view'),
);

describe('migration 219: vocabulary matches lib/radar/territory-rights.ts', () => {
  it('seeds exactly TERRITORY_ALIASES', () => {
    const seed = new Map<string, string>();
    for (const m of sql.matchAll(/^ {2}\('([^']+)', '\{([^}]*)\}'\)/gm)) seed.set(m[1], m[2]);
    const expected = new Map(Object.entries(TERRITORY_ALIASES).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v]));
    expect(seed.size).toBe(expected.size);
    for (const [k, v] of expected) expect([k, seed.get(k)]).toEqual([k, v]);
  });

  it('lists the same leaves in the same order', () => {
    const m = sql.match(/radar_territory_leaves\(\)[\s\S]*?SELECT ARRAY\[([\s\S]*?)\]::text\[\]/);
    expect(m).not.toBeNull();
    const leaves = [...(m![1].matchAll(/'([a-z_]+)'/g))].map(x => x[1]);
    expect(leaves).toEqual([...TERRITORY_LEAVES]);
  });

  it('strips the same filler words', () => {
    const m = sql.match(/'\\m\(([a-z|]+)\)\\M', ' ', 'g'\),\n {2}'\\s\+'/);
    expect(m).not.toBeNull();
    expect(m![1].split('|')).toEqual([...FILLER_WORDS]);
  });

  it('uses the same skip and exclusion keywords as the TypeScript', () => {
    expect(sql).toContain("'\\m(retain|retains|retained|rofr|first refusal|first negotiation|potentially|pending|option for)\\M'");
    expect(sql).toContain("'\\m(excluding|excludes|exclude|except|other than|outside of|outside|ex)\\M'");
  });
});

describe('migration 219: ledger and refresh', () => {
  it('creates the ledger keyed by (program_key, territory) with the status vocabulary', () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.radar_program_territory_rights/);
    expect(sql).toMatch(/PRIMARY KEY \(program_key, territory\)/);
    expect(sql).toMatch(/'licensed_out', 'optioned', 'co_development', 'acquired', 'non_exclusive', 'retained_by_owner', 'unknown'/);
    expect(sql).toMatch(/deal_id\s+uuid NOT NULL REFERENCES public\.deals\(id\) ON DELETE CASCADE/);
  });

  it('enables RLS with a service-role policy on every new table and revokes anon / authenticated', () => {
    for (const t of ['radar_territory_aliases', 'radar_program_territory_rights', 'radar_deal_territory_scope']) {
      expect(sql).toContain(`ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toMatch(new RegExp(`CREATE POLICY "Service role full access ${t}"\\s+ON public\\.${t} FOR ALL TO service_role`));
      expect(sql).toContain(`REVOKE ALL ON public.${t} FROM anon, authenticated;`);
    }
    expect(sql).toMatch(/CREATE OR REPLACE VIEW public\.radar_program_territory_summary\nWITH \(security_invoker = true\)/);
    expect(sql).toContain("EXECUTE format('REVOKE EXECUTE ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f)");
    expect(sql).toContain("'radar_refresh_territory_rights()'");
    expect(sql).not.toMatch(/SECURITY DEFINER/);
  });

  it('only counts canonical, non-synthetic deals that are not rejected or flagged', () => {
    expect(refresh).toMatch(/coalesce\(d\.is_canonical, true\)/);
    expect(refresh).toMatch(/NOT coalesce\(d\.is_synthetic, false\)/);
    expect(refresh).toMatch(/NOT IN \('rejected', 'flagged'\)/);
  });

  it('ranks closed > non-exclusive > returned, verified first, license over acquisition, newest first', () => {
    const order = refresh.slice(refresh.indexOf('ORDER BY c.program_key, c.territory'));
    expect(order.indexOf("WHEN c.status = 'non_exclusive' THEN 1")).toBeGreaterThan(-1);
    expect(order.indexOf("= 'verified' THEN 0")).toBeGreaterThan(order.indexOf("'non_exclusive' THEN 1"));
    expect(order.indexOf("c.status = 'acquired' THEN 1")).toBeGreaterThan(order.indexOf("= 'verified' THEN 0"));
    expect(order.indexOf('c.announced_date DESC NULLS LAST')).toBeGreaterThan(order.indexOf("c.status = 'acquired' THEN 1"));
  });

  it('re-parses only deals whose fingerprint changed', () => {
    expect(refresh).toMatch(/NOT EXISTS \(SELECT 1 FROM public\.radar_deal_territory_scope c WHERE c\.deal_id = e\.id AND c\.fingerprint = e\.fingerprint\)/);
  });

  it('every UPDATE and DELETE has a WHERE clause (pg_safeupdate under PostgREST)', () => {
    const stmts = sql.match(/\b(UPDATE public\.[a-z_]+ [a-z]+\s+SET|DELETE FROM public\.[a-z_]+)[\s\S]*?;/g) ?? [];
    expect(stmts.length).toBeGreaterThanOrEqual(3);
    for (const s of stmts) expect(s).toMatch(/\bWHERE\b/);
  });

  it('takes the owner from the program primary row, not from whichever row carried the deal', () => {
    expect(refresh).toMatch(/LEFT JOIN public\.clinical_assets pa ON pa\.program_key = s\.program_key AND pa\.program_primary/);
    expect(refresh).toMatch(/coalesce\(pa\.company_id, s\.company_id\) AS company_id/);
  });

  it('writes changed rows only', () => {
    expect(refresh).toMatch(/IS DISTINCT FROM\s+\(EXCLUDED\.status/);
    expect(refresh).toMatch(/\(a\.rights_blocked_territories, a\.rights_confidence\) IS DISTINCT FROM \(s\.blocked, s\.confidence\)/);
  });

  it('leaves stream C objects alone', () => {
    const code = sql.replace(/--[^\n]*/g, '');
    expect(code).not.toMatch(/radar_refresh_availability/);
    expect(sql).not.toMatch(/SET\s+ownership_status/);
    expect(sql).not.toMatch(/ALTER TABLE public\.clinical_assets (DROP|ALTER) COLUMN/);
  });

  it('adds the mandate territory column', () => {
    expect(sql).toMatch(/ALTER TABLE public\.radar_user_mandates ADD COLUMN IF NOT EXISTS rights_open_in text\[\] NOT NULL DEFAULT '\{\}'/);
  });
});
