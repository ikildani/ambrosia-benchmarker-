/**
 * France BODACC: capital increases of French feed companies -> company_financing_events
 * (Search & Evaluation company signals, migration 209).
 *
 * Every change to a French company's share capital is published in the BODACC (Bulletin officiel des
 * annonces civiles et commerciales, DILA), bulletin B "Modifications diverses". The bulletin is open
 * data (Licence Ouverte / Etalab 2.0) on the DILA OpenDataSoft portal; the explore API needs no key,
 * allows 20,000 calls a day and robots.txt only disallows the bulk download paths, which we never use.
 *
 * Resolution, per company (rows placed in France, or rows with no country whose name carries a French
 * legal form): full-text search on the notice's company name, then every notice whose name key equals
 * one of the company's own keys (legal forms dropped, sector words kept — signal-match.ts). The hits
 * must share exactly one SIREN; two French companies with the same name, or none, and nothing is written.
 *
 * Events: one per notice that states an increase. Since 2025 the notice says so ("modification survenue
 * sur le capital (augmentation)"); older notices say only "Modification du capital", so those count only
 * when the share capital they publish is higher than the capital in the company's previous notice. A
 * decrease, or a change we cannot order, is not written: the 189 financing features count every
 * non-amendment event as a raise. amount_usd stays NULL (BODACC publishes nominal capital, not the money
 * raised); the capital after the increase is kept in metadata.
 *
 * Cursor bodacc walks the subjects by id across runs, then restarts.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchWithTimeout } from '@/lib/fetch-with-timeout';
import { readSyncCursor, writeSyncCursor } from '@/lib/radar/sync-cursor';
import { SIGNAL_USER_AGENT, companyKeys, loadMatchSubjects, nameKey, type MatchSubject } from './signal-match';

export const BODACC_API = 'https://bodacc-datadila.opendatasoft.com/api/explore/v2.1/catalog/datasets/annonces-commerciales/records';
export const BODACC_CURSOR = 'bodacc';
const REQUEST_GAP_MS = 300;
const FR_LEGAL_FORM = /\b(s\.?\s?a\.?\s?s\.?\s?u?|s\.?\s?a\.?\s?r\.?\s?l\.?|s\.?\s?e\.?\s?l\.?\s?a\.?\s?s\.?|s\.?\s?a\.?|sca|snc)\s*\.?$/i;
const FR_ONLY_LEGAL_FORM = /\b(s\.?\s?a\.?\s?s\.?\s?u?|s\.?\s?e\.?\s?l\.?\s?a\.?\s?s\.?)\s*\.?$/i;
const FR_WORDS =/\b(laboratoires?|soci[eé]t[eé]|fran[cç]aise?|france)\b/i;

export interface BodaccNotice {
  id?: string;
  dateparution?: string;
  familleavis?: string;
  commercant?: string | null;
  registre?: string[] | null;
  tribunal?: string | null;
  ville?: string | null;
  listepersonnes?: string | null;
  modificationsgenerales?: string | null;
  url_complete?: string | null;
}

export interface BodaccEventRow {
  company_id: string;
  event_type: 'capital_increase';
  amount_usd: null;
  amount_offered_usd: null;
  currency: string | null;
  announced_at: string;
  source: 'bodacc';
  source_url: string;
  source_id: string;
  evidence: string;
  metadata: Record<string, unknown>;
  fetched_at: string;
}

/** Feed companies worth a BODACC lookup: placed in France, or unplaced with a French legal form. */
export function isFrSubject(s: MatchSubject): boolean {
  const c = (s.country ?? '').trim().toUpperCase();
  if (c === 'FR' || c === 'FRANCE') return true;
  if (c) return false;
  // "S.A." alone is also Spanish, Swiss, Belgian and Latin American: it needs a French word with it.
  return [s.name, ...(s.name_variations ?? [])].some(raw => {
    const n = (raw ?? '').trim();
    if (FR_ONLY_LEGAL_FORM.test(n)) return true;
    return FR_LEGAL_FORM.test(n) && FR_WORDS.test(n);
  });
}

