/**
 * Listing dates for company_listings rows whose exchange list states none (migration 207).
 *
 * SSE, SZSE, TWSE and TPEx lists carry the listing date (listings.ts). For the rest, each date comes
 * from the exchange's or regulator's own primary record, never inferred:
 *
 *   HKEX                 HKEXnews New Listing Report, one workbook per year ("Date of Listing" per
 *                        stock code). The 2020+ reports are .xlsx; 2012-2019 are legacy .xls (BIFF8),
 *                        read with the small reader in ./xls.ts.
 *   NASDAQ / NYSE /      SEC EDGAR submissions of the listing's CIK: the filing date of the first Form
 *   NYSE_AMERICAN / CBOE 8-A12B ("registration of securities on a national securities exchange"),
 *                        and the IPO's final prospectus (424B4 / 424B1) within 400 days after it, which
 *                        dates the listing. Taken only when it is the IPO: no periodic report or Exchange
 *                        Act registration (10-K/10-Q/20-F/40-F/20FR12B…) before it (else an uplisting, a debt
 *                        registration of an old issuer like Pfizer, or a transfer) and the CIK was not a
 *                        blank-check company then (a SPAC's IPO is not the biotech's listing). Those, direct
 *                        listings / de-SPACs without a prospectus, and pre-EDGAR issuers stay undated. A
 *                        reverse merger keeps the public shell's IPO date (the registrant's listing).
 *   ASX                  ASX company header (asx.api.markitdigital.com, the asx.com.au data service):
 *                        dateListed.
 *
 * Not fillable from here, left undated and reported: KRX (KIND and data.krx.co.kr refuse automated
 * clients / require a login), JPX (only recent new listings are published), Euronext, SIX, TSX, OTC.
 *
 * Writes only listed_at (+ listed_at_source / listed_at_source_url) on rows whose listed_at is NULL,
 * so a rerun is a no-op for filled rows; the weekly list refresh no longer overwrites a filled date.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchWithTimeout } from '@/lib/fetch-with-timeout';
import { secGetJson } from './company-financials';
import { readXlsxRows } from './listings';
import { readXlsRows } from './xls';
import { SIGNAL_USER_AGENT } from './signal-match';

export const HKEX_NLR_URL = (year: number) =>
  `https://www2.hkexnews.hk/-/media/HKEXnews/Homepage/New-Listings/New-Listing-Information/New-Listing-Report/Main/NLR${year}_Eng.xlsx`;
export const HKEX_NLR_FIRST_YEAR = 2012;
export const ASX_HEADER_URL = (code: string) => `https://asx.api.markitdigital.com/asx-research/1.0/companies/${encodeURIComponent(code.toLowerCase())}/header`;
export const SEC_EXCHANGES = new Set(['NASDAQ', 'NYSE', 'NYSE_AMERICAN', 'CBOE']);

export interface DatedListing { listedAt: string; source: string; sourceUrl: string; note?: string }

// ── pure ────────────────────────────────────────────────────────────────────

/** Excel serial day (1900 date system) or dd/mm/yyyy text -> YYYY-MM-DD. */
export function excelDate(raw: string | number | null | undefined): string | null {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim();
  if (/^\d{4,5}(\.\d+)?$/.test(s)) {
    const n = Math.floor(Number(s));
    if (n < 20000 || n > 80000) return null;
    return new Date(Date.UTC(1899, 11, 30) + n * 86_400_000).toISOString().slice(0, 10);
  }
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s);
  if (!m) return null;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const d = new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[1])));
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/**
 * Stock code -> listing date from one New Listing Report sheet. The header row names the columns
 * ("Stock Code", "Date of Listing"); continuation rows (a '"' ditto mark in the code column) are skipped.
 */
