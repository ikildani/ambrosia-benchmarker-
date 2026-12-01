/**
 * One-off: brand_parent family links (migration 206) without waiting for the family cron.
 *
 *   ENV_FILE=~/ambrosia-benchmarker/.env.local npx tsx scripts/family-brand-parents.ts           # dry run
 *   ENV_FILE=... npx tsx scripts/family-brand-parents.ts --apply                                 # needs 206
 *
 * Dry run writes OUT_DIR/brand-parents.csv (child, parent, brand, listing) for the hand check. Apply
 * upserts the accepted company_relations (rows a person decided are left alone), then calls
 * radar_refresh_company_families() exactly as the family job does. No AI calls; no network beyond Supabase.
 */
import * as dotenv from 'dotenv';
dotenv.config({ path: process.env.ENV_FILE ?? '.env.local' });
import { createClient } from '@supabase/supabase-js';
import { mkdirSync, writeFileSync } from 'fs';
import { brandProposals } from '../lib/entities/company-family-run';

const apply = process.argv.includes('--apply');
const OUT = process.env.OUT_DIR ?? './tmp/family-brand-parents';
mkdirSync(OUT, { recursive: true });

async function main() {
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const props = await brandProposals(db);
  const human = new Set<string>();
  for (let i = 0; i < props.length; i += 200) {
    const { data, error } = await db.from('company_relations').select('company_id, parent_id')
      .eq('decided_by', 'human').in('company_id', props.slice(i, i + 200).map(p => p.company_id));
    if (error) throw new Error(error.message);
    for (const r of data ?? []) human.add(`${r.company_id}:${r.parent_id}`);
  }
  const writable = props.filter(p => !human.has(`${p.company_id}:${p.parent_id}`));
  const byBrand: Record<string, number> = {};
  for (const p of writable) byBrand[String(p.evidence.brand)] = (byBrand[String(p.evidence.brand)] ?? 0) + 1;
  console.log(`${writable.length} brand_parent proposals (${props.length - writable.length} left to a person's decision)`, byBrand);
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  writeFileSync(`${OUT}/brand-parents.csv`, ['company_id,parent_id,child,parent,brand,listing',
    ...writable.map(p => [p.company_id, p.parent_id, p.evidence.name, p.evidence.parent_name, p.evidence.brand, p.evidence.parent_listing].map(esc).join(','))].join('\n'));
  console.log(`wrote ${OUT}/brand-parents.csv`);
  if (!apply) return;
  const now = new Date().toISOString();
  for (let i = 0; i < writable.length; i += 500) {
    const { error } = await db.from('company_relations').upsert(writable.slice(i, i + 500).map(p => ({ ...p, status: 'accepted', updated_at: now })), { onConflict: 'company_id,parent_id' });
    if (error) throw new Error(`company_relations upsert: ${error.message}`);
  }
  const { data, error } = await db.rpc('radar_refresh_company_families');
  if (error) throw new Error(`radar_refresh_company_families: ${error.message}`);
  console.log('families', JSON.stringify(data));
}

main().catch(e => { console.error(e); process.exit(1); });
