/**
 * Ranking v10 dry run — READ ONLY. Every Supabase call is a select (snapshots, clinical_assets,
 * company_financing_events, company_listings, company_grants, company_relations); nothing is
 * inserted, updated, upserted, deleted or RPC'd.
 *
 * Candidates (all with v6 GAM settings, compared on identical purged rows, 3-month embargo):
 *   v10s   v6 inputs + the four v10 company-signal features (signals-v10.ts: financing from every
 *          dated source, dated exchange listings, all NIH awards; rolled across same-entity rows)
 *   v10m   v6 inputs with monotone constraints from the documented feature signs (FEATURE_SPECS.sign)
 *   v10sm  v10s with the same monotone constraints
 * Protocol (pre-registered): the candidate is picked on the development fold (2023-H2) ONLY. The
 * gate is: beat the v6 recipe on AUC and top-decile lift on every purged fold (2023-H2, 2024-H1,
 * 2024-H2) AND pass the company-cluster bootstrap gate (1,000 resamples) on the official 2025 months.
 *
 *   node --max-old-space-size=7000 -e "require('jiti')(process.cwd()+'/x.js',{alias:{'@':process.cwd()}})('./scripts/radar-ranking-v10-dryrun.ts')"
 *
 * Env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 *   V10_CACHE=<path.json>   reuse / write the loaded rows and signal tables (default: no cache)
 *   V10_SPLITS=dev|official|all|<comma list of fold starts or 'official'>   (default all)
 *   V10_VARIANTS=v10s,v10m,v10sm   (default all three)
 *   V10_OUT=<path.json>     writes the report
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import * as fs from 'fs';
import {
  trainAndEvaluate, purgeLabelOverlap, isFeedTestRow, feedVisibleOwnership,
  V6_GAM_SETTINGS, type LoadedSnapshot,
} from '@/lib/radar/backtest/run';
import { V6_MODEL_FEATURE_NAMES, FEATURE_VERSION, FEATURE_SPECS } from '@/lib/radar/backtest/features';
import { addMonths } from '@/lib/radar/backtest/labels';
import { bootstrapMonthlyDiff, bootstrapGate } from '@/lib/radar/backtest/metrics';
import {
  sameEntityGroups, groupSignals, buildV10SignalFeatures, V10_SIGNAL_FEATURE_NAMES,
  type V10CompanySignals, type V10FinancingRow, type V10ListingRow, type V10GrantRow, type V10Relation,
} from '@/lib/radar/backtest/signals-v10';

const PAGE = 1000;
const DEV_FOLD = '2023-07-01';
const OTHER_FOLDS = ['2024-01-01', '2024-07-01'];

/** Documented signs of the v6 inputs (non-zero only). */
export const V10_MONOTONE: Readonly<Record<string, 1 | -1>> = Object.freeze(Object.fromEntries(
  FEATURE_SPECS.filter(s => s.sign !== 0 && (V6_MODEL_FEATURE_NAMES as readonly string[]).includes(s.name)).map(s => [s.name, s.sign as 1 | -1]),
));

const VARIANTS: Record<string, { names: readonly string[]; settings: typeof V6_GAM_SETTINGS & { monotone?: Record<string, 1 | -1> } }> = {
  v10s: { names: [...V6_MODEL_FEATURE_NAMES, ...V10_SIGNAL_FEATURE_NAMES], settings: { ...V6_GAM_SETTINGS } },
  v10m: { names: [...V6_MODEL_FEATURE_NAMES], settings: { ...V6_GAM_SETTINGS, monotone: { ...V10_MONOTONE } } },
  v10sm: { names: [...V6_MODEL_FEATURE_NAMES, ...V10_SIGNAL_FEATURE_NAMES], settings: { ...V6_GAM_SETTINGS, monotone: { ...V10_MONOTONE } } },
};

interface Cache { rows: LoadedSnapshot[]; financing: V10FinancingRow[]; listings: V10ListingRow[]; grants: V10GrantRow[]; relations: V10Relation[] }