export function parseHkexNlr(rows: string[][]): Map<string, { listedAt: string; name: string }> {
  const out = new Map<string, { listedAt: string; name: string }>();
  let codeCol = -1;
  let dateCol = -1;
  let nameCol = -1;
  for (const r of rows) {
    const cells = r.map(c => String(c ?? '').replace(/\s+/g, ' ').trim());
    if (codeCol < 0) {
      const ci = cells.findIndex(c => /^stock code$/i.test(c));
      const di = cells.findIndex(c => /^date of listing/i.test(c));
      if (ci >= 0 && di >= 0) { codeCol = ci; dateCol = di; nameCol = cells.findIndex(c => /^company name/i.test(c)); }
      continue;
    }
    const code = cells[codeCol];
    if (!/^\d{1,5}$/.test(code)) continue;
    const at = excelDate(cells[dateCol]);
    if (!at) continue;
    const key = code.padStart(5, '0');
    // A code reused after a delisting: keep the latest listing in this report (reports are per year).
    const cur = out.get(key);
    if (!cur || at > cur.listedAt) out.set(key, { listedAt: at, name: nameCol >= 0 ? cells[nameCol] : '' });
  }
  return out;
}

export interface SecSubmissions {
  name?: string;
  formerNames?: Array<{ name?: string; from?: string; to?: string }>;
  filings?: { recent?: SecFilingCols; files?: Array<{ name: string }> };
}

// Periodic reports and Exchange Act registrations: either one before the 8-A12B means already public.
const PERIODIC = new Set(['10-K', '10-K405', '10-KSB', '10-Q', '10-QSB', '20-F', '40-F', '10-12B', '10-12G', '20FR12B', '20FR12G', '40FR12B', '40FR12G']);
// SPAC names: "... Acquisition Corp", or a numbered series ("Vickers Vantage Corp. I", "Social Capital Suvretta Holdings Corp. III").
const BLANK_CHECK = /\b(acquisition|blank check|spac|merger corp)\b|\b(corp|corporation|inc|ltd|limited|co|holdings)\.?,?\s+(i{1,3}|iv|v|vi{1,3}|ix|x)\.?$/i;

/**
 * The IPO listing date from all of a CIK's filings: the first 8-A12B, unless a periodic report
 * precedes it (already public) or the registrant then carried a blank-check name.
 */
export function ipoFrom8a12b(cols: SecFilingCols[], formerNames: SecSubmissions['formerNames'] = []): { date: string; accession: string } | { rejected: string } | null {
  let first: { date: string; accession: string } | null = null;
  for (const c of cols) { const b = first8a12b(c); if (b && (!first || b.date < first.date)) first = b; }
  if (!first) return null;
  for (const c of cols) {
    const forms = c.form ?? [];
    for (let i = 0; i < forms.length; i++) {
      const d = c.filingDate?.[i];
      if (d && d < first.date && PERIODIC.has(forms[i])) return { rejected: `periodic report ${forms[i]} on ${d} before the first 8-A12B (${first.date})` };
    }
  }
  const spac = (formerNames ?? []).find(f => BLANK_CHECK.test(f.name ?? '') && (f.to ?? '9999') >= first!.date);
  if (spac) return { rejected: `8-A12B ${first.date} filed as blank-check company "${spac.name}"` };
  // The 8-A12B is often filed with the S-1, weeks or months before pricing; the IPO is dated by the
  // final prospectus (424B4 / 424B1, filed within two business days of pricing) that follows it within
  // 400 days. No such prospectus (direct listing, de-SPAC, relisting after a stock merger): undated.
  const limit = new Date(Date.parse(first.date) + 400 * 86_400_000).toISOString().slice(0, 10);
  let prospectus: { date: string; accession: string } | null = null;
  for (const c of cols) {
    const forms = c.form ?? [];
    for (let i = 0; i < forms.length; i++) {
      const d = c.filingDate?.[i];
      if (!d || (forms[i] !== '424B4' && forms[i] !== '424B1') || d < first.date || d > limit) continue;
      if (!prospectus || d < prospectus.date) prospectus = { date: d, accession: c.accessionNumber?.[i] ?? '' };
    }
  }
  return prospectus ?? { rejected: `no final prospectus within 400 days of the first 8-A12B (${first.date})` };
}
export interface SecFilingCols { form?: string[]; filingDate?: string[]; accessionNumber?: string[] }

