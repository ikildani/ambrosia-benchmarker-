/**
 * Shared pieces of the free company-signal sources (migration 189): HKEX announcements
 * (lib/ingestion/hkex-signals.ts) and SEC Form D (lib/ingestion/form-d.ts).
 *
 * company_financing_events holds one row per primary-source financing document. A row is never
 * written without a source_url and verbatim evidence (the announcement title, or the Form D
 * fields as filed).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export type FinancingEventType =
  | 'placing' | 'share_subscription' | 'rights_issue' | 'open_offer' | 'convertible_bonds'
  | 'form_d' | 'form_d_amendment';

export type FinancingSource = 'hkex_announcement' | 'sec_form_d';

export interface FinancingEventRow {
  company_id: string;
  event_type: FinancingEventType;
  /** Amount raised in USD (Form D totalAmountSold); null when the source does not state one. */
  amount_usd: number | null;
  /** Amount offered in USD (Form D totalOfferingAmount); null when indefinite or unstated. */
  amount_offered_usd: number | null;
  currency: string | null;
  /** Date the document became public (point-in-time features key on this). */
  announced_at: string;
  source: FinancingSource;
  source_url: string;
  /** HKEX NEWS_ID or SEC accession number; unique per source. */
  source_id: string;
  evidence: string;
  industry_group: string | null;
  filer_cik: string | null;
  metadata: Record<string, unknown>;
  fetched_at: string;
}

/** Event types that are amendments of an earlier event; never counted as a new raise. */
export const AMENDMENT_EVENT_TYPES: ReadonlySet<string> = new Set(['form_d_amendment']);

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Decode the HTML entities HKEX and SEC put in titles (&#x27; &#x2f; &amp; &#39;). */
export function decodeHtmlEntities(s: string): string {
  return (s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? m;
  });
}

/** Rows that satisfy the evidence invariant; anything else is dropped before a write. */
export function validFinancingRows(rows: FinancingEventRow[]): FinancingEventRow[] {
  return rows.filter(r => r.company_id && r.source_url && /^https:\/\//.test(r.source_url) && r.source_id && r.evidence?.trim() && /^\d{4}-\d{2}-\d{2}$/.test(r.announced_at));
}

export async function upsertFinancingEvents(supabase: SupabaseClient, rows: FinancingEventRow[]): Promise<{ written: number; error?: string }> {
  const valid = validFinancingRows(rows);
  if (valid.length === 0) return { written: 0 };
  const { error } = await supabase.from('company_financing_events').upsert(valid, { onConflict: 'company_id,source,source_id' });
  if (error) return { written: 0, error: error.message };
  return { written: valid.length };
}

/** True when migration 189 is applied (the table answers a head count). */
export async function companySignalsSchemaReady(supabase: SupabaseClient): Promise<{ ready: boolean; error?: string }> {
  const { error } = await supabase.from('company_financing_events').select('id', { count: 'exact', head: true }).limit(1);
  if (error) return { ready: false, error: error.message || 'company_financing_events unreadable' };
  return { ready: true };
}

export type CompanySignalsMode =
  | 'financials' | 'hkex' | 'hkex_match' | 'hkex_announcements' | 'form_d'
  // 198: company signals v2
  | 'enrich' | 'deal_signals' | 'listings' | 'edgar_index' | 'nih_grants'
  // 201: SEC Form D quarterly data sets
  | 'form_d_datasets'
  // 207: UK Companies House SH01 (no-op without COMPANIES_HOUSE_API_KEY); listing dates from primary records
  | 'companies_house' | 'listing_dates'
  // 209: BODACC capital increases; financing rounds in stored wire press releases
  | 'bodacc' | 'pr_financing';
export const COMPANY_SIGNAL_MODES: readonly CompanySignalsMode[] = [
  'financials', 'hkex', 'hkex_match', 'hkex_announcements', 'form_d',
  'enrich', 'deal_signals', 'listings', 'edgar_index', 'nih_grants', 'form_d_datasets', 'companies_house', 'listing_dates',
  'bodacc', 'pr_financing',
];

/**
 * Mode of an unparameterized /api/cron/company-financials run (every 2 h at :20) by UTC hour:
 * financials at 00 and 12, the v2 enrichment pass (deal signals + one of listings / EDGAR filer
 * index / NIH grants, migration 198) at 06 and 18, HKEX and Form D in the hours between. The
 * 10:00 Form D slot reads the SEC Form D quarterly data sets (migration 201) instead of searching.
 */
export function modeForHour(hour: number): CompanySignalsMode {
  const h = ((Math.trunc(hour) % 24) + 24) % 24;
  if (h % 6 === 2) return 'hkex';
  if (h === 10) return 'form_d_datasets';
  if (h % 6 === 4) return 'form_d';
  if (h === 6 || h === 18) return 'enrich';
  return 'financials';
}

export const LISTINGS_CURSOR = 'company_listings';
export const LISTINGS_REFRESH_DAYS = 7;

/**
 * Which slow source an 'enrich' run takes after the deal signals: the weekly exchange-list
 * refresh when due; else the 18:00 run takes NIH grants and the 06:00 run the EDGAR filer index
 * while never-checked companies remain (NIH otherwise). With a Companies House key (207), the
 * 18:00 run on even days takes Companies House instead of NIH. The Sunday 06:00 run fills listing
 * dates of undated listings (listing-dates.ts) instead of the EDGAR index. The Wednesday and Saturday
 * 06:00 runs take BODACC capital increases (209, bodacc.ts) instead.
 */
export function enrichStep(
  state: { listingsRunAt?: string | null; edgarPending: number; companiesHouseKey?: boolean },
  now = new Date(),
): 'listings' | 'edgar_index' | 'nih_grants' | 'companies_house' | 'listing_dates' | 'bodacc' {
  const last = state.listingsRunAt ? Date.parse(state.listingsRunAt) : 0;
  if (!last || now.getTime() - last > LISTINGS_REFRESH_DAYS * 86_400_000) return 'listings';
  if (now.getUTCHours() >= 12) return state.companiesHouseKey && now.getUTCDate() % 2 === 0 ? 'companies_house' : 'nih_grants';
  if (now.getUTCDay() === 0) return 'listing_dates';
  if (now.getUTCDay() === 3 || now.getUTCDay() === 6) return 'bodacc';
  return state.edgarPending > 0 ? 'edgar_index' : 'nih_grants';
}
