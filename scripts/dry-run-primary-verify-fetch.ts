/**
 * Dry run of the primary-document verifier on chosen pending deals: fetch the cited document, extract
 * terms, run the verbatim-evidence check. Read-only (one SELECT); a few model calls (~$0.05 each).
 *
 *   ENV_FILE=~/ambrosia-benchmarker/.env.local npx tsx scripts/dry-run-primary-verify-fetch.ts <deal-id> [...]
 *   ... --no-ai   fetch only
 */
import * as dotenv from 'dotenv';
dotenv.config({ path: process.env.ENV_FILE ?? '.env.local' });
import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import { evidenceSupported, extractTerms, fetchDocumentDetailed, primaryCandidates, type FlaggedDeal } from '../lib/ingestion/flag-fixer';

async function main() {
  const ids = process.argv.slice(2).filter(a => !a.startsWith('--'));
  const noAi = process.argv.includes('--no-ai');
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const { data, error } = await db.from('deals')
    .select('id, licensor_name, licensee_name, asset_name, deal_type, announced_date, upfront_usd, milestones_total_usd, total_deal_value_usd, phase_at_signing, source_url, press_release_url, verification_notes')
    .in('id', ids);
  if (error) throw error;
  const anthropic = noAi ? null : new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  for (const deal of (data ?? []) as FlaggedDeal[]) {
    const cands = primaryCandidates([deal.source_url, deal.press_release_url].filter((u): u is string => !!u), { licensor: deal.licensor_name, licensee: deal.licensee_name });
    console.log(`\n${deal.id} ${deal.licensor_name} / ${deal.licensee_name} (${deal.asset_name ?? '-'})`);
    for (const url of cands.slice(0, 1)) {
      const t0 = Date.now();
      const doc = await fetchDocumentDetailed(url);
      console.log(`  fetch ${url.slice(0, 90)} -> ${doc.text ? `${doc.text.length} chars` : doc.reason} in ${Date.now() - t0} ms`);
      if (!doc.text || !anthropic) continue;
      const t = await extractTerms(anthropic, deal, url, doc.text);
      console.log(`  same_deal=${t?.same_deal} date=${t?.announced_date} type=${t?.deal_type} upfront=${t?.upfront_usd} evidence_ok=${t ? evidenceSupported(t.evidence, doc.text) : false}`);
      if (t && !evidenceSupported(t.evidence, doc.text)) console.log('  evidence:', JSON.stringify(t.evidence).slice(0, 400));
    }
  }
}
main().catch(e => { console.error(e); process.exit(1); });
