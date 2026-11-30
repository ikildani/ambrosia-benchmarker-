/**
 * Ranking v7 dry run — READ ONLY. Every Supabase call below is a .select(); nothing is
 * inserted, updated, upserted, deleted or called by RPC.
 *
 * Loads the stored v5.0 backtest snapshots, adds the v7 activity features in memory (same pure
 * builder the snapshot phase uses: buildActivityFeatures), and compares on identical held-out rows:
 *   A  v6 recipe, unpurged (reproduces the stored v6 backtest)
 *   B  v6 recipe, purged (purgeLabelOverlap)
 *   C  v7 = v6 features + activity features, purged
 * with a company-cluster bootstrap of C − B (bootstrapMonthlyDiff, 1,000 resamples).
 *
 *   node -e "require('jiti')(process.cwd()+'/x.js',{alias:{'@':process.cwd()}})('./scripts/radar-ranking-v7-dryrun.ts')"
 *
 * Env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (read only use). Optional
 * V7_CACHE=<path.json> caches the loaded rows between runs; V7_OUT=<path.json> writes the report.
 */

import { createClient } from '@supabase/supabase-js';
import * as fs from 'fs';
import {
  trainAndEvaluate, purgeLabelOverlap, feedVisibleOwnership, isFeedTestRow, type LoadedSnapshot,
} from '@/lib/radar/backtest/run';
import { MODEL_FEATURE_NAMES, ACTIVITY_FEATURE_NAMES, buildActivityFeatures, type GrantFeatureRow, type DealRecordRow } from '@/lib/radar/backtest/features';
import { bootstrapMonthlyDiff, bootstrapGate } from '@/lib/radar/backtest/metrics';

