import { readFileSync } from 'fs';
import { join } from 'path';

const sql = readFileSync(join(process.cwd(), 'supabase/migrations/215_deal_party_root_columns.sql'), 'utf8');
const body = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.recompute_deal_dedupe()'));

describe('migration 215: recompute_deal_dedupe reads stored party roots', () => {
  it('adds both roots as STORED generated columns from deal_party_root', () => {
    expect(sql).toMatch(/licensor_root text GENERATED ALWAYS AS \(public\.deal_party_root\(licensor_name\)\) STORED/);
    expect(sql).toMatch(/licensee_root text GENERATED ALWAYS AS \(public\.deal_party_root\(licensee_name\)\) STORED/);
  });

  it('no longer calls deal_party_root per row inside the function', () => {
    expect(body).not.toMatch(/deal_party_root\(/);
    expect(body).toMatch(/licensor_root AS lr/);
    expect(body).toMatch(/licensee_root AS er/);
  });

  it('keeps every UPDATE qualified with WHERE (pg_safeupdate under PostgREST)', () => {
    const updates = body.match(/UPDATE deals d SET[\s\S]*?;/g) ?? [];
    expect(updates).toHaveLength(3);
    for (const u of updates) expect(u).toMatch(/\bWHERE\b/);
  });

  it('keeps the reviewed-duplicate rule and canonical ranking from migration 150', () => {
    expect(body).toMatch(/JOIN deals k ON k\.id = d\.duplicate_of/);
    expect(body).toMatch(/\(duplicate_of IS NULL\) AND row_number\(\) OVER/);
  });
});