/** The query text: the name without its trailing legal form and punctuation. */
export function bodaccQuery(name: string): string {
  return name.normalize('NFKC').replace(/[",()]/g, ' ').replace(FR_LEGAL_FORM, '').replace(/\s+/g, ' ').trim();
}

export function sirenOf(n: BodaccNotice): string | null {
  for (const r of n.registre ?? []) {
    const d = r.replace(/\s/g, '');
    if (/^\d{9}$/.test(d)) return d;
  }
  return null;
}

/** Notices that are this company (one SIREN), or null when no notice matches or two companies share the name. */
export function matchBodaccCompany(s: MatchSubject, notices: BodaccNotice[]): { siren: string; notices: BodaccNotice[] } | null {
  const keys = companyKeys(s.name, s.name_variations).en;
  if (!keys.size) return null;
  const hits = notices.filter(n => n.commercant && keys.has(nameKey(n.commercant)) && sirenOf(n));
  const sirens = new Set(hits.map(sirenOf));
  if (sirens.size !== 1) return null;
  return { siren: [...sirens][0]!, notices: hits };
}

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

/** Share capital a notice publishes (montantCapital, EUR unless stated), or null. */
export function noticeCapital(n: BodaccNotice): { amount: number; currency: string } | null {
  const p = parseJson<{ personne?: { capital?: { montantCapital?: string; devise?: string } } | Array<{ capital?: { montantCapital?: string; devise?: string } }> }>(n.listepersonnes);
  const pers = Array.isArray(p?.personne) ? p?.personne[0] : p?.personne;
  const raw = pers?.capital?.montantCapital;
  if (!raw) return null;
  const amount = Number(String(raw).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(amount) && amount > 0 ? { amount, currency: (pers?.capital?.devise || 'EUR').toUpperCase() } : null;
}

export function noticeDescription(n: BodaccNotice): string {
  return parseJson<{ descriptif?: string }>(n.modificationsgenerales)?.descriptif?.trim() ?? '';
}

/**
 * Capital increases among one company's notices: explicit "(augmentation)" notices, and generic
 * "Modification du capital" notices whose published capital is above the previous notice's capital.
 */
export function capitalIncreaseEvents(companyId: string, siren: string, notices: BodaccNotice[], now = new Date()): BodaccEventRow[] {
  const sorted = [...notices].filter(n => n.dateparution && n.id).sort((a, b) => (a.dateparution! < b.dateparution! ? -1 : a.dateparution! > b.dateparution! ? 1 : a.id!.localeCompare(b.id!)));
  const out: BodaccEventRow[] = [];
  let prev: { amount: number; currency: string } | null = null;
  for (const n of sorted) {
    const cap = noticeCapital(n);
    const desc = noticeDescription(n);
    const capitalNotice = n.familleavis === 'modification' && /capital/i.test(desc);
    const explicitUp = capitalNotice && /augmentation/i.test(desc) && !/r[ée]duction|diminution/i.test(desc);
    const explicitDown = capitalNotice && /r[ée]duction|diminution/i.test(desc);
    const rose = !!(cap && prev && cap.currency === prev.currency && cap.amount > prev.amount);
    if (capitalNotice && !explicitDown && (explicitUp || rose)) {
      out.push({
        company_id: companyId,
        event_type: 'capital_increase',
        amount_usd: null,
        amount_offered_usd: null,
        currency: cap?.currency ?? null,
        announced_at: n.dateparution!.slice(0, 10),
        source: 'bodacc',
        source_url: n.url_complete && /^https:\/\//.test(n.url_complete) ? n.url_complete : `https://www.bodacc.fr/pages/annonces-commerciales-detail/?q.id=id:${n.id}`,
        source_id: `${siren}:${n.id}`,
        evidence: [
          `BODACC B ${n.id} (${n.dateparution}): ${n.commercant} (SIREN ${siren})`,
          desc ? `"${desc}"` : null,
          cap ? `share capital ${cap.amount} ${cap.currency}` : null,
          !explicitUp && prev ? `previous notice ${prev.amount} ${prev.currency}` : null,
          n.tribunal ?? null,
        ].filter(Boolean).join('; ').slice(0, 1000),
        metadata: { siren, capital_after: cap?.amount ?? null, capital_before: prev?.amount ?? null, explicit: explicitUp, city: n.ville ?? null },
        fetched_at: now.toISOString(),
      });
    }
    if (cap) prev = cap;
  }
  return out;
}

async function bodaccSearch(q: string): Promise<BodaccNotice[]> {
  const where = `search(commercant, "${q.replace(/"/g, ' ')}")`;
  const select = 'id,dateparution,familleavis,commercant,registre,tribunal,ville,listepersonnes,modificationsgenerales,url_complete';
  const out: BodaccNotice[] = [];
  for (let offset = 0; offset < 400; offset += 100) {
    const url = `${BODACC_API}?select=${encodeURIComponent(select)}&where=${encodeURIComponent(where)}&order_by=${encodeURIComponent('dateparution asc')}&limit=100&offset=${offset}`;
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': SIGNAL_USER_AGENT, Accept: 'application/json' }, timeoutMs: 30_000, retries: 1 });
    await new Promise(r => setTimeout(r, REQUEST_GAP_MS));
    if (res.status === 429) throw new Error('BODACC rate limit (429)');
    if (!res.ok) throw new Error(`BODACC ${res.status} for "${q}"`);
    const json = (await res.json()) as { total_count?: number; results?: BodaccNotice[] };
    out.push(...(json.results ?? []));
    if ((json.results ?? []).length < 100 || out.length >= (json.total_count ?? 0)) break;
  }
  return out;
}

export interface BodaccRunResult {
  subjects: number;
  checked: number;
  matched: number;
  events: number;
  written: number;
  companiesWithEvents: number;
  timedOut: boolean;
  errors: string[];
  sample: Array<{ company: string; bodacc: string; siren: string; increases: number }>;
  /** Rows a dry run would write (for the coverage overlay). */
  rows?: BodaccEventRow[];
}

export async function runBodacc(
  supabase: SupabaseClient,
  opts: { dryRun?: boolean; limit?: number; timeBudgetMs?: number; now?: Date; subjects?: MatchSubject[]; useCursor?: boolean } = {},
): Promise<BodaccRunResult> {
  const r: BodaccRunResult = { subjects: 0, checked: 0, matched: 0, events: 0, written: 0, companiesWithEvents: 0, timedOut: false, errors: [], sample: [] };
  const started = Date.now();
  const now = opts.now ?? new Date();
  const budget = opts.timeBudgetMs ?? 200_000;
  const useCursor = opts.useCursor ?? !opts.dryRun;
  const cursor = useCursor ? await readSyncCursor<{ afterId?: string | null }>(supabase, BODACC_CURSOR) : { state: {} as { afterId?: string | null } };
  const all = (opts.subjects ?? await loadMatchSubjects(supabase)).filter(isFrSubject).sort((a, b) => a.id.localeCompare(b.id));
  r.subjects = all.length;
  const after = cursor.state.afterId ?? '';
  const limit = opts.limit ?? 150;
  const queue = all.filter(s => s.id > after).slice(0, limit);
  if (opts.dryRun) r.rows = [];
  let lastId: string | null = null;
  for (const s of queue) {
    if (Date.now() - started > budget) { r.timedOut = true; break; }
    try {
      const q = bodaccQuery(s.name);
      if (q.length < 3) { lastId = s.id; continue; }
      const notices = await bodaccSearch(q);
      r.checked++;
      const m = matchBodaccCompany(s, notices);
      if (m) {
        r.matched++;
        const rows = capitalIncreaseEvents(s.id, m.siren, m.notices, now);
        r.events += rows.length;
        if (rows.length) r.companiesWithEvents++;
        if (r.sample.length < 40) r.sample.push({ company: s.name, bodacc: m.notices[0]?.commercant ?? '', siren: m.siren, increases: rows.length });
        if (opts.dryRun) r.rows!.push(...rows);
        else if (rows.length) {
          const { error } = await supabase.from('company_financing_events').upsert(rows, { onConflict: 'company_id,source,source_id' });
          if (error) r.errors.push(`upsert ${s.name}: ${error.message}`); else r.written += rows.length;
        }
      }
      lastId = s.id;
    } catch (e) {
      r.errors.push(e instanceof Error ? e.message : String(e));
      if (/429/.test(String(e))) break;
    }
  }
  if (useCursor && !opts.dryRun) {
    const done = queue.length < limit && !r.timedOut && lastId === (queue[queue.length - 1]?.id ?? null);
    try { await writeSyncCursor(supabase, BODACC_CURSOR, lastId, { afterId: done ? null : lastId, lastRunAt: now.toISOString() }); }
    catch (e) { r.errors.push(`cursor: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return r;
}
