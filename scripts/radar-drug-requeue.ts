/**
 * Re-queue default-feed programs the drug resolver gave up on, when they can now resolve correctly.
 *
 *   npx tsx scripts/radar-drug-requeue.ts            # dry run: counts, samples, the id list in OUT_DIR
 *   npx tsx scripts/radar-drug-requeue.ts --apply    # set those rows back to 'unresolved'
 *
 * Why: the drug-resolve cron only reads 'unresolved' (and stale 'ambiguous') rows. 'unresolvable' with no
 * drug_master link is terminal. On Nov 30 2026, 4,874 feed programs sat there: 2,817 detached by the
 * Oct 29 identity repair (migration 173) and never re-run (197b re-queued only names with a code), the
 * rest marked non-drug or missed before the registry aliases they now match existed.
 *
 * Selection (precision first; nothing here links a drug itself, the resolver and its identity gate do):
 *   - the local plan (planLocalResolution, the cron's own) is a drug, not a placeholder; and
 *   - one of the name's own keys is a registry alias (gsrs / chembl / pubchem / ncit) of a registry node,
 *     or the name is a single development code ("Debio1347", "RRx-001");
 *   - and, like 197b, the row's own name is not still an alias of the node the repair detached it from.
 * Rows that only match an internal node or would create a new internal node from free text ("Phase 1 Dose
 * Escalation", "an antibody drug conjugate") are left alone: linking those would raise the scorecard's
 * drug-resolved share without matching a known drug.
 *
 * Measured Nov 30 2026 (dry run): 557 registry hits + 36 code names of 4,878 unresolved feed programs.
 * Env: ENV_FILE (default .env.local), OUT_DIR (default ./tmp/drug-requeue). No external calls.
 */

import * as dotenv from 'dotenv';
dotenv.config({ path: process.env.ENV_FILE ?? '.env.local' });
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { planLocalResolution } from '../lib/radar/drug-master';
import { TRUSTED_ALIAS_SOURCES, isRegistrySource } from '../lib/radar/drug-identity';
import { isCodeName, normalizeKey } from '../lib/radar/drug-name';
import { isComparatorNamed } from '../lib/radar/ownership';

/** "Identical to kai-9531 solution for injection without active drug": a placebo, not the program. */
const PLACEBO_WORDING = /without (the )?active|placebo|vehicle|matching|sham/i;

const APPLY = process.argv.includes('--apply');
const OUT = process.env.OUT_DIR ?? 'tmp/drug-requeue';
const PAGE = 1000;
const IN_CHUNK = 200;

interface Row { id: string; asset_name: string; asset_aliases: string[] | null; asset_origin: string | null }

async function feedUnresolved(sb: SupabaseClient): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sb.from('clinical_assets')
      .select('id, asset_name, asset_aliases, asset_origin')
      .eq('program_primary', true).eq('owner_type', 'industry')
      .is('drug_master_id', null).eq('drug_resolution_status', 'unresolvable')
      .not('phase', 'in', '(phase_4,not_applicable,unknown)')
      .not('ownership_status', 'in', '(comparator_or_background,marketed_other,duplicate_program,not_a_program)')
      .order('id').range(from, from + PAGE - 1);
    if (error) throw new Error(`clinical_assets read: ${error.message}`);
    out.push(...((data ?? []) as Row[]));
    if (!data || data.length < PAGE) break;
  }
  return out;
}

/** alias_normalized -> true when some registry node carries it as a registry alias. */
async function registryKeys(sb: SupabaseClient, keys: string[]): Promise<Set<string>> {
  const hit = new Set<string>();
  for (let i = 0; i < keys.length; i += IN_CHUNK) {
    const { data, error } = await sb.from('drug_aliases')
      .select('alias_normalized, source, drug_master!inner(source)')
      .in('alias_normalized', keys.slice(i, i + IN_CHUNK));
    if (error) throw new Error(`drug_aliases read: ${error.message}`);
    for (const r of (data ?? []) as unknown as Array<{ alias_normalized: string; source: string; drug_master: { source: string | null } }>) {
      if (TRUSTED_ALIAS_SOURCES.has(r.source) && isRegistrySource(r.drug_master?.source)) hit.add(r.alias_normalized);
    }
  }
  return hit;
}