/** Earliest Form 8-A12B in a submissions column set. */
export function first8a12b(cols: SecFilingCols | undefined): { date: string; accession: string } | null {
  let best: { date: string; accession: string } | null = null;
  const forms = cols?.form ?? [];
  for (let i = 0; i < forms.length; i++) {
    if (forms[i] !== '8-A12B') continue;
    const date = cols?.filingDate?.[i];
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (!best || date < best.date) best = { date, accession: cols?.accessionNumber?.[i] ?? '' };
  }
  return best;
}

/** CIK of a SEC-sourced listing: the evidence states it ("CIK 318154 = AMGN on Nasdaq"). */
export function listingCik(evidence: string | null | undefined, companyCik: string | null | undefined): string | null {
  const m = /CIK (\d{1,10})\b/.exec(evidence ?? '');
  const c = m?.[1] ?? companyCik ?? null;
  return c ? c.replace(/^0+/, '') : null;
}

// ── network ─────────────────────────────────────────────────────────────────

export async function fetchHkexNlr(year: number): Promise<Map<string, { listedAt: string; name: string }>> {
  const res = await fetchWithTimeout(HKEX_NLR_URL(year), { headers: { 'User-Agent': SIGNAL_USER_AGENT }, timeoutMs: 60_000, retries: 1 });
  if (!res.ok) throw new Error(`HKEX NLR ${year}: ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  // .xlsx is a zip ("PK"); the 2012-2019 reports are OLE2 compound files (D0 CF 11 E0).
  const rows = buf[0] === 0x50 && buf[1] === 0x4b ? readXlsxRows(buf) : readXlsRows(buf);
  return parseHkexNlr(rows);
}

export async function secFirstListing(cik: string): Promise<DatedListing | null> {
  const pad = cik.padStart(10, '0');
  const sub = await secGetJson<SecSubmissions>(`https://data.sec.gov/submissions/CIK${pad}.json`);
  if (!sub) return null;
  const cols: SecFilingCols[] = [sub.filings?.recent ?? {}];
  for (const f of sub.filings?.files ?? []) {
    const older = await secGetJson<SecFilingCols>(`https://data.sec.gov/submissions/${f.name}`);
    if (older) cols.push(older);
  }
  const best = ipoFrom8a12b(cols, sub.formerNames);
  if (!best || 'rejected' in best) return null;
  const acc = best.accession.replace(/-/g, '');
  return {
    listedAt: best.date,
    source: 'sec_8a12b',
    sourceUrl: acc ? `https://www.sec.gov/Archives/edgar/data/${cik}/${acc}/` : `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${pad}&type=8-A12B`,
    note: `IPO dated by first Form 8-A12B / final prospectus ${best.date}`,
  };
}

export async function asxListing(code: string): Promise<DatedListing | null> {
  const res = await fetchWithTimeout(ASX_HEADER_URL(code), { headers: { 'User-Agent': SIGNAL_USER_AGENT, Accept: 'application/json' }, timeoutMs: 20_000, retries: 1 });
  await new Promise(r => setTimeout(r, 500));
  if (!res.ok) return null;
  const j = (await res.json()) as { data?: { dateListed?: string; symbol?: string } };
  const d = /^(\d{4}-\d{2}-\d{2})/.exec(j.data?.dateListed ?? '')?.[1];
  if (!d || (j.data?.symbol ?? '').toUpperCase() !== code.toUpperCase()) return null;
  return { listedAt: d, source: 'asx_company_header', sourceUrl: `https://www.asx.com.au/markets/trade-our-cash-market/overview/equities/${code.toUpperCase()}` };
}

// ── runner ──────────────────────────────────────────────────────────────────

export interface ListingDatesResult {
  candidates: Record<string, number>;
  filled: Record<string, number>;
  written: number;
  errors: string[];
  timedOut: boolean;
  sample: Array<{ exchange: string; ticker: string; name: string; listedAt: string; source: string }>;
}

interface Row { id: string; exchange: string; ticker: string; listed_name: string; evidence: string; companies: { cik: string | null; sec_cik: string | null } | null }

export async function runListingDates(
  supabase: SupabaseClient,
  opts: { dryRun?: boolean; exchanges?: string[]; timeBudgetMs?: number; hkexYears?: number[]; onRow?: (r: Row, d: DatedListing) => void } = {},
): Promise<ListingDatesResult> {
  const started = Date.now();
  const budget = opts.timeBudgetMs ?? 220_000;
  const r: ListingDatesResult = { candidates: {}, filled: {}, written: 0, errors: [], timedOut: false, sample: [] };
  const want = new Set(opts.exchanges ?? ['HKEX', 'NASDAQ', 'NYSE', 'NYSE_AMERICAN', 'CBOE', 'ASX']);
  const rows: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('company_listings')
      .select('id, exchange, ticker, listed_name, evidence, companies(cik, sec_cik)')
      .is('listed_at', null).eq('listing_status', 'listed').in('exchange', [...want])
      .order('id').range(from, from + 999);
    if (error) throw new Error(`company_listings: ${error.message}`);
    rows.push(...((data ?? []) as unknown as Row[]));
    if ((data ?? []).length < 1000) break;
  }
  for (const x of rows) r.candidates[x.exchange] = (r.candidates[x.exchange] ?? 0) + 1;

  const updates: Array<{ row: Row; d: DatedListing }> = [];
  const take = (row: Row, d: DatedListing | null) => {
    if (!d) return;
    updates.push({ row, d });
    r.filled[row.exchange] = (r.filled[row.exchange] ?? 0) + 1;
    opts.onRow?.(row, d);
    if (r.sample.length < 40) r.sample.push({ exchange: row.exchange, ticker: row.ticker, name: row.listed_name, listedAt: d.listedAt, source: d.source });
  };

  // HKEX: one workbook per year, newest first; a code takes the latest year it appears in.
  const hk = rows.filter(x => x.exchange === 'HKEX');
  if (hk.length) {
    const now = new Date().getUTCFullYear();
    const years = opts.hkexYears ?? Array.from({ length: now - HKEX_NLR_FIRST_YEAR + 1 }, (_, i) => now - i);
    const byCode = new Map<string, { listedAt: string; name: string; year: number }>();
    for (const y of years) {
      try {
        for (const [code, v] of await fetchHkexNlr(y)) if (!byCode.has(code)) byCode.set(code, { ...v, year: y });
      } catch (e) { r.errors.push(e instanceof Error ? e.message : String(e)); }
      await new Promise(res => setTimeout(res, 1000));
    }
    for (const row of hk) {
      const hit = byCode.get(row.ticker.padStart(5, '0'));
      if (hit) take(row, { listedAt: hit.listedAt, source: 'hkex_new_listing_report', sourceUrl: HKEX_NLR_URL(hit.year), note: `${hit.name} listed ${hit.listedAt} (NLR ${hit.year})` });
    }
  }

  // SEC exchanges: one submissions lookup per CIK.
  const secCache = new Map<string, DatedListing | null>();
  for (const row of rows.filter(x => SEC_EXCHANGES.has(x.exchange))) {
    if (Date.now() - started > budget) { r.timedOut = true; break; }
    const cik = listingCik(row.evidence, row.companies?.cik ?? row.companies?.sec_cik);
    if (!cik) continue;
    try {
      if (!secCache.has(cik)) secCache.set(cik, await secFirstListing(cik));
      take(row, secCache.get(cik) ?? null);
    } catch (e) { if (r.errors.length < 20) r.errors.push(e instanceof Error ? e.message : String(e)); }
  }

  for (const row of rows.filter(x => x.exchange === 'ASX')) {
    if (Date.now() - started > budget) { r.timedOut = true; break; }
    try { take(row, await asxListing(row.ticker)); }
    catch (e) { if (r.errors.length < 20) r.errors.push(e instanceof Error ? e.message : String(e)); }
  }

  if (!opts.dryRun) {
    for (const { row, d } of updates) {
      const { error } = await supabase.from('company_listings')
        .update({ listed_at: d.listedAt, listed_at_source: d.source, listed_at_source_url: d.sourceUrl })
        .eq('id', row.id).is('listed_at', null);
      if (error) { r.errors.push(`update ${row.exchange}:${row.ticker}: ${error.message}`); if (/column/.test(error.message)) break; }
      else r.written++;
    }
  }
  return r;
}
