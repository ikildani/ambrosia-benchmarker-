/**
 * Fill and normalize deals.target (deterministic; lib/deals/target-fill.ts). Dry run by default.
 *
 *   node --max-old-space-size=4000 -e "require('jiti')(process.cwd()+'/x.js',{alias:{'@':process.cwd()}})('./scripts/deal-target-backfill.ts')" -- [flags]
 *
 * Flags:
 *   --write                 apply: update deals.target (only 'fill' with confidence high, and 'normalize')
 *                           and upsert deal_target_provenance (migration 206). Nothing else is written.
 *   --hgnc <path>           HGNC complete set TSV (default: the committed subset data/hgnc-target-index.json)
 *   --write-index           with --hgnc: regenerate data/hgnc-target-index.json for the current targets
 *   --chembl-cache <path>   read / write the ChEMBL mechanism cache (otherwise fetched; 10 s between
 *                           requests per EBI robots.txt Crawl-Delay)
 *   --out <path>            write every decision as JSON (for hand samples)
 *
 * Idempotent: a value this script wrote normalizes to itself on the next run ('keep').
 * Reverse every change:
 *   update deals d set target = p.previous_target from deal_target_provenance p where p.deal_id = d.id;
 *   delete from deal_target_provenance;
 *
 * Env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 */

import { createClient } from '@supabase/supabase-js';
import * as fs from 'fs';
import * as path from 'path';
import { buildHgncIndex, subsetIndex, normKey, type HgncIndex } from '@/lib/deals/target-normalize';
import { decideDealTarget, chemblGeneSets, type ChemblMechanism, type ChemblTarget, type FillDecision } from '@/lib/deals/target-fill';
import { dealNameKeys } from '@/lib/radar/backtest/labels';

const METHOD_VERSION = 'dt-1.0';
const PAGE = 1000;
const args = process.argv.slice(1); // works for `node script` and `node -e … --`
const flag = (n: string) => args.includes(n);
const opt = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type Row = Record<string, any>;

async function paged(build: (f: number, t: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<Row[]> {
  const out: Row[] = [];
  for (let f = 0; ; f += PAGE) {
    const { data, error } = await build(f, f + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as Row[]));
    if (((data as Row[] | null)?.length ?? 0) < PAGE) break;
  }
  return out;
}

async function fetchJson(url: string): Promise<any> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'research-client/1.0' } });
      if (r.ok) return await r.json();
    } catch { /* retry */ }
    await sleep(20_000);
  }
  throw new Error(`fetch failed: ${url.slice(0, 120)}`);
}

async function chemblData(ids: string[], cachePath?: string): Promise<{ mechanisms: ChemblMechanism[]; targets: ChemblTarget[] }> {
  if (cachePath && fs.existsSync(cachePath)) return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  const mechanisms: ChemblMechanism[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const d = await fetchJson(`https://www.ebi.ac.uk/chembl/api/data/mechanism.json?limit=1000&molecule_chembl_id__in=${ids.slice(i, i + 100).join(',')}`);
    mechanisms.push(...d.mechanisms.map((m: Row) => ({ molecule_chembl_id: m.molecule_chembl_id, parent_molecule_chembl_id: m.parent_molecule_chembl_id, target_chembl_id: m.target_chembl_id })));
    await sleep(10_000);
  }
  const tids = Array.from(new Set(mechanisms.map(m => m.target_chembl_id).filter((x): x is string => !!x)));
  const targets: ChemblTarget[] = [];
  for (let i = 0; i < tids.length; i += 100) {
    const d = await fetchJson(`https://www.ebi.ac.uk/chembl/api/data/target.json?limit=1000&target_chembl_id__in=${tids.slice(i, i + 100).join(',')}`);
    for (const t of d.targets) {
      const genes = new Set<string>();
      for (const c of t.target_components ?? []) for (const s of c.target_component_synonyms ?? []) if (s.syn_type === 'GENE_SYMBOL') genes.add(s.component_synonym);
      targets.push({ target_chembl_id: t.target_chembl_id, target_type: t.target_type, organism: t.organism, genes: [...genes].sort() });
    }
    await sleep(10_000);
  }
  const out = { mechanisms, targets };
  if (cachePath) fs.writeFileSync(cachePath, JSON.stringify(out));
  return out;
}

