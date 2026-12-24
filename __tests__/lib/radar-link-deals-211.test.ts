import { readFileSync } from 'fs';
import { join } from 'path';

describe('migration 211: deal links by INN, brand and whole asset name', () => {
  const sql = readFileSync(join(process.cwd(), 'supabase/migrations/211_deal_link_names_and_inns.sql'), 'utf8');
  const fn = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.radar_link_deals()'));

  test('ledger accepts the new link methods and keeps the old ones', () => {
    for (const m of ['program_identifier', 'drug_alias', 'licensee_program', 'unique_identifier', 'deal_created', 'asset_name', 'inn_alias', 'licensor_name']) {
      expect(sql).toMatch(new RegExp(`radar_deal_program_links_method_check[\\s\\S]*'${m}'`));
    }
  });

  test('does not redefine radar_asset_identifiers (program grouping depends on it)', () => {
    expect(sql).not.toMatch(/FUNCTION public\.radar_asset_identifiers/);
  });

  test('word aliases need an external drug identifier and stay family-scoped', () => {
    expect(fn).toMatch(/tmp_dl_walias[\s\S]*dm\.inn IS NOT NULL OR dm\.chembl_id IS NOT NULL OR dm\.unii IS NOT NULL/);
    expect(fn).toMatch(/'inn_alias'[\s\S]*dw\.family_key = dw\.licensor_family/);
    expect(fn).toMatch(/'licensee_program'[\s\S]*wf\.fams <= 5[\s\S]*dw\.family_key = dw\.licensee_family/);
  });

  test('asset-name tier only matches programs of the licensor family', () => {
    expect(fn).toMatch(/tmp_dl_name[\s\S]*coalesce\(fc\.family_id, fc\.id\) = d\.licensor_family/);
  });

  test('only the first tier may add to an already linked deal', () => {
    expect(fn).toContain('WHERE h.tier = 10 OR NOT EXISTS');
    expect(fn).not.toContain('WHERE h.tier = 1 OR');
  });

  test('returns counts for every method', () => {
    for (const k of ['program_identifier', 'drug_alias', 'licensee_program', 'unique_identifier', 'asset_name', 'inn_alias', 'licensor_name', 'programs_created']) {
      expect(fn).toMatch(new RegExp(`RETURN jsonb_build_object\\([\\s\\S]*'${k}'`));
    }
  });
});
