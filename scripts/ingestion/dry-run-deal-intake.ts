#!/usr/bin/env npx tsx
/**
 * Read-only dry run of the Dec 2 2026 deal-intake repair. No model calls, no writes.
 *
 *   npx tsx --env-file=.env.local scripts/ingestion/dry-run-deal-intake.ts [--since 2026-10-10] [--lookup 1]
 *
 * 1. Stored-row extraction: how many unjudged licensing/M&A press_releases rows since --since pass the
 *    free screens, by source and feed, and the projected model spend (USD 0.0097 per call, Dec 1-2 ledger).
 * 2. Primary lookup (--lookup 1): for every pending or flagged deal announced since --since whose
 *    citation is not a primary document, the candidates lib/ingestion/primary-lookup.ts finds
 *    (press_releases issuer releases, primary-cited twin rows, SEC full-text search).
 */
import { createClient } from '@supabase/supabase-js';
import { rankStoredRows, storedRowScreen, type StoredReleaseRow } from '@/lib/ingestion/press-releases';
import { isPrimaryUrl, lookupPrimaryCandidates } from '@/lib/ingestion/primary-lookup';

const args = process.argv.slice(2);
const arg = (k: string, d: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
const USD_PER_CALL = 0.0097;

(async () => {
  const since = arg('since', '2026-10-10');
  // Same read as runPressBacklogExtraction with ?since= (flagged, unprocessed, linked rows).
  const { data: stored, error } = await sb.from('press_releases')
    .select('source_url, source_id, headline, body_text, published_at, feed, source')
    .eq('is_deal_announcement', true).eq('processed', false).gte('published_at', new Date(since).toISOString())
    .like('source_url', 'http%').order('published_at', { ascending: false }).limit(3000);
  if (error) throw new Error(error.message);
  const rows = (stored ?? []) as StoredReleaseRow[];
  const reasons: Record<string, number> = {};
  const kept = rows.filter(r => {
    const s = storedRowScreen(r);
    if (!s.keep) reasons[s.reason] = (reasons[s.reason] ?? 0) + 1;
    return s.keep;
  });
  const queue = rankStoredRows(kept);
  // Rows whose URL already backs a deal are linked, not judged.
  const urls = queue.map(r => r.source_url);
  const inTable = new Set<string>();
  for (let i = 0; i < urls.length; i += 100) {
    const { data } = await sb.from('deals').select('source_url').in('source_url', urls.slice(i, i + 100));
    for (const d of data ?? []) inTable.add(d.source_url as string);
  }
  const toJudge = queue.filter(r => !inTable.has(r.source_url));
  const byFeed: Record<string, number> = {};
  for (const r of toJudge) byFeed[`${r.source}/${r.feed}`] = (byFeed[`${r.source}/${r.feed}`] ?? 0) + 1;
  console.log(JSON.stringify({
    since, stored_unjudged_deal_rows: rows.length, screened_out: reasons, pass_screens: kept.length,
    already_backing_a_deal: inTable.size, to_judge: toJudge.length, projected_usd: +(toJudge.length * USD_PER_CALL).toFixed(2), by_feed: byFeed,
  }, null, 2));
  console.log('\nFirst 40 in judging order:');
  for (const r of toJudge.slice(0, 40)) console.log(`  ${r.published_at.slice(0, 10)} ${r.feed?.padEnd(24)} ${r.headline?.slice(0, 110)}`);

  if (arg('lookup', '1') === '1') {
    const { data: deals } = await sb.from('deals')
      .select('id, licensor_name, licensee_name, asset_name, announced_date, deal_type, verification_status, source_url, press_release_url')
      .in('verification_status', ['pending', 'flagged']).eq('is_synthetic', false).gte('announced_date', since)
      .order('announced_date', { ascending: true });
    console.log('\nPrimary lookup for pending/flagged rows without a primary citation:');
    for (const d of deals ?? []) {
      if (isPrimaryUrl(d.source_url) || isPrimaryUrl(d.press_release_url)) {
        console.log(`  [primary-cited] ${d.verification_status} ${d.announced_date} ${d.licensor_name} -> ${d.licensee_name}: ${d.source_url}`);
        continue;
      }
      const r = await lookupPrimaryCandidates(sb, d);
      console.log(`  ${d.verification_status} ${d.announced_date} ${d.licensor_name} -> ${d.licensee_name} (${d.asset_name ?? '-'}): ${r.urls.length ? r.urls.map((u, i) => `${r.via[i]} ${u}`).join(' | ') : 'no candidate'}${r.complete ? '' : ' (lookup incomplete)'}`);
    }
  }
})().catch(e => { console.error(e); process.exit(1); });
