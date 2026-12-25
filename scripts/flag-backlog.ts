/**
 * Flagged-backlog resolution, dry run by default (Dec 24 2026).
 *
 * Segments every flagged deal by cause (lib/ingestion/flag-backlog.ts) and shows what the resolution
 * path does to each row. Dry runs write nothing: no deal row, no remediation_log, no spend ledger
 * (the model client here is unguarded but capped by --max-usd).
 *
 *   ENV_FILE=~/ambrosia-benchmarker/.env.local npx -y tsx scripts/flag-backlog.ts
 *       segmentation table + the settled pass (retire synthetic / duplicate rows), no network but Supabase
 *   ... --lookup=8        free primary lookup (issuer wire, twin row, SEC full-text search) on 8 rows per
 *                         lookup segment; no model call
 *   ... --extract=6 --max-usd=2.5
 *                         the full fixer path (fetch, extraction, verbatim-evidence check, keeper match) on
 *                         6 rows per segment, without writing; prints evidence for hand checks
 *   ... --extract=1 --ids=<uuid>,<uuid>   the fixer dry run on named rows only
 *   ... --out=/path/out.json   write every planned outcome
 *
 *   --apply               closes settled rows now and runs the fixer on --max rows (default 20) with
 *                         the production spend guard. Needs the owner's go.
 */
import * as dotenv from 'dotenv';
dotenv.config({ path: process.env.ENV_FILE ?? '.env.local' });
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import Anthropic from '@anthropic-ai/sdk';
import { writeFileSync } from 'fs';
import { fixFlaggedDeals, retireSettledFlags, type KeeperRow, type FixOutcome } from '../lib/ingestion/flag-fixer';
import { lookupPrimaryCandidates } from '../lib/ingestion/primary-lookup';
import { primaryCandidates } from '../lib/ingestion/flag-fixer';
import { segmentOf, spreadSample, SEGMENT_PATH, type BacklogRow, type Segment } from '../lib/ingestion/flag-backlog';

const arg = (k: string) => process.argv.find(a => a.startsWith(`--${k}=`))?.split('=').slice(1).join('=');
const flag = (k: string) => process.argv.includes(`--${k}`);

const COLS = 'id, is_synthetic, duplicate_of, licensor_name, licensee_name, asset_name, deal_type, announced_date, upfront_usd, milestones_total_usd, total_deal_value_usd, phase_at_signing, source_url, press_release_url, source_filing_id, source_type, verification_notes';
const LOOKUP_SEGMENTS: Segment[] = ['C_dup_keeper_unsettled', 'F_uncited_recent', 'G_uncited_reextract_no_source', 'H_uncited_old', 'I_trade_press_cited_old'];
const FIXER_SEGMENTS: Segment[] = ['C_dup_keeper_unsettled', 'D_primary_cited_legacy_matcher', 'E_primary_cited_other', 'F_uncited_recent', 'G_uncited_reextract_no_source', 'H_uncited_old', 'I_trade_press_cited_old'];

async function loadFlagged(db: SupabaseClient): Promise<BacklogRow[]> {
  const out: BacklogRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('deals').select(COLS).eq('verification_status', 'flagged').order('id').range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as BacklogRow[]));
    if (!data || data.length < 1000) return out;
  }
}

async function loadKeepers(db: SupabaseClient, ids: string[]): Promise<Map<string, KeeperRow>> {
  const m = new Map<string, KeeperRow>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db.from('deals').select('id, verification_status, is_synthetic, duplicate_of, source_url, press_release_url, source_filing_id').in('id', ids.slice(i, i + 200));
    if (error) throw new Error(error.message);
    for (const k of (data ?? []) as KeeperRow[]) m.set(k.id, k);
  }
  return m;
}

/** Unguarded client with a hard dollar cap (claude-opus-4-6 list price), so dry runs never touch the ledger. */
function cappedAnthropic(apiKey: string, maxUsd: number): { client: Anthropic; spent: () => number } {
  const real = new Anthropic({ apiKey, timeout: 90_000 });
  let usd = 0;
  const messages = {
    create: async (params: Parameters<Anthropic['messages']['create']>[0]) => {
      if (usd >= maxUsd) throw new Error(`dry-run AI cap $${maxUsd} reached`);
      const r = await real.messages.create(params as Anthropic.MessageCreateParamsNonStreaming);
      usd += (r.usage.input_tokens * 5 + r.usage.output_tokens * 25) / 1e6;
      return r;
    },
  };
  return { client: { messages } as unknown as Anthropic, spent: () => usd };
}