/** Ids whose own name is still an alias of the node the Oct 29 repair detached them from (197b's guard). */
async function stillAliasOfOldNode(sb: SupabaseClient, rows: Row[]): Promise<Set<string>> {
  const out = new Set<string>();
  const byId = new Map(rows.map(r => [r.id, r]));
  const ids = rows.map(r => r.id);
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { data, error } = await sb.from('radar_drug_identity_plan')
      .select('asset_id, old_drug_master_id').eq('kind', 'asset').eq('action', 'unlink')
      .in('asset_id', ids.slice(i, i + IN_CHUNK));
    if (error) {
      if (/does not exist|schema cache/i.test(error.message)) return out;
      throw new Error(`radar_drug_identity_plan read: ${error.message}`);
    }
    for (const p of (data ?? []) as Array<{ asset_id: string; old_drug_master_id: string | null }>) {
      const row = byId.get(p.asset_id);
      if (!row || !p.old_drug_master_id) continue;
      const key = row.asset_name.toLowerCase().replace(/[^a-z0-9]+/g, '');
      const { data: al, error: alErr } = await sb.from('drug_aliases').select('id').eq('drug_id', p.old_drug_master_id).eq('alias_normalized', key).limit(1);
      if (alErr) throw new Error(`drug_aliases guard read: ${alErr.message}`);
      if ((al ?? []).length > 0) out.add(p.asset_id);
    }
  }
  return out;
}

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  const sb = createClient(url, key, { auth: { persistSession: false } });

  const rows = await feedUnresolved(sb);
  const plans = rows.map(r => ({ r, p: planLocalResolution(r.asset_name, r.asset_aliases ?? []) }));
  const allKeys = [...new Set(plans.flatMap(({ p }) => p.units.flatMap(u => u.ownKeys)))];
  const registry = await registryKeys(sb, allKeys);

  const picked: Array<{ row: Row; why: 'registry' | 'code' }> = [];
  for (const { r, p } of plans) {
    if (p.kind === 'non_drug' || isComparatorNamed(r.asset_name) || PLACEBO_WORDING.test(r.asset_name)) continue;
    if (p.units.some(u => u.ownKeys.some(k => registry.has(k)))) picked.push({ row: r, why: 'registry' });
    else if (p.units.length === 1 && p.units[0].n.candidates.some(c => isCodeName(c) && normalizeKey(c).length >= 4)) picked.push({ row: r, why: 'code' });
  }
  const guarded = await stillAliasOfOldNode(sb, picked.map(x => x.row));
  const final = picked.filter(x => !guarded.has(x.row.id));

  const summary = {
    feed_unresolved_unresolvable: rows.length,
    non_drug: plans.filter(x => x.p.kind === 'non_drug').length,
    picked_registry: final.filter(x => x.why === 'registry').length,
    picked_code: final.filter(x => x.why === 'code').length,
    excluded_alias_of_detached_node: guarded.size,
    samples: final.slice(0, 40).map(x => `${x.why}: ${x.row.asset_name}`),
  };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'requeue-ids.json'), JSON.stringify(final.map(x => x.row.id)));
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));

  if (!APPLY) {
    console.log(`dry run: ${final.length} rows would go back to 'unresolved' (ids in ${join(OUT, 'requeue-ids.json')}). Re-run with --apply.`);
    return;
  }
  let written = 0;
  const ids = final.map(x => x.row.id);
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { error, count } = await sb.from('clinical_assets')
      .update({ drug_resolution_status: 'unresolved', drug_resolved_at: null }, { count: 'exact' })
      .in('id', ids.slice(i, i + IN_CHUNK))
      .is('drug_master_id', null).eq('drug_resolution_status', 'unresolvable');
    if (error) throw new Error(`clinical_assets requeue: ${error.message}`);
    written += count ?? 0;
  }
  console.log(`re-queued ${written} rows; the drug-resolve cron's local pass takes them on its next runs.`);
}

main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
