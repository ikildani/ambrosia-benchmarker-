import { readFileSync } from 'fs';
import { join } from 'path';

const sql = readFileSync(join(process.cwd(), 'supabase/migrations/220_radar_buyside_ready.sql'), 'utf8');
const code = sql.replace(/--[^\n]*/g, '');

describe('migration 220: buy-side ready', () => {
  it('is one transaction', () => {
    expect(code.trim().startsWith('BEGIN;')).toBe(true);
    expect(code.trim().endsWith('COMMIT;')).toBe(true);
  });

  const tables = ['radar_asset_verifications', 'radar_buyer_shortlists', 'radar_buyer_shortlist_items'];
  it.each(tables)('%s: created idempotently with RLS and explicit policies', (t) => {
    expect(code).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${t} \\(`));
    expect(code).toMatch(new RegExp(`ALTER TABLE public\\.${t} ENABLE ROW LEVEL SECURITY`));
    expect(code).toMatch(new RegExp(`CREATE POLICY "Service role full access ${t}"\\s+ON public\\.${t} FOR ALL TO service_role`));
    expect(code).toMatch(new RegExp(`ON public\\.${t} FOR SELECT TO authenticated`));
    expect(code).toMatch(new RegExp(`REVOKE INSERT, UPDATE, DELETE ON [^;]*public\\.${t}[^;]*FROM anon, authenticated`));
  });

  it('has no SECURITY DEFINER functions', () => expect(code).not.toMatch(/SECURITY DEFINER/i));

  it('every UPDATE / DELETE has a WHERE (pg_safeupdate)', () => {
    const stmts = code.match(/\b(?:UPDATE\s+[\w.]+(?:\s+\w+)?\s+SET|DELETE\s+FROM\s+[\w.]+)[^;]*;/gi) ?? [];
    expect(stmts.filter(s => !/\bWHERE\b/i.test(s))).toEqual([]);
  });

  it('a verified row must be complete and cite evidence for every claim (database-enforced)', () => {
    expect(code).toMatch(/CONSTRAINT radar_asset_verifications_verified_complete CHECK \(\s*status <> 'verified' OR \(/);
    expect(code).toMatch(/cardinality\(public\.radar_verification_evidence_gaps\(\s*evidence, owner_confirmed, approval_status, territories_confirmed_open, territories_confirmed_held\)\) = 0/);
    expect(code).toMatch(/verified_by IS NOT NULL/);
  });

  it('evidence must be an http(s) URL or a deal record, with a quote and a date; no model kind', () => {
    const fn = code.slice(code.indexOf('FUNCTION public.radar_verification_evidence_valid'), code.indexOf('FUNCTION public.radar_verification_evidence_gaps'));
    expect(fn).toMatch(/IMMUTABLE/);
    expect(fn).toMatch(/\^https\?:\/\//);
    expect(fn).toMatch(/item->>'kind' = 'deal_record'/);
    expect(fn).toMatch(/length\(btrim\(coalesce\(item->>'quote'/);
    expect(fn).toMatch(/accessed_at/);
    expect(fn).not.toMatch(/'model'/);
  });

  it('expires after 90 days by default and the current view marks stale on expiry or a new linked deal', () => {
    expect(code).toMatch(/expires_at\s+timestamptz NOT NULL DEFAULT \(now\(\) \+ interval '90 days'\)/);
    expect(code).toMatch(/CREATE OR REPLACE VIEW public\.radar_asset_verifications_current\s+WITH \(security_invoker = true\)/);
    expect(code).toMatch(/WHEN v\.expires_at <= now\(\) THEN 'stale'/);
    expect(code).toMatch(/l\.created_at > v\.verified_at\s+AND NOT \(l\.deal_id = ANY \(v\.linked_deal_ids\)\)/);
  });

  it('shortlist items carry the pipeline statuses and their dated guards', () => {
    expect(code).toMatch(/CHECK \(status IN \('candidate', 'verified', 'sent', 'interested', 'pass', 'dropped'\)\)/);
    expect(code).toMatch(/CONSTRAINT radar_buyer_shortlist_items_pass_reason/);
    expect(code).toMatch(/UNIQUE \(shortlist_id, program_key\)/);
  });
});