async function main() {
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const apply = flag('apply');
  const rows = await loadFlagged(db);
  const keepers = await loadKeepers(db, [...new Set(rows.map(r => r.duplicate_of).filter((x): x is string => !!x))]);
  const bySeg = new Map<Segment, BacklogRow[]>();
  for (const r of rows) {
    const s = segmentOf(r, r.duplicate_of ? keepers.get(r.duplicate_of) ?? null : null);
    bySeg.set(s, [...(bySeg.get(s) ?? []), r]);
  }

  console.log(`\nFlagged rows: ${rows.length}\n`);
  console.log('| segment | rows | path |\n|---|---:|---|');
  for (const s of Object.keys(SEGMENT_PATH) as Segment[]) console.log(`| ${s} | ${bySeg.get(s)?.length ?? 0} | ${SEGMENT_PATH[s]} |`);

  const report: Record<string, unknown> = { at: new Date().toISOString(), total: rows.length, segments: Object.fromEntries([...bySeg].map(([k, v]) => [k, v.length])) };

  if (apply) {
    const settled = await retireSettledFlags(db, { max: 1000 });
    console.log(`\nAPPLY settled: retired ${settled.retiredDuplicate} duplicates, ${settled.retiredSynthetic} synthetic; errors ${settled.errors.length}`);
    const max = Number(arg('max') ?? 20);
    const res = await fixFlaggedDeals(db, null, process.env.ANTHROPIC_API_KEY!, { maxDeals: max, timeBudgetMs: 20 * 60_000 });
    console.log(`APPLY fixer: attempted ${res.attempted}, fixed ${res.fixed}, duplicates ${res.duplicates}, rejected ${res.rejected}, unresolved ${res.unresolved}, errors ${res.errors.length}`);
    return;
  }

  const settled = await retireSettledFlags(db, { dryRun: true, max: 1000 });
  console.log(`\nSettled pass (dry run): would retire ${settled.retiredDuplicate} as duplicates, ${settled.retiredSynthetic} synthetic; ${settled.left} left for the fixer`);
  report.settled = { retiredDuplicate: settled.retiredDuplicate, retiredSynthetic: settled.retiredSynthetic, left: settled.left };

  const nLookup = Number(arg('lookup') ?? 0);
  if (nLookup > 0) {
    const lookups: Array<Record<string, unknown>> = [];
    console.log(`\nFree primary lookup, ${nLookup} rows per segment (no model call):`);
    for (const s of LOOKUP_SEGMENTS) {
      const sample = spreadSample(bySeg.get(s) ?? [], nLookup);
      let hit = 0;
      for (const r of sample) {
        const l = await lookupPrimaryCandidates(db, r);
        const c = primaryCandidates(l.urls, { licensor: r.licensor_name, licensee: r.licensee_name });
        if (c.length) hit++;
        lookups.push({ segment: s, id: r.id, deal: `${r.licensor_name} -> ${r.licensee_name} ${r.announced_date}`, candidates: c, via: l.via, complete: l.complete });
        console.log(`  ${s} ${r.licensor_name} -> ${r.licensee_name} ${r.announced_date}: ${c.length ? c[0] : 'none'}${l.complete ? '' : ' (lookup incomplete)'}`);
      }
      console.log(`  => ${s}: ${hit}/${sample.length} rows have a primary candidate`);
    }
    report.lookups = lookups;
  }

  const nExtract = Number(arg('extract') ?? 0);
  if (nExtract > 0) {
    const maxUsd = Number(arg('max-usd') ?? 2.5);
    const { client, spent } = cappedAnthropic(process.env.ANTHROPIC_API_KEY!, maxUsd);
    const outcomes: Array<FixOutcome & { segment: Segment; announced: string | null }> = [];
    console.log(`\nFixer dry run, ${nExtract} rows per segment, cap $${maxUsd}:`);
    const only = new Set((arg('ids') ?? '').split(',').filter(Boolean));
    for (const s of FIXER_SEGMENTS) {
      const sample = only.size ? (bySeg.get(s) ?? []).filter(r => only.has(r.id)) : spreadSample(bySeg.get(s) ?? [], nExtract);
      if (!sample.length) continue;
      const res = await fixFlaggedDeals(db, null, 'unused', { ids: sample.map(r => r.id), maxDeals: sample.length, dryRun: true, anthropic: client, timeBudgetMs: 15 * 60_000 });
      for (const o of res.outcomes) {
        const r = sample.find(x => x.id === o.dealId)!;
        outcomes.push({ ...o, segment: s, announced: r.announced_date });
        const detail = o.kind === 'fixed' ? `${o.url} | ${o.diff.join('; ') || 'matched'}` : o.kind === 'duplicate' ? `keeper ${o.keeperId} | ${o.url}` : o.reason;
        console.log(`  [${s}] ${o.kind.toUpperCase()} ${o.label} ${r.announced_date}: ${detail}`);
      }
      for (const e of res.errors) console.log(`  [${s}] ERROR ${e}`);
      console.log(`  => ${s}: fixed ${res.fixed}, duplicate ${res.duplicates}, rejected ${res.rejected}, unresolved ${res.unresolved}; spent so far $${spent().toFixed(2)}`);
    }
    report.outcomes = outcomes;
    report.aiUsd = spent();
  }

  const out = arg('out');
  if (out) { writeFileSync(out, JSON.stringify(report, null, 2)); console.log(`\nwrote ${out}`); }
}

main().catch(e => { console.error(e); process.exit(1); });
