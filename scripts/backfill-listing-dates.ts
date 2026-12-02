/**
 * One-off: fill company_listings.listed_at from primary records (lib/ingestion/listing-dates.ts, migration 206).
 *
 *   ENV_FILE=~/ambrosia-benchmarker/.env.local npx tsx scripts/backfill-listing-dates.ts            # dry run
 *   ENV_FILE=... npx tsx scripts/backfill-listing-dates.ts --apply                                    # needs 206
 *   ... --exchanges HKEX,ASX
 *
 * Dry run writes OUT_DIR/listing-dates.csv (every proposed date with its source) for the hand check.
 * Only rows with listed_at NULL are touched, so reruns are no-ops. Network: HKEXnews New Listing
 * Reports (one file a year), SEC EDGAR submissions (fair-access throttle, SEC_USER_AGENT), ASX header.
 */
import * as dotenv from 'dotenv';
dotenv.config({ path: process.env.ENV_FILE ?? '.env.local' });
import { createClient } from '@supabase/supabase-js';
import { mkdirSync, writeFileSync } from 'fs';
import { runListingDates } from '../lib/ingestion/listing-dates';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const ex = args.indexOf('--exchanges') >= 0 ? args[args.indexOf('--exchanges') + 1].split(',') : undefined;
const OUT = process.env.OUT_DIR ?? './tmp/listing-dates';
mkdirSync(OUT, { recursive: true });

async function main() {
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const lines: string[] = ['exchange,ticker,listed_name,listed_at,source,source_url'];
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const r = await runListingDates(db, {
    dryRun: !apply, exchanges: ex, timeBudgetMs: 3_600_000,
    onRow: (row, d) => lines.push([row.exchange, row.ticker, row.listed_name, d.listedAt, d.source, d.sourceUrl].map(esc).join(',')),
  });
  writeFileSync(`${OUT}/listing-dates.csv`, lines.join('\n'));
  console.log(JSON.stringify({ candidates: r.candidates, filled: r.filled, written: r.written, errors: r.errors.slice(0, 10), timedOut: r.timedOut }, null, 1));
  console.log(`wrote ${OUT}/listing-dates.csv`);
}

main().catch(e => { console.error(e); process.exit(1); });
