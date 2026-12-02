/**
 * Universe coverage backfill (Search & Evaluation coverage: universe_programs).
 *
 * Three idempotent jobs, each dry-run by default (pass --apply to write):
 *
 *   npx tsx scripts/universe-coverage-backfill.ts ctis-titles [--apply]
 *       CTIS defers the product section of most Phase I trials, so ~2,500 stored CTIS
 *       records have no intervention and never became programs. Re-derives the
 *       investigational product from the public title (productsFromCtisTitle, the same
 *       rule the adapter now applies on every sweep) and re-ingests those records through
 *       ingestRegistryRecords. Only records that gain an intervention are re-ingested.
 *
 *   npx tsx scripts/universe-coverage-backfill.ts registry <id> [--apply] [--hours 6] [--pages 5]
 *       Walks a lawful bulk/api registry backlog (e.g. euctr, jrct) from its shared
 *       radar_sync_cursors row with the same runRegistrySweep the cron uses, a few pages
 *       per call so the cursor is saved often. Pauses during the first 8 minutes of the
 *       cron's dedicated EU CTR hours so the two never walk the same cursor at once.
 *       Dry run fetches and maps one page and writes nothing.
 *
 *   npx tsx scripts/universe-coverage-backfill.ts index [--apply] [--hours 3]
 *       Drains the asset-universe indexer queue (companies whose trials changed after
 *       their last index, radar_companies_to_index order) by calling indexAssetUniverse
 *       back to back. The 3-hourly cron indexed ~100-170 companies per run against a
 *       queue of 5,300 companies with changed trials, so registry trials waited weeks
 *       before they became programs (vercel.json now runs it hourly). Dry run prints the queue size.
 *
 * Env: ENV_FILE (default .env.local). No paid API calls.
 */