async function readAll<T>(q: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await q(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as T[]));
    if ((data?.length ?? 0) < PAGE) break;
  }
  return out;
}

async function load(sb: SupabaseClient): Promise<Cache> {
  const raw = await readAll<{ asset_id: string; as_of: string; features: Record<string, number | null> | null; label: number; sampling_rate: number | string; company_id: string | null; label_deal_id: string | null; label_deal_date: string | null }>((f, t) =>
    sb.from('radar_score_snapshots').select('asset_id, as_of, features, label, sampling_rate, company_id, label_deal_id, label_deal_date')
      .eq('feature_version', FEATURE_VERSION).order('as_of').order('asset_id').range(f, t));
  const rows: LoadedSnapshot[] = raw.map(r => {
    const rate = Number(r.sampling_rate) || 1;
    return { asset_id: r.asset_id, as_of: r.as_of, features: r.features ?? {}, label: r.label === 1 ? 1 : 0, weight: r.label === 1 ? 1 : 1 / rate, company_id: r.company_id, label_deal_id: r.label_deal_id, label_deal_date: r.label_deal_date };
  });
  const ids = Array.from(new Set(rows.map(r => r.asset_id)));
  const hidden = new Set<string>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb.from('clinical_assets').select('id, ownership_status').in('id', ids.slice(i, i + 200));
    if (error) throw new Error(error.message);
    for (const a of data ?? []) if (!feedVisibleOwnership(a.ownership_status)) hidden.add(a.id);
  }
  for (const r of rows) r.in_feed = !hidden.has(r.asset_id);
  const financing = await readAll<V10FinancingRow>((f, t) => sb.from('company_financing_events').select('company_id, event_type, announced_at').order('id').range(f, t));
  const listings = await readAll<V10ListingRow>((f, t) => sb.from('company_listings').select('company_id, exchange, listed_at, ceased_at').order('id').range(f, t));
  const grants = await readAll<V10GrantRow>((f, t) => sb.from('company_grants').select('company_id, program, awarded_at').order('id').range(f, t));
  const relations = await readAll<V10Relation>((f, t) => sb.from('company_relations').select('company_id, parent_id, relation, status').order('id').range(f, t));
  return { rows, financing, listings, grants, relations };
}

function addV10Features(c: Cache): Record<string, number> {
  const byCompany = new Map<string, V10CompanySignals>();
  const get = (id: string) => { let s = byCompany.get(id); if (!s) { s = { financing: [], listings: [], grants: [] }; byCompany.set(id, s); } return s; };
  for (const e of c.financing) if (e.company_id) get(e.company_id).financing.push(e);
  for (const l of c.listings) if (l.company_id) get(l.company_id).listings.push(l);
  for (const g of c.grants) if (g.company_id) get(g.company_id).grants.push(g);
  const groups = sameEntityGroups(c.relations);
  const memo = new Map<string, V10CompanySignals>();
  const coverage: Record<string, number> = {};
  for (const r of c.rows) {
    if (!r.company_id) { for (const n of V10_SIGNAL_FEATURE_NAMES) r.features[n] = null; continue; }
    let s = memo.get(r.company_id);
    if (!s) { s = groupSignals(r.company_id, groups, byCompany); memo.set(r.company_id, s); }
    Object.assign(r.features, buildV10SignalFeatures(s, new Date(`${r.as_of}T00:00:00Z`)));
  }
  for (const n of V10_SIGNAL_FEATURE_NAMES) {
    coverage[`${n}_nonnull_nonzero`] = c.rows.filter(r => typeof r.features[n] === 'number' && r.features[n] !== 0).length / c.rows.length;
  }
  coverage.stored_months_since_last_financing = c.rows.filter(r => typeof r.features.months_since_last_financing === 'number').length / c.rows.length;
  coverage.v10_months_since_financing = c.rows.filter(r => typeof r.features.v10_months_since_financing === 'number').length / c.rows.length;
  coverage.same_entity_groups = new Set(Array.from(groups.values()).map(g => g[0])).size;
  return coverage;
}

