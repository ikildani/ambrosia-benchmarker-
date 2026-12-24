import { readFileSync } from 'fs';
import { join } from 'path';

const sql = readFileSync(join(__dirname, '../../supabase/migrations/217_scorecard_audit_source.sql'), 'utf8');

describe('migration 217: scorecard audits count evidence-checked reviews only', () => {
  it('adds the reviewer filter to the audits CTE', () => {
    expect(sql).toContain("AND reviewer LIKE 'claude-review%'");
  });
  it('fails loudly when the expected text is missing and is idempotent', () => {
    expect(sql).toMatch(/RAISE EXCEPTION '217: audits filter text not found/);
    expect(sql).toMatch(/217 already applied/);
  });
});
