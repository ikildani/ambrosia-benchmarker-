/**
 * UK Companies House: share allotments (SH01) of UK feed companies -> company_financing_events
 * (Search & Evaluation company signals, migration 206).
 *
 * A UK private biotech raising equity must file form SH01 ("Return of allotment of shares") within a
 * month of the allotment; the filing history is public through the Companies House REST API (free,
 * but it needs a key: COMPANIES_HOUSE_API_KEY). Without the key every entry point is a no-op that
 * says so, so the adapter lights up when the key is added in Vercel.
 *
 * Resolution, per company (UK-placed rows, or rows with no country whose name carries a UK legal
 * form): /search/companies?q=<name>, then exactly one result whose name key equals one of the
 * company's own keys (legal forms dropped, sector words kept — signal-match.ts) and whose type is a
 * company (ltd / plc / private-limited-guarant-nsc…). Ambiguous or no match: nothing written.
 * Then /company/{number}/filing-history?category=capital, keeping SH01 items: one event per filing
 * (transaction_id), dated by the allotment date the filing states (else the filing date).
 * SH01 also records option exercises, so event_type is 'share_allotment', never a priced round;
 * amount_usd stays NULL (the statement of capital is nominal value, not money raised).
 *
 * Rate limit: Companies House allows 600 requests / 5 minutes per key; we pace at 1 request / 600 ms.
 * Cursor companies_house walks the subjects by id across runs, then restarts.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchWithTimeout } from '@/lib/fetch-with-timeout';
import { readSyncCursor, writeSyncCursor } from '@/lib/radar/sync-cursor';
import { SIGNAL_USER_AGENT, companyKeys, loadMatchSubjects, nameKey, type MatchSubject } from './signal-match';

export const COMPANIES_HOUSE_API = 'https://api.company-information.service.gov.uk';
export const COMPANIES_HOUSE_CURSOR = 'companies_house';
const REQUEST_GAP_MS = 600;
const UK_LEGAL_FORM = /\b(limited|ltd|plc|llp)\.?\s*$/i;
const COMPANY_TYPES = new Set(['ltd', 'plc', 'private-unlimited', 'private-limited-guarant-nsc', 'private-limited-guarant-nsc-limited-exemption', 'private-limited-shares-section-30-exemption', 'old-public-company']);

export interface ChSearchItem {
  title?: string;
  company_number?: string;
  company_type?: string;
  company_status?: string;
  date_of_creation?: string;
}

export interface ChFiling {
  transaction_id?: string;
  type?: string;
  date?: string;
  category?: string;
  description?: string;
  description_values?: { date?: string; capital?: Array<{ figure?: string; currency?: string }> } | null;
}

export interface FinancingEventRow {
  company_id: string;
  event_type: 'share_allotment';
  amount_usd: null;
  amount_offered_usd: null;
  currency: string | null;
  announced_at: string;
  source: 'companies_house';
  source_url: string;
  source_id: string;
  evidence: string;
  metadata: Record<string, unknown>;
  fetched_at: string;
}

export function companiesHouseKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const k = env.COMPANIES_HOUSE_API_KEY?.trim();
  return k ? k : null;
}

/** Feed companies worth a Companies House lookup: placed in the UK, or unplaced with a UK legal form. */
export function isUkSubject(s: MatchSubject): boolean {
  const c = (s.country ?? '').toUpperCase();
  if (c === 'GB' || c === 'UK') return true;
  return !c && [s.name, ...(s.name_variations ?? [])].some(n => UK_LEGAL_FORM.test(n ?? ''));
}

/** The one search result that is this company, or null (no match, or more than one). */
export function matchChCompany(s: MatchSubject, items: ChSearchItem[]): ChSearchItem | null {
  const keys = companyKeys(s.name, s.name_variations).en;
  if (!keys.size) return null;
  const hits = items.filter(i => i.company_number && i.title && COMPANY_TYPES.has(i.company_type ?? '') && keys.has(nameKey(i.title)));
  const numbers = new Set(hits.map(h => h.company_number));
  return numbers.size === 1 ? hits[0] : null;
}

function day(raw: string | null | undefined): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw ?? '');
  return m ? m[1] : null;
}

