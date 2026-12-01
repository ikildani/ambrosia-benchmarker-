/**
 * One-off backfill of NIH awards to companies (migration 206) over every fiscal year, FY 1985 on.
 *
 *   ENV_FILE=~/ambrosia-benchmarker/.env.local npx tsx scripts/backfill-nih-grants.ts            # dry run
 *   ENV_FILE=... npx tsx scripts/backfill-nih-grants.ts --apply                                     # upsert
 *   ... --from 1985 --to 2026                                                                       # year range
 *
 * Network: NIH RePORTER (free, no key), ~1 request/second; each fiscal year's raw awards are cached
 * under OUT_DIR (default ./tmp/nih-grants) so a rerun or the --apply pass after a dry run does not
 * refetch. Dry run writes matches.csv (every proposed row, with whether the company was already
 * covered) for the precision hand check. Upserts are idempotent on (company_id, source, award_id).
 * After --apply the cron's nih_grants_v2 cursor is set past the backfilled years.
 */
import * as dotenv from 'dotenv';
dotenv.config({ path: process.env.ENV_FILE ?? '.env.local' });
import { createClient } from '@supabase/supabase-js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { fetchNihFiscalYear, runNihGrants, NIH_GRANTS_CURSOR, type GrantRow, type NihProgram, type NihProject } from '../lib/ingestion/nih-grants';
import { loadMatchSubjects } from '../lib/ingestion/signal-match';
import { writeSyncCursor } from '../lib/radar/sync-cursor';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const arg = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const now = new Date();
const currentFy = now.getUTCMonth() >= 9 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
const from = Number(arg('--from') ?? 1985);
const to = Number(arg('--to') ?? currentFy);
const programs = arg('--programs') ? new Set(arg('--programs')!.split(',') as NihProgram[]) : undefined;
const OUT = process.env.OUT_DIR ?? './tmp/nih-grants';
mkdirSync(OUT, { recursive: true });

async function cachedYear(fy: number): Promise<NihProject[]> {
  const path = `${OUT}/fy${fy}.json`;
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as NihProject[];
  const projects = await fetchNihFiscalYear(fy);
  writeFileSync(path, JSON.stringify(projects));
  console.log(`  fetched FY${fy}: ${projects.length} awards`);
  return projects;
}

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing');
  const supabase = createClient(url, key, { auth: { persistSession: false } });
  const subjects = await loadMatchSubjects(supabase);
  const byId = new Map(subjects.map(s => [s.id, s]));
  console.log(`${subjects.length} match subjects; FY${from}-FY${to}; ${apply ? 'APPLY' : 'dry run'}`);

  const covered = new Set<string>();
  for (let after = '00000000-0000-0000-0000-000000000000'; ;) {
    const { data, error } = await supabase.from('company_grants').select('company_id').gt('company_id', after).order('company_id').limit(1000);
    if (error) throw new Error(error.message);
    if (!data?.length) break;
    data.forEach(d => covered.add(d.company_id as string));
    after = data[data.length - 1].company_id as string;
  }

  const all: GrantRow[] = [];
  const years: number[] = [];
  for (let y = from; y <= to; y++) years.push(y);
  // Fetch year by year so the cache fills even when a later year fails.
  for (const fy of years) {
    const r = await runNihGrants(supabase, {
      dryRun: !apply, years: [fy], fetchYear: cachedYear, subjects, now, timeBudgetMs: 3_600_000, programs,
      onRows: rows => all.push(...rows),
    });
    if (r.errors.length) console.log(`  FY${fy} errors: ${r.errors.join('; ')}`);
    console.log(`FY${fy}: ${r.projects} awards -> ${r.rows} rows, ${r.companies} companies (multi-state skipped ${r.skippedMultiState}, country skipped ${r.skippedCountry})${apply ? `, written ${r.written}` : ''}`);
  }

  const companies = new Set(all.map(r => r.company_id));
  const fresh = new Set([...companies].filter(id => !covered.has(id)));
  const byProgram: Record<string, number> = {};
  for (const r of all) byProgram[r.program] = (byProgram[r.program] ?? 0) + 1;
  console.log(`\nrows ${all.length}; companies ${companies.size}; companies without a grant row before ${fresh.size}; by program ${JSON.stringify(byProgram)}`);

  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const firstPerCompany = new Map<string, GrantRow>();
  for (const r of all) if (!firstPerCompany.has(r.company_id)) firstPerCompany.set(r.company_id, r);
  writeFileSync(`${OUT}/matches.csv`, [
    'company_id,company,company_country,org_name,org_state,program,project_num,fiscal_year,new_company,source_url',
    ...[...firstPerCompany.values()].map(r => [r.company_id, byId.get(r.company_id)?.name, byId.get(r.company_id)?.country, r.org_name, r.org_state,
      r.program, r.project_num, r.fiscal_year, fresh.has(r.company_id), r.source_url].map(esc).join(',')),
  ].join('\n'));
  console.log(`wrote ${OUT}/matches.csv`);

  if (apply && !programs) {
    await writeSyncCursor(supabase, NIH_GRANTS_CURSOR, String(to), { nextYear: to + 1, lastRunAt: now.toISOString(), backfill: `FY${from}-FY${to}` });
    console.log(`cursor ${NIH_GRANTS_CURSOR} -> nextYear ${to + 1}`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
