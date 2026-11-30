/**
 * Snapshot the out-of-sample deal-term benchmark inputs to a committed fixture, so the benchmark
 * (scripts/valuation-benchmark.ts), the model fit (scripts/fit-deal-term-model.ts) and the CI regression test run
 * offline and deterministically.
 *
 *   npx tsx scripts/valuation-benchmark-snapshot.ts [--out data/backtest/valuation-benchmark-fixture.json]
 *
 * Writes every primary-sourced `deals_verified` row (source_filing_id or press_release_url present, the public-count
 * rule) announced 2017-01-01 or later with a disclosed upfront or total value, for licenses, collaborations, options,
 * co-developments and acquisitions, plus the active `benchmark_calibrations` rows the shipped calculator overlays.
 * Read-only. Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
 */
import { mkdirSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { createClient } from '@supabase/supabase-js';
import type { ValuationDeal, ValuationFixture } from '../lib/valuation/deal-features';

const FROM = '2017-01-01';
const DEAL_TYPES = ['license', 'licensing', 'collaboration', 'option', 'co_development', 'acquisition'];
const COLS = [
  'id', 'licensor_name', 'licensee_name', 'asset_name', 'target', 'modality', 'therapeutic_area', 'indication_category',
  'indication_specific', 'phase_at_signing', 'deal_type', 'deal_subtype', 'territory', 'territories_included',
  'upfront_usd', 'total_deal_value_usd', 'milestones_total_usd', 'announced_date', 'licensor_country', 'licensor_region',
  'licensee_country', 'licensee_region', 'indications_licensed', 'dedupe_group_id', 'source_filing_id', 'press_release_url',
].join(', ');
const CAL_COLS = 'calibration_type, therapeutic_area, phase, modality, upfront_low, upfront_median, upfront_high, total_value_low, total_value_median, total_value_high, royalty_base, royalty_max, multiplier, sample_size, calibrated_at';

const present = (v: unknown) => (typeof v === 'string' ? v.trim().length > 0 : v != null);
const num = (v: unknown) => (v == null ? null : Number(v) > 0 ? Number(v) : null);

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  const db = createClient(url, key, { auth: { persistSession: false } });

  const raw: Array<Record<string, unknown>> = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from('deals_verified')
      .select(COLS)
      .gte('announced_date', FROM)
      .in('deal_type', DEAL_TYPES)
      .order('id')
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    raw.push(...((data ?? []) as unknown as Array<Record<string, unknown>>));
    if (!data || data.length < 1000) break;
  }
  const deals: ValuationDeal[] = raw
    .filter((d) => present(d.source_filing_id) || present(d.press_release_url))
    .filter((d) => num(d.upfront_usd) != null || num(d.total_deal_value_usd) != null)
    .map((d) => ({
      id: String(d.id),
      licensor_name: (d.licensor_name as string) ?? null,
      licensee_name: (d.licensee_name as string) ?? null,
      asset_name: (d.asset_name as string) ?? null,
      target: (d.target as string) ?? null,
      modality: (d.modality as string) ?? null,
      therapeutic_area: (d.therapeutic_area as string) ?? null,
      indication_category: (d.indication_category as string) ?? null,
      indication_specific: (d.indication_specific as string) ?? null,
      phase_at_signing: (d.phase_at_signing as string) ?? null,
      deal_type: (d.deal_type as string) ?? null,
      deal_subtype: (d.deal_subtype as string) ?? null,
      territory: (d.territory as string) ?? null,
      territories_included: (d.territories_included as string[]) ?? null,
      upfront_usd: num(d.upfront_usd),
      total_deal_value_usd: num(d.total_deal_value_usd),
      milestones_total_usd: num(d.milestones_total_usd),
      announced_date: String(d.announced_date),
      licensor_country: (d.licensor_country as string) ?? null,
      licensor_region: (d.licensor_region as string) ?? null,
      licensee_country: (d.licensee_country as string) ?? null,
      licensee_region: (d.licensee_region as string) ?? null,
      indications_licensed: d.indications_licensed == null ? null : Number(d.indications_licensed),
      dedupe_group_id: (d.dedupe_group_id as string) ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const { data: cals, error: calErr } = await db.from('benchmark_calibrations').select(CAL_COLS).eq('is_active', true);
  if (calErr) throw new Error(calErr.message);
  const k = (r: Record<string, unknown>) => [r.calibration_type, r.therapeutic_area, r.phase, r.modality].join('|');
  const calibrations = ((cals ?? []) as unknown as Array<Record<string, unknown>>).sort((a, b) => k(a).localeCompare(k(b)));

  const fixture: ValuationFixture = {
    version: 1,
    snapshotAt: new Date().toISOString(),
    source: 'deals_verified, primary-sourced (filing id or press release), announced 2017-01-01+, license/collaboration/option/co_development/acquisition with a disclosed upfront or total value; active benchmark_calibrations',
    deals,
    calibrations,
  };
  const i = process.argv.indexOf('--out');
  const out = i > 0 ? process.argv[i + 1] : 'data/backtest/valuation-benchmark-fixture.json';
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(fixture) .replace(/\},\{"id"/g, '},\n{"id"') + '\n');
  console.log(`Wrote ${out}: ${deals.length} deals (of ${raw.length} rows in window), ${calibrations.length} calibration rows`);
}
main().catch((e) => { console.error(e); process.exit(1); });