function compare(rows: LoadedSnapshot[], label: string, variants: string[]) {
  const { rows: purged, stats } = purgeLabelOverlap(rows, { embargoMonths: 3 });
  const test = purged.filter(isFeedTestRow);
  const now = new Date();
  const key = (p: { asset_id: string; as_of: string }) => `${p.asset_id}|${p.as_of}`;
  const B = trainAndEvaluate(purged, `${label}.v6_recipe`, now, { featureNames: V6_MODEL_FEATURE_NAMES, settings: V6_GAM_SETTINGS });
  const pB = new Map(B.testPredictions.map(p => [key(p), p.prediction]));
  const out: Record<string, unknown> = { label, purge: stats, test_rows: test.length, test_positives: test.filter(r => r.label === 1).length, test_positive_programs: new Set(test.filter(r => r.label === 1).map(r => r.asset_id)).size, v6: B.monthly };
  for (const name of variants) {
    const v = VARIANTS[name];
    const C = trainAndEvaluate(purged, `${label}.${name}`, now, { featureNames: v.names, settings: v.settings });
    const pC = new Map(C.testPredictions.map(p => [key(p), p.prediction]));
    const boot = bootstrapMonthlyDiff({
      months: test.map(r => r.as_of), labels: test.map(r => r.label), weights: test.map(r => r.weight),
      clusters: test.map(r => r.company_id ?? r.asset_id),
      baseline: test.map(r => pB.get(key(r))!), candidate: test.map(r => pC.get(key(r))!),
    });
    out[name] = { monthly: C.monthly, bootstrap: boot, gate: bootstrapGate(boot), beats_v6: C.monthly.roc_auc > B.monthly.roc_auc && C.monthly.lift_top_decile > B.monthly.lift_top_decile };
    console.error(`${label} ${name}: auc ${C.monthly.roc_auc.toFixed(4)} vs ${B.monthly.roc_auc.toFixed(4)}; lift10 ${C.monthly.lift_top_decile.toFixed(3)} vs ${B.monthly.lift_top_decile.toFixed(3)}`);
  }
  return out;
}

function shiftFold(rows: LoadedSnapshot[], fold: string): LoadedSnapshot[] {
  const shift = Math.round((Date.UTC(2025, 0, 1) - Date.parse(`${fold}T00:00:00Z`)) / (365.25 * 86_400_000 / 12));
  const end = addMonths(fold, 5);
  return rows.filter(r => r.as_of <= end).map(r => ({ ...r, as_of: addMonths(r.as_of, shift) }));
}

async function main() {
  let cache: Cache;
  const path = process.env.V10_CACHE;
  if (path && fs.existsSync(path)) {
    cache = JSON.parse(fs.readFileSync(path, 'utf8')) as Cache;
    console.error(`cache: ${cache.rows.length} rows from ${path}`);
  } else {
    const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
    cache = await load(sb);
    if (path) fs.writeFileSync(path, JSON.stringify(cache));
    console.error(`loaded ${cache.rows.length} rows, ${cache.financing.length} financings, ${cache.listings.length} listings, ${cache.grants.length} grants, ${cache.relations.length} relations`);
  }
  const coverage = addV10Features(cache);
  console.error(`coverage ${JSON.stringify(coverage)}`);
  const variants = (process.env.V10_VARIANTS ?? 'v10s,v10m,v10sm').split(',').filter(v => VARIANTS[v]);
  const spec = process.env.V10_SPLITS ?? 'all';
  const splits = spec === 'dev' ? [DEV_FOLD] : spec === 'all' ? [DEV_FOLD, ...OTHER_FOLDS, 'official'] : spec.split(',');
  const report: Record<string, unknown> = { coverage, monotone: V10_MONOTONE, variants };
  for (const s of splits) {
    report[s === 'official' ? 'official' : `fold_${s}`] = s === 'official' ? compare(cache.rows, 'official', variants) : compare(shiftFold(cache.rows, s), `fold_${s}`, variants);
    if (process.env.V10_OUT) fs.writeFileSync(process.env.V10_OUT, JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