async function main() {
  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const write = flag('--write');
  const deals = await paged((f, t) => sb.from('deals').select('id, target, asset_name, mechanism_of_action').order('id').range(f, t));
  const links = await paged((f, t) => sb.from('radar_deal_program_links').select('deal_id, company_id, program_key').order('id').range(f, t));
  const assets = await paged((f, t) => sb.from('clinical_assets').select('id, company_id, program_key, target, deal_id, deal_ids, drug_master_id').not('target', 'is', null).order('id').range(f, t));

  let idx: HgncIndex;
  const hgncPath = opt('--hgnc');
  if (hgncPath) {
    idx = buildHgncIndex(fs.readFileSync(hgncPath, 'utf8'));
  } else {
    idx = (await import('@/lib/deals/target-index')).TARGET_INDEX;
  }

  // Deal name → drug ids (drug_aliases), drug → ChEMBL id.
  const dealKeys = new Map<string, string[]>(deals.map(d => [d.id, dealNameKeys(d.asset_name)]));
  const allKeys = Array.from(new Set([...dealKeys.values()].flat()));
  const aliasToDrugs = new Map<string, Set<string>>();
  for (let i = 0; i < allKeys.length; i += 200) {
    const { data, error } = await sb.from('drug_aliases').select('drug_id, alias_normalized').in('alias_normalized', allKeys.slice(i, i + 200));
    if (error) throw new Error(error.message);
    for (const r of data ?? []) { const s = aliasToDrugs.get(r.alias_normalized) ?? new Set<string>(); s.add(r.drug_id); aliasToDrugs.set(r.alias_normalized, s); }
  }
  const drugIds = Array.from(new Set([...aliasToDrugs.values()].flatMap(s => [...s])));
  const chemblOf = new Map<string, string>();
  for (let i = 0; i < drugIds.length; i += 200) {
    const { data, error } = await sb.from('drug_master').select('id, chembl_id').in('id', drugIds.slice(i, i + 200)).not('chembl_id', 'is', null);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) chemblOf.set(r.id, r.chembl_id);
  }
  const ch = await chemblData(Array.from(new Set(chemblOf.values())).sort(), opt('--chembl-cache'));
  const chTargets = new Map(ch.targets.map(t => [t.target_chembl_id, t] as const));
  if (hgncPath && flag('--write-index')) {
    const keys = new Set<string>();
    const add = (t: string | null) => { if (!t) return; for (const p of t.split(/\s+x\s+|\s*×\s*|\s*\/\s*|\s*,\s*|\s+and\s+|\s*\+\s*|\s*;\s*|[()]/i)) { const b = p.trim().replace(/^anti[-\s]?/i, ''); keys.add(normKey(b)); keys.add(normKey(b.replace(/\s+(protein|antigen|inhibitor|agonist|antagonist)s?$/i, ''))); } };
    for (const d of deals) { add(d.target); for (const w of `${d.asset_name ?? ''} ${d.mechanism_of_action ?? ''}`.split(/[^A-Za-z0-9.αβγ-]+/)) keys.add(normKey(w)); }
    for (const a of assets) add(a.target);
    for (const t of ch.targets) for (const g of t.genes) keys.add(normKey(g));
    const sub = subsetIndex(idx, keys);
    fs.writeFileSync(path.join(process.cwd(), 'data/hgnc-target-index.json'), JSON.stringify(sub));
    console.error(`index written: ${Object.keys(sub.genes).length} genes`);
  }

  const push = (m: Map<string, string[]>, k: string, v: string) => { const l = m.get(k) ?? []; l.push(v); m.set(k, l); };
  const byProg = new Map<string, string[]>(), byDrug = new Map<string, string[]>(), byDeal = new Map<string, string[]>();
  for (const a of assets) {
    if (a.program_key) push(byProg, `${a.company_id}|${a.program_key}`, a.target);
    if (a.drug_master_id) push(byDrug, a.drug_master_id, a.target);
    for (const x of [...(a.deal_ids ?? []), ...(a.deal_id ? [a.deal_id] : [])]) push(byDeal, x, a.target);
  }
  const linkTargets = new Map<string, string[]>();
  for (const l of links) for (const t of byProg.get(`${l.company_id}|${l.program_key}`) ?? []) push(linkTargets, l.deal_id, t);

  const decisions: Array<{ id: string; previous: string | null; d: FillDecision }> = [];
  const counts: Record<string, number> = {};
  for (const d of deals) {
    const drugs = new Set<string>();
    for (const k of dealKeys.get(d.id) ?? []) for (const g of aliasToDrugs.get(k) ?? []) drugs.add(g);
    const one = drugs.size === 1 ? [...drugs][0] : null;
    const chId = one ? chemblOf.get(one) : undefined;
    const dec = decideDealTarget({
      target: d.target, asset_name: d.asset_name, mechanism_of_action: d.mechanism_of_action,
      programTargets: [...(linkTargets.get(d.id) ?? []), ...(byDeal.get(d.id) ?? [])],
      drugProgramTargets: one ? byDrug.get(one) ?? [] : [],
      chemblGenes: chId ? chemblGeneSets(chId, ch.mechanisms, chTargets, idx) : null,
    }, idx);
    const k = dec.action === 'fill' ? `fill_${dec.confidence}` : dec.action;
    counts[k] = (counts[k] ?? 0) + 1;
    decisions.push({ id: d.id, previous: d.target ?? null, d: dec });
  }
  const toWrite = decisions.filter(x => x.d.action === 'normalize' || (x.d.action === 'fill' && x.d.confidence === 'high'));
  console.log(JSON.stringify({ deals: deals.length, counts, to_write: toWrite.length, write }, null, 1));
  if (opt('--out')) fs.writeFileSync(opt('--out')!, JSON.stringify(decisions));
  if (!write) return;

  let written = 0;
  const errors: string[] = [];
  for (const x of toWrite) {
    const t = x.d.target!;
    // Provenance first (keeps the first previous value on a re-run), then the deal.
    const prov = {
      deal_id: x.id, previous_target: x.previous, target: t.display, genes: t.genes, labels: t.labels,
      target_key: t.key, target_family: t.family, action: x.d.action, source: x.d.source!, agreeing: x.d.agreeing ?? [],
      confidence: x.d.confidence!, evidence: x.d.reason, method_version: METHOD_VERSION, updated_at: new Date().toISOString(),
    };
    const { data: existing } = await sb.from('deal_target_provenance').select('previous_target').eq('deal_id', x.id).maybeSingle();
    if (existing) prov.previous_target = existing.previous_target;
    const p = await sb.from('deal_target_provenance').upsert(prov, { onConflict: 'deal_id' });
    if (p.error) { errors.push(`provenance ${x.id}: ${p.error.message}`); continue; }
    const u = await sb.from('deals').update({ target: t.display }).eq('id', x.id);
    if (u.error) { errors.push(`deal ${x.id}: ${u.error.message}`); continue; }
    written++;
  }
  console.log(JSON.stringify({ written, errors: errors.slice(0, 10), error_count: errors.length }));
}

main().catch(e => { console.error(e); process.exit(1); });