import * as dotenv from 'dotenv';
dotenv.config({ path: process.env.ENV_FILE ?? '.env.local' });
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { readFileSync } from 'fs';
import { getRegistryAdapter, ingestRegistryRecords, runRegistrySweep, type RegistryRecord } from '../lib/ingestion/registries';
import { productsFromCtisTitle } from '../lib/ingestion/registries/ctis';
import { makeIntervention } from '../lib/ingestion/registries/shared';
import { indexAssetUniverse } from '../lib/radar/asset-universe';
import { BACKLOG_REGISTRIES } from '../lib/ingestion/registries/schedule';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const flag = (name: string, fallback: number) => {
  const i = argv.indexOf(`--${name}`);
  const n = i >= 0 ? Number(argv[i + 1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

function client(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing (set ENV_FILE)');
  return createClient(url, key, { auth: { persistSession: false } });
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ─── ctis-titles ──────────────────────────────────────────────────────────────

type RegistryTrialRow = Omit<RegistryRecord, 'raw'> & { raw: Record<string, unknown> | null };

async function ctisTitles(supabase: SupabaseClient) {
  const cols =
    'registry, registry_id, secondary_ids, title, sponsor_name, sponsor_type, collaborators, interventions, conditions, phase_raw, phase, status_raw, status, study_type, countries, start_date, primary_completion_date, first_registered, last_updated, source_url, raw';
  const rows: RegistryTrialRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('registry_trials')
      .select(cols)
      .eq('registry', 'ctis')
      .eq('interventions', '[]')
      .order('registry_id')
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as unknown as RegistryTrialRow[]));
    if (!data || data.length < 1000) break;
  }
  const records: RegistryRecord[] = [];
  const bySponsorType: Record<string, number> = {};
  for (const r of rows) {
    const hit = (r.raw?.hit ?? {}) as Record<string, unknown>;
    const shortTitle = typeof hit.shortTitle === 'string' ? hit.shortTitle : null;
    const phaseText = `${r.phase_raw ?? ''} ${typeof hit.trialPhase === 'string' ? hit.trialPhase : ''}`;
    const code = String(r.raw?.phase_code ?? '');
    const names = productsFromCtisTitle(r.title, shortTitle, /bioequivalence/i.test(phaseText) || code === '2' || code === '8');
    if (names.length === 0) continue;
    const interventions = names.map(n => makeIntervention(n, 'drug', 'experimental')).filter((x): x is NonNullable<typeof x> => !!x);
    bySponsorType[r.sponsor_type] = (bySponsorType[r.sponsor_type] ?? 0) + 1;
    records.push({ ...r, interventions, raw: { ...(r.raw ?? {}), intervention_source: 'title' } } as RegistryRecord);
  }
  console.log(`[ctis-titles] ${rows.length} CTIS records without interventions; ${records.length} gain a product from the title`, bySponsorType);
  for (const r of (argv.includes("--all") ? records : records.slice(0, 25))) console.log(`  ${r.registry_id} [${r.sponsor_type}] ${r.sponsor_name} → ${r.interventions.map(i => i.name).join(' + ')}  | ${(r.title ?? '').slice(0, 90)}`);
  if (!APPLY) return;
  const adapter = getRegistryAdapter('ctis');
  const cache = new Map();
  const totals = { stored: 0, mapped: 0, bridged: 0, skipped: 0, errors: 0 };
  for (let i = 0; i < records.length; i += 50) {
    const res = await ingestRegistryRecords(supabase, records.slice(i, i + 50), { adapter, companyCache: cache });
    totals.stored += res.stored;
    totals.mapped += res.mapped;
    totals.bridged += res.bridged;
    totals.skipped += res.skipped;
    totals.errors += res.errors.length;
    if (res.errors.length) console.warn('  errors:', res.errors.slice(0, 3));
  }
  console.log('[ctis-titles] applied', totals);
}

// ─── registry ─────────────────────────────────────────────────────────────────

function inCronWindow(now = new Date()): boolean {
  const hours = new Set(BACKLOG_REGISTRIES.flatMap(b => b.hours));
  return hours.has(now.getUTCHours()) && now.getUTCMinutes() < 8;
}

async function registry(supabase: SupabaseClient, id: string) {
  const adapter = getRegistryAdapter(id);
  if (!adapter) throw new Error(`unknown registry ${id}`);
  if (adapter.capability === 'scrape_required') throw new Error(`${id} is scrape_required; not run from here`);
  if (!APPLY) {
    const { data } = await supabase.from('radar_sync_cursors').select('cursor, state').eq('source', `registry:${adapter.registry}`).maybeSingle();
    const page = await adapter.fetchPage((data?.cursor as string | null) ?? null, {});
    const byType: Record<string, number> = {};
    for (const r of page.records) byType[r.sponsor_type] = (byType[r.sponsor_type] ?? 0) + 1;
    console.log(`[registry ${id}] dry run: cursor ${String(data?.cursor ?? 'null').slice(0, 80)} → ${page.records.length} records`, byType, `next ${String(page.nextCursor).slice(0, 80)} done=${page.done}`);
    for (const r of page.records.slice(0, 10)) console.log(`  ${r.registry_id} [${r.sponsor_type}] ${r.sponsor_name} → ${r.interventions.map(i => i.name).join(' + ')}`);
    return;
  }
  const deadline = Date.now() + flag('hours', 6) * 3_600_000;
  const pages = flag('pages', 5);
  const totals = { calls: 0, pages: 0, fetched: 0, stored: 0, mapped: 0, bridged: 0, skipped: 0, companiesCreated: 0, errors: 0 };
  while (Date.now() < deadline) {
    if (inCronWindow()) {
      await sleep(60_000);
      continue;
    }
    const res = await runRegistrySweep(supabase, adapter, { budgetMs: 200_000, maxPages: pages });
    totals.calls++;
    totals.pages += res.pages;
    totals.fetched += res.fetched;
    totals.stored += res.stored;
    totals.mapped += res.mapped;
    totals.bridged += res.bridged;
    totals.skipped += res.skipped;
    totals.companiesCreated += res.companiesCreated;
    totals.errors += res.errors.length;
    console.log(`[registry ${id}] ${new Date().toISOString()} cursor ${String(res.cursor).slice(0, 60)} +${res.mapped} mapped +${res.bridged} bridged; totals`, JSON.stringify(totals));
    if (res.errors.length) console.warn('  errors:', res.errors.slice(0, 3));
    if (res.done) {
      console.log(`[registry ${id}] walk complete`);
      break;
    }
    if (res.unavailable || (res.pages === 0 && res.errors.length > 0)) {
      console.warn(`[registry ${id}] stopping: ${res.unavailable ?? res.errors[0]}`);
      break;
    }
  }
}

// ─── index ────────────────────────────────────────────────────────────────────

async function drainIndex(supabase: SupabaseClient) {
  if (!APPLY) {
    const { data, error } = await supabase.rpc('radar_companies_to_index', { p_limit: 5 });
    if (error) throw new Error(error.message);
    console.log('[index] dry run: next companies in queue', data);
    return;
  }
  const deadline = Date.now() + flag('hours', 3) * 3_600_000;
  let runs = 0;
  let inserted = 0;
  let updated = 0;
  let companies = 0;
  // --shard k/n: split the head of the queue (--top, default 6000) across n workers by
  // position, each indexing explicit company-id chunks, so workers never overlap.
  const shardArg = argv.includes('--shard') ? argv[argv.indexOf('--shard') + 1] : null;
  if (shardArg) {
    const [k, n] = shardArg.split('/').map(Number);
    const top = flag('top', 6000);
    const queue: string[] = [];
    for (let from = 0; from < top && !argv.includes('--ids-file') && !argv.includes('--ids-table'); from += 1000) {
      // PostgREST caps a response at 1,000 rows; page the set-returning RPC.
      const { data, error } = await supabase.rpc('radar_companies_to_index', { p_limit: top }).range(from, Math.min(from + 999, top - 1));
      if (error) throw new Error(error.message);
      queue.push(...((data ?? []) as Array<{ id: string }>).map(r => r.id));
      if (!data || data.length < 1000) break;
    }
    // --ids-file: index exactly these companies (e.g. those holding registry trials no asset carries).
    const idsFile = argv.includes('--ids-file') ? argv[argv.indexOf('--ids-file') + 1] : null;
    // --ids-table: a scratch table (company_id, total_trials), smallest companies first.
    const idsTable = argv.includes('--ids-table') ? argv[argv.indexOf('--ids-table') + 1] : null;
    const fromTable: string[] = [];
    if (idsTable) {
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase.from(idsTable).select('company_id').order('total_trials').order('company_id').range(from, from + 999);
        if (error) throw new Error(error.message);
        fromTable.push(...((data ?? []) as Array<{ company_id: string }>).map(r => r.company_id));
        if (!data || data.length < 1000) break;
      }
    }
    const source = idsTable ? fromTable : idsFile ? readFileSync(idsFile, 'utf8').split(/\s+/).filter(x => /^[0-9a-f-]{36}$/.test(x)) : queue;
    const ids = source.filter((_, i) => i % n === k);
    console.log(`[index] shard ${k}/${n}: ${ids.length} companies`);
    for (let i = 0; i < ids.length && Date.now() < deadline; i += 150) {
      const chunk = ids.slice(i, i + 150);
      let left = chunk.length;
      for (let pass = 0; pass < 6 && left > 0 && Date.now() < deadline; pass++) {
        // Unprocessed companies sort first (radar_companies_to_index), so limiting the
        // selection to the companies left keeps a retry pass off the ones already stamped.
        const res = await indexAssetUniverse(supabase, { runType: 'backfill', companyIds: chunk, companyLimit: left });
        left -= res.companiesProcessed;
        runs++;
        inserted += res.assetsIndexed;
        updated += res.assetsUpdated;
        companies += res.companiesProcessed;
        console.log(`[index] shard ${k}/${n} chunk ${i / 150 + 1} pass ${pass + 1}: ${res.companiesProcessed} companies, +${res.assetsIndexed} new; totals ${companies} companies, +${inserted} new, ${updated} updated`);
        if (!res.timedOut) break;
      }
    }
    return;
  }
  while (Date.now() < deadline) {
    // The asset-universe cron fires at :30 (hourly after this PR, every third hour before); stay out of its way.
    const now = new Date();
    if (now.getUTCMinutes() >= 26 && now.getUTCMinutes() < 36) {
      await sleep(60_000);
      continue;
    }
    const res = await indexAssetUniverse(supabase, { runType: 'backfill' });
    runs++;
    inserted += res.assetsIndexed;
    updated += res.assetsUpdated;
    companies += res.companiesProcessed;
    console.log(`[index] run ${runs}: ${res.companiesProcessed} companies, +${res.assetsIndexed} new, ${res.assetsUpdated} updated; totals ${companies} companies, +${inserted} new, ${updated} updated`);
    if (res.companiesProcessed === 0 && !res.timedOut) break;
  }
}

async function main() {
  const supabase = client();
  const job = argv[0];
  if (job === 'ctis-titles') return ctisTitles(supabase);
  if (job === 'registry') return registry(supabase, argv[1]);
  if (job === 'index') return drainIndex(supabase);
  console.error('usage: universe-coverage-backfill.ts ctis-titles|registry <id>|index [--apply]');
  process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
