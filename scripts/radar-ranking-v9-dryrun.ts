/**
 * Ranking v9 dry run (buyer demand) — READ ONLY. Every Supabase call is a select (snapshots, clinical_assets,
 * company_intent_signals deal records); nothing is inserted, updated, upserted, deleted or RPC'd.
 *
 * Compares on identical purged held-out rows (purgeLabelOverlap, 3-month embargo), v6 settings for all:
 *   B    the v6 recipe (V6_MODEL_FEATURE_NAMES)
 *   v9a  v6 + target-level buyer demand (buyer-demand.ts, deals.target normalized with the HGNC index)
 *   v9b  v9a + v8 competition features + demand per competing program
 * Gate (Dec 2026): a candidate must beat v6 on AUC and top-decile lift on every purged fold
 * (2023-H2, 2024-H1, 2024-H2) AND pass the bootstrap gate on the official 2025 months.
 * with the company-cluster bootstrap gate (bootstrapMonthlyDiff / bootstrapGate, 1,000 resamples).
 * v8 features are added in memory by augmentSnapshots, the same code path the train phase uses.
 *
 * Optional purged rolling-origin folds (V9_FOLDS=2023-07-01,2024-01-01,2024-07-01): each fold's six
 * months become the test window by shifting as_of so the standard split applies (train ends 7
 * months before the fold, 6 calibration months, 3-month embargo, same purge).
 *
 *   node --max-old-space-size=7000 -e "require('jiti')(process.cwd()+'/x.js',{alias:{'@':process.cwd()}})('./scripts/radar-ranking-v9-dryrun.ts')"
 *
 * Env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. V9_OUT=<path.json> writes the report.
 */

import { createClient } from '@supabase/supabase-js';
import * as fs from 'fs';
import {
  trainAndEvaluate, purgeLabelOverlap, isFeedTestRow, feedVisibleOwnership, augmentSnapshots,
  V6_GAM_SETTINGS, type LoadedSnapshot,
} from '@/lib/radar/backtest/run';
import { V6_MODEL_FEATURE_NAMES, V8_CANDIDATE_FEATURE_NAMES, COMPETITION_FEATURE_NAMES, FEATURE_VERSION } from '@/lib/radar/backtest/features';
import { fetchDemandIndex, buildBuyerDemandFeatures, BUYER_DEMAND_FEATURE_NAMES } from '@/lib/radar/backtest/buyer-demand';
import { TARGET_INDEX } from '@/lib/deals/target-index';
import { addMonths } from '@/lib/radar/backtest/labels';
import { bootstrapMonthlyDiff, bootstrapGate } from '@/lib/radar/backtest/metrics';

const PAGE = 1000;

const BD_A = BUYER_DEMAND_FEATURE_NAMES.filter(n => n !== 'bd_demand_per_program');
const VARIANTS: Record<string, string[]> = {
  v9a: [...V6_MODEL_FEATURE_NAMES, ...BD_A],
  v9b: [...V6_MODEL_FEATURE_NAMES, ...BUYER_DEMAND_FEATURE_NAMES, ...COMPETITION_FEATURE_NAMES],
};

function compare(rows: LoadedSnapshot[], label: string) {
  const { rows: purged, stats } = purgeLabelOverlap(rows, { embargoMonths: 3 });
  const test = purged.filter(isFeedTestRow);
  const now = new Date();
  const key = (p: { asset_id: string; as_of: string }) => `${p.asset_id}|${p.as_of}`;
  const B = trainAndEvaluate(purged, `${label}.v6_recipe`, now, { featureNames: V6_MODEL_FEATURE_NAMES, settings: V6_GAM_SETTINGS });
  const pB = new Map(B.testPredictions.map(p => [key(p), p.prediction]));
  const out: Record<string, unknown> = { label, purge: stats, test_rows: test.length, test_positives: test.filter(r => r.label === 1).length, v6: B.monthly };
  for (const [name, names] of Object.entries(VARIANTS)) {
    const C = trainAndEvaluate(purged, `${label}.${name}`, now, { featureNames: names, settings: V6_GAM_SETTINGS });
    const pC = new Map(C.testPredictions.map(p => [key(p), p.prediction]));
    const boot = bootstrapMonthlyDiff({
      months: test.map(r => r.as_of), labels: test.map(r => r.label), weights: test.map(r => r.weight),
      clusters: test.map(r => r.company_id ?? r.asset_id),
      baseline: test.map(r => pB.get(key(r))!), candidate: test.map(r => pC.get(key(r))!),
    });
    out[name] = { monthly: C.monthly, bootstrap: boot, gate: bootstrapGate(boot), beats_v6: C.monthly.roc_auc > B.monthly.roc_auc && C.monthly.lift_top_decile > B.monthly.lift_top_decile };
  }
  return out;
}