/** SH01 filings of one company as financing events. */
export function sh01Events(companyId: string, ch: ChSearchItem, filings: ChFiling[], now = new Date()): FinancingEventRow[] {
  const out: FinancingEventRow[] = [];
  for (const f of filings) {
    if ((f.type ?? '').toUpperCase() !== 'SH01' || !f.transaction_id) continue;
    const at = day(f.description_values?.date) ?? day(f.date);
    if (!at) continue;
    const cap = (f.description_values?.capital ?? []).filter(c => c.figure && c.currency);
    out.push({
      company_id: companyId,
      event_type: 'share_allotment',
      amount_usd: null,
      amount_offered_usd: null,
      currency: cap[0]?.currency ?? null,
      announced_at: at,
      source: 'companies_house',
      source_url: `https://find-and-update.company-information.service.gov.uk/company/${ch.company_number}/filing-history`,
      source_id: `${ch.company_number}:${f.transaction_id}`,
      evidence: [
        `Companies House SH01 (return of allotment of shares) by ${ch.title} (${ch.company_number})`,
        `allotment ${at}`,
        day(f.date) ? `filed ${day(f.date)}` : null,
        cap.length ? `statement of capital ${cap.map(c => `${c.figure} ${c.currency}`).join(', ')}` : null,
      ].filter(Boolean).join('; ').slice(0, 1000),
      metadata: { company_number: ch.company_number, company_status: ch.company_status ?? null, filing_type: f.type, filed_at: day(f.date) },
      fetched_at: now.toISOString(),
    });
  }
  return out;
}

async function chGet<T>(path: string, key: string): Promise<T | null> {
  const res = await fetchWithTimeout(`${COMPANIES_HOUSE_API}${path}`, {
    headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`, Accept: 'application/json', 'User-Agent': SIGNAL_USER_AGENT },
    timeoutMs: 30_000,
    retries: 1,
  });
  await new Promise(r => setTimeout(r, REQUEST_GAP_MS));
  if (res.status === 404) return null;
  if (res.status === 429) throw new Error('Companies House rate limit (429)');
  if (!res.ok) throw new Error(`Companies House ${res.status} for ${path}`);
  return (await res.json()) as T;
}

export interface CompaniesHouseRunResult {
  skipped?: string;
  subjects: number;
  checked: number;
  matched: number;
  events: number;
  written: number;
  timedOut: boolean;
  errors: string[];
  sample: Array<{ company: string; ch: string; number: string; sh01: number }>;
}

export async function runCompaniesHouse(
  supabase: SupabaseClient,
  opts: { dryRun?: boolean; limit?: number; timeBudgetMs?: number; now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<CompaniesHouseRunResult> {
  const r: CompaniesHouseRunResult = { subjects: 0, checked: 0, matched: 0, events: 0, written: 0, timedOut: false, errors: [], sample: [] };
  const key = companiesHouseKey(opts.env);
  if (!key) return { ...r, skipped: 'COMPANIES_HOUSE_API_KEY not set' };
  const started = Date.now();
  const now = opts.now ?? new Date();
  const budget = opts.timeBudgetMs ?? 200_000;
  const cursor = await readSyncCursor<{ afterId?: string | null }>(supabase, COMPANIES_HOUSE_CURSOR);
  const all = (await loadMatchSubjects(supabase)).filter(isUkSubject).sort((a, b) => a.id.localeCompare(b.id));
  r.subjects = all.length;
  const after = cursor.state.afterId ?? '';
  const queue = all.filter(s => s.id > after).slice(0, opts.limit ?? 120);
  let lastId: string | null = null;
  for (const s of queue) {
    if (Date.now() - started > budget) { r.timedOut = true; break; }
    try {
      const search = await chGet<{ items?: ChSearchItem[] }>(`/search/companies?q=${encodeURIComponent(s.name)}&items_per_page=20`, key);
      r.checked++;
      const ch = matchChCompany(s, search?.items ?? []);
      if (ch?.company_number) {
        r.matched++;
        const hist = await chGet<{ items?: ChFiling[] }>(`/company/${encodeURIComponent(ch.company_number)}/filing-history?category=capital&items_per_page=100`, key);
        const rows = sh01Events(s.id, ch, hist?.items ?? [], now);
        r.events += rows.length;
        if (r.sample.length < 30) r.sample.push({ company: s.name, ch: ch.title ?? '', number: ch.company_number, sh01: rows.length });
        if (!opts.dryRun && rows.length) {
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
  if (!opts.dryRun) {
    const done = queue.length === 0 || (lastId !== null && lastId === queue[queue.length - 1].id && queue.length < (opts.limit ?? 120));
    try { await writeSyncCursor(supabase, COMPANIES_HOUSE_CURSOR, lastId, { afterId: done ? null : lastId, lastRunAt: now.toISOString() }); }
    catch (e) { r.errors.push(`cursor: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return r;
}