const PAGE = 1000;

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  if (!url || !key) throw new Error('missing Supabase env');
  const sb = createClient(url, key, { auth: { persistSession: false } });
  const cachePath = process.env.V7_CACHE;

  let rows: LoadedSnapshot[];
  let grants: (GrantFeatureRow & { company_id: string })[];
  let dealRecs: (DealRecordRow & { company_id: string })[];
  if (cachePath && fs.existsSync(cachePath)) {
    ({ rows, grants, dealRecs } = JSON.parse(fs.readFileSync(cachePath, 'utf8')));
    console.error(`cache: ${rows.length} rows`);
  } else {
    rows = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await sb.from('radar_score_snapshots')
        .select('asset_id, as_of, features, label, sampling_rate, company_id, label_deal_id, label_deal_date')
        .eq('feature_version', 'v5.0').order('as_of').order('asset_id').range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      for (const r of data ?? []) {
        const rate = Number(r.sampling_rate) || 1;
        rows.push({ asset_id: r.asset_id, as_of: r.as_of, features: r.features ?? {}, label: r.label === 1 ? 1 : 0, weight: r.label === 1 ? 1 : 1 / rate, company_id: r.company_id, label_deal_id: r.label_deal_id, label_deal_date: r.label_deal_date });
      }
      if ((data?.length ?? 0) < PAGE) break;
      if (from % 20000 === 0) console.error(`snapshots ${rows.length}`);
    }
    // Feed visibility (same rule as markFeedVisibility).
    const ids = Array.from(new Set(rows.map(r => r.asset_id)));
    const hidden = new Set<string>();
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await sb.from('clinical_assets').select('id, ownership_status').in('id', ids.slice(i, i + 200));
      if (error) throw new Error(error.message);
      for (const a of data ?? []) if (!feedVisibleOwnership(a.ownership_status)) hidden.add(a.id);
    }
    for (const r of rows) r.in_feed = !hidden.has(r.asset_id);
    const cos = Array.from(new Set(rows.map(r => r.company_id).filter((c): c is string => !!c)));
    grants = []; dealRecs = [];
    for (let i = 0; i < cos.length; i += 150) {
      const batch = cos.slice(i, i + 150);
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await sb.from('company_grants').select('company_id, program, awarded_at, award_amount_usd')
          .in('company_id', batch).not('awarded_at', 'is', null).order('id').range(from, from + PAGE - 1);
        if (error) throw new Error(error.message);
        grants.push(...((data ?? []) as typeof grants));
        if ((data?.length ?? 0) < PAGE) break;
      }
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await sb.from('company_intent_signals').select('company_id, signal_type, observed_at')
          .eq('source_type', 'deal_record').in('company_id', batch).order('id').range(from, from + PAGE - 1);
        if (error) throw new Error(error.message);
        dealRecs.push(...((data ?? []) as typeof dealRecs));
        if ((data?.length ?? 0) < PAGE) break;
      }
    }
    if (cachePath) fs.writeFileSync(cachePath, JSON.stringify({ rows, grants, dealRecs }));
  }
  console.error(`rows ${rows.length}, grants ${grants.length}, deal records ${dealRecs.length}`);

  // In-memory activity features, point-in-time per row.
  const gBy = new Map<string, GrantFeatureRow[]>();
  for (const g of grants) { const l = gBy.get(g.company_id) ?? []; l.push(g); gBy.set(g.company_id, l); }
  const dBy = new Map<string, DealRecordRow[]>();
  for (const d of dealRecs) { const l = dBy.get(d.company_id) ?? []; l.push(d); dBy.set(d.company_id, l); }
  for (const r of rows) {
    const c = r.company_id ?? '';
    Object.assign(r.features, buildActivityFeatures({ grants: gBy.get(c) ?? [], dealRecords: dBy.get(c) ?? [], sourceErrors: {} }, new Date(`${r.as_of}T00:00:00Z`)));
  }

  const now = new Date();
  const v6Names = [...MODEL_FEATURE_NAMES];
  const v7Names = [...MODEL_FEATURE_NAMES, ...ACTIVITY_FEATURE_NAMES];
  const embargo = Number(process.env.V7_EMBARGO ?? '3');
  const { rows: purged, stats } = purgeLabelOverlap(rows, { embargoMonths: embargo });
  console.error(`purge (embargo ${embargo}m): ${JSON.stringify(stats)}`);

  const pick = (o: ReturnType<typeof trainAndEvaluate>) => ({ ...o.monthly, rounds: o.params.gam?.rounds ?? null });
  const t0 = Date.now();
  const A = process.env.V7_SKIP_A ? null : trainAndEvaluate(rows, 'A.v6_unpurged', now, { featureNames: v6Names });
  console.error(`A done ${(Date.now() - t0) / 1000}s ${A ? JSON.stringify(pick(A)) : 'skipped'}`);
  const B = trainAndEvaluate(purged, 'B.v6_purged', now, { featureNames: v6Names });
  console.error(`B done ${(Date.now() - t0) / 1000}s ${JSON.stringify(pick(B))}`);
  const C = trainAndEvaluate(purged, 'C.v7_purged', now, { featureNames: v7Names });
  console.error(`C done ${JSON.stringify(pick(C))}`);

  const test = purged.filter(isFeedTestRow);
  const rk = (p: { asset_id: string; as_of: string }) => `${p.asset_id}|${p.as_of}`;
  const predB = new Map(B.testPredictions.map(p => [rk(p), p.prediction]));
  const predC = new Map(C.testPredictions.map(p => [rk(p), p.prediction]));
  const tb = Date.now();
  const boot = bootstrapMonthlyDiff({
    months: test.map(r => r.as_of), labels: test.map(r => r.label), weights: test.map(r => r.weight),
    clusters: test.map(r => r.company_id ?? r.asset_id),
    baseline: test.map(r => predB.get(rk(r))!), candidate: test.map(r => predC.get(rk(r))!),
  });
  console.error(`bootstrap ${(Date.now() - tb) / 1000}s`);
  const gate = bootstrapGate(boot);
  // Activity-feature importance in C.
  const imp = C.summary.factor_importance?.filter(f => (ACTIVITY_FEATURE_NAMES as readonly string[]).includes(f.factor)) ?? null;
  const coverage = Object.fromEntries(ACTIVITY_FEATURE_NAMES.map(n => [n, rows.filter(r => typeof r.features[n] === 'number' && (r.features[n] as number) !== 0).length / rows.length]));
  const report = { embargo_months: embargo, purge: stats, A: A ? pick(A) : null, B: pick(B), C: pick(C), bootstrap: boot, gate, activity_importance: imp, activity_nonzero_share: coverage, n_test_rows: test.length, test_positives: test.filter(r => r.label === 1).length };
  const out = JSON.stringify(report, null, 2);
  if (process.env.V7_OUT) fs.writeFileSync(process.env.V7_OUT, out);
  console.log(out);
}

main().catch(e => { console.error(e); process.exit(1); });