async function main() {
  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const rows: LoadedSnapshot[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sb.from('radar_score_snapshots')
      .select('asset_id, as_of, features, label, sampling_rate, company_id, label_deal_id, label_deal_date')
      .eq('feature_version', FEATURE_VERSION).order('as_of').order('asset_id').range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) {
      const rate = Number(r.sampling_rate) || 1;
      rows.push({ asset_id: r.asset_id, as_of: r.as_of, features: r.features ?? {}, label: r.label === 1 ? 1 : 0, weight: r.label === 1 ? 1 : 1 / rate, company_id: r.company_id, label_deal_id: r.label_deal_id, label_deal_date: r.label_deal_date });
    }
    if ((data?.length ?? 0) < PAGE) break;
  }
  const ids = Array.from(new Set(rows.map(r => r.asset_id)));
  const hidden = new Set<string>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb.from('clinical_assets').select('id, ownership_status').in('id', ids.slice(i, i + 200));
    if (error) throw new Error(error.message);
    for (const a of data ?? []) if (!feedVisibleOwnership(a.ownership_status)) hidden.add(a.id);
  }
  for (const r of rows) r.in_feed = !hidden.has(r.asset_id);
  const aug = await augmentSnapshots(sb, rows, V8_CANDIDATE_FEATURE_NAMES);
  // Buyer demand at each row's as_of from today's normalized deals ledger (announced before as_of only).
  const demand = await fetchDemandIndex(sb, TARGET_INDEX);
  if (demand.error) throw new Error(`demand index: ${demand.error}`);
  const targets = new Map<string, string | null>();
  const ids = Array.from(new Set(rows.map(r => r.asset_id)));
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb.from('clinical_assets').select('id, target').in('id', ids.slice(i, i + 200));
    if (error) throw new Error(error.message);
    for (const a of data ?? []) targets.set(a.id, a.target);
  }
  for (const r of rows) Object.assign(r.features, buildBuyerDemandFeatures(targets.get(r.asset_id) ?? null, demand.index, TARGET_INDEX, new Date(`${r.as_of}T00:00:00Z`), r.features.comp_target_programs as number | null));
  console.error(`demand index ${demand.index?.deals ?? 0} deals`);
  console.error(`rows ${rows.length}; ${aug.notes.join('; ')}${aug.errors.length ? ` ERRORS ${aug.errors.join('; ')}` : ''}`);

  const report: Record<string, unknown> = { official: compare(rows, 'official') };
  for (const fold of (process.env.V9_FOLDS ?? '').split(',').filter(Boolean)) {
    const shift = Math.round((Date.UTC(2025, 0, 1) - Date.parse(`${fold}T00:00:00Z`)) / (365.25 * 86_400_000 / 12));
    const end = addMonths(fold, 5);
    const shifted = rows.filter(r => r.as_of <= end).map(r => ({ ...r, as_of: addMonths(r.as_of, shift) }));
    report[`fold_${fold}`] = compare(shifted, `fold_${fold}`);
  }
  const out = JSON.stringify(report, null, 2);
  if (process.env.V9_OUT) fs.writeFileSync(process.env.V9_OUT, out);
  console.log(out);
}

main().catch(e => { console.error(e); process.exit(1); });
