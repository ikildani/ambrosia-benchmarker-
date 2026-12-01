/**
 * Ranking v8 dry run — READ ONLY. Every Supabase call is a select (snapshots, clinical_assets,
 * company_intent_signals deal records); nothing is inserted, updated, upserted, deleted or RPC'd.
 *
 * Compares on identical purged held-out rows (purgeLabelOverlap, 3-month embargo):
 *   B  the v6 recipe (V6_MODEL_FEATURE_NAMES, V6_GAM_SETTINGS)       = the incumbent the gate retrains
 *   C  the v8 candidate (V8_CANDIDATE_FEATURE_NAMES, V8_GAM_SETTINGS) = v6 + competition + activity, recency 12 m
 * with the company-cluster bootstrap gate (bootstrapMonthlyDiff / bootstrapGate, 1,000 resamples).
 * v8 features are added in memory by augmentSnapshots, the same code path the train phase uses.
 *
 * Optional purged rolling-origin folds (V8_FOLDS=2023-07-01,2024-01-01,2024-07-01): each fold's six
 * months become the test window by shifting as_of so the standard split applies (train ends 7
 * months before the fold, 6 calibration months, 3-month embargo, same purge).
 *
 *   node --max-old-space-size=7000 -e "require('jiti')(process.cwd()+'/x.js',{alias:{'@':process.cwd()}})('./scripts/radar-ranking-v8-dryrun.ts')"
 *
 * Env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. V8_OUT=<path.json> writes the report.
 */

import { createClient } from '@supabase/supabase-js';
import * as fs from 'fs';
import {
  trainAndEvaluate, purgeLabelOverlap, isFeedTestRow, feedVisibleOwnership, augmentSnapshots,
  V6_GAM_SETTINGS, V8_GAM_SETTINGS, type LoadedSnapshot,
} from '@/lib/radar/backtest/run';
import { V6_MODEL_FEATURE_NAMES, V8_CANDIDATE_FEATURE_NAMES, FEATURE_VERSION } from '@/lib/radar/backtest/features';
import { addMonths } from '@/lib/radar/backtest/labels';
import { bootstrapMonthlyDiff, bootstrapGate } from '@/lib/radar/backtest/metrics';

const PAGE = 1000;

function compare(rows: LoadedSnapshot[], label: string) {
  const { rows: purged, stats } = purgeLabelOverlap(rows, { embargoMonths: 3 });
  const test = purged.filter(isFeedTestRow);
  const now = new Date();
  const B = trainAndEvaluate(purged, `${label}.v6_recipe`, now, { featureNames: V6_MODEL_FEATURE_NAMES, settings: V6_GAM_SETTINGS });
  const C = trainAndEvaluate(purged, `${label}.v8`, now, { featureNames: V8_CANDIDATE_FEATURE_NAMES, settings: V8_GAM_SETTINGS });
  const key = (p: { asset_id: string; as_of: string }) => `${p.asset_id}|${p.as_of}`;
  const pB = new Map(B.testPredictions.map(p => [key(p), p.prediction]));
  const pC = new Map(C.testPredictions.map(p => [key(p), p.prediction]));
  const boot = bootstrapMonthlyDiff({
    months: test.map(r => r.as_of), labels: test.map(r => r.label), weights: test.map(r => r.weight),
    clusters: test.map(r => r.company_id ?? r.asset_id),
    baseline: test.map(r => pB.get(key(r))!), candidate: test.map(r => pC.get(key(r))!),
  });
  return { label, purge: stats, test_rows: test.length, test_positives: test.filter(r => r.label === 1).length, B: B.monthly, C: C.monthly, bootstrap: boot, gate: bootstrapGate(boot), importance: C.summary.factor_importance };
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
  console.error(`rows ${rows.length}; ${aug.notes.join('; ')}${aug.errors.length ? ` ERRORS ${aug.errors.join('; ')}` : ''}`);

  const report: Record<string, unknown> = { official: compare(rows, 'official') };
  for (const fold of (process.env.V8_FOLDS ?? '').split(',').filter(Boolean)) {
    const shift = Math.round((Date.UTC(2025, 0, 1) - Date.parse(`${fold}T00:00:00Z`)) / (365.25 * 86_400_000 / 12));
    const end = addMonths(fold, 5);
    const shifted = rows.filter(r => r.as_of <= end).map(r => ({ ...r, as_of: addMonths(r.as_of, shift) }));
    report[`fold_${fold}`] = compare(shifted, `fold_${fold}`);
  }
  const out = JSON.stringify(report, null, 2);
  if (process.env.V8_OUT) fs.writeFileSync(process.env.V8_OUT, out);
  console.log(out);
}

main().catch(e => { console.error(e); process.exit(1); });
