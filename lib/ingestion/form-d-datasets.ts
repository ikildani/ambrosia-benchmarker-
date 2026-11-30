/**
 * SEC Form D data sets: the complete quarterly record of Form D filings, as structured TSV
 * (Search & Evaluation company signals, migration 201).
 *
 * Why: lib/ingestion/form-d.ts discovers Form Ds through EDGAR full-text search, which does not
 * index every Form D (Nov 30 2026: "Lassen Therapeutics" and "Nested Therapeutics" return no
 * hits; "Orna Therapeutics" returns one of its filings). The DERA Form D data sets list every
 * filing with the issuer name, CIK, state or country, industry group and amounts.
 *
 *   Source   https://www.sec.gov/files/structureddata/data/form-d-data-sets/{YYYY}q{N}_d.zip
 *            (SEC public data; sec.gov robots.txt does not disallow /files/; fair-access UA and
 *            the shared < 10 req/s throttle in company-financials.ts).
 *   Filter   primary issuer only; industry group in FORM_D_HEALTH_GROUPS (same as form-d.ts).
 *   Match    formDNameMatch 'exact' only (loose key with sector words kept), exactly one CIK for
 *            the company across every filing loaded in the run, the issuer's state or country
 *            consistent with companies.hq_country when that is known, and the CIK not already
 *            held by another company as form_d_cik. Previous names are never used (a renamed
 *            CIK is often a reverse-merger successor, not the same company).
 *   Rows     one company_financing_events row per accession through formDEventRow (form-d.ts),
 *            so source / source_id / evidence are identical to the full-text path and the
 *            upsert on (company_id, source, source_id) de-duplicates the two. companies.form_d_cik
 *            is set, so the weekly per-CIK refresh in form-d.ts keeps the company current.
 *
 * Backfill: QUARTERS_PER_RUN quarters per invocation from FORM_D_DATASETS_FROM, cursor
 * 'form_d_datasets' in radar_sync_cursors (about seven runs); after the backfill each run re-reads
 * the latest STEADY_STATE_QUARTERS closed quarters. An unpublished quarter (404) is skipped.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { strFromU8, unzipSync } from 'fflate';
import { padCik, stripCik, secGetBytes } from './company-financials';
import { FORM_D_HEALTH_GROUPS, formDEventRow, formDNameMatch, type FormDDoc, type FormDHit } from './form-d';
import { upsertFinancingEvents, type FinancingEventRow } from './company-signals';
import { loadMatchSubjects, type MatchSubject } from './signal-match';
import { readSyncCursor, writeSyncCursor } from '@/lib/radar/sync-cursor';

export const FORM_D_DATASETS_CURSOR = 'form_d_datasets';
/** Ten years plus the label horizon the backtest reads. */
export const FORM_D_DATASETS_FROM = { year: 2014, quarter: 1 } as const;
export const QUARTERS_PER_RUN = 8;
/** After the backfill: the latest closed quarters re-read each run (late filings, amendments, newly published sets). */
export const STEADY_STATE_QUARTERS = 2;
const MAX_FILINGS_PER_COMPANY = 12;

export function formDDatasetUrl(year: number, quarter: number): string {
  return `https://www.sec.gov/files/structureddata/data/form-d-data-sets/${year}q${quarter}_d.zip`;
}

// ═══════════════════════════════════════════════════════════════════════
// PARSING (pure)
// ═══════════════════════════════════════════════════════════════════════

export interface FormDDatasetFiling {
  adsh: string;
  cik: string;
  entityName: string;
  stateOrCountry: string | null;
  submissionType: string;
  fileDate: string;
  industryGroupType: string;
  dateOfFirstSale: string | null;
  yetToOccur: boolean;
  isAmendment: boolean;
  rawOffering: string | null;
  rawSold: string | null;
  sourceDataset: string;
}

/** TSV with a header row -> records keyed by header (the DERA files are tab-separated, unquoted). */
export function parseTsv(text: string): Array<Record<string, string>> {
  const lines = text.split(/\r?\n/);
  const header = (lines.shift() ?? '').split('\t').map(h => h.trim());
  const out: Array<Record<string, string>> = [];
  for (const line of lines) {
    if (!line) continue;
    const cells = line.split('\t');
    const rec: Record<string, string> = {};
    for (let i = 0; i < header.length; i++) rec[header[i]] = (cells[i] ?? '').trim();
    out.push(rec);
  }
  return out;
}

const MONTHS: Record<string, string> = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

/** '29-MAR-2024' or '2017-06-16 16:56:40' -> '2024-03-29' / '2017-06-16'; null otherwise. */
export function datasetDate(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim();
  let m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (m) return m[1];
  m = /^(\d{1,2})-([A-Z]{3})-(\d{4})$/i.exec(s);
  if (m && MONTHS[m[2].toUpperCase()]) return `${m[3]}-${MONTHS[m[2].toUpperCase()]}-${m[1].padStart(2, '0')}`;
  return null;
}

/** Health-care Form D filings (primary issuer) from one quarterly zip. */
export function parseFormDDataset(zip: Uint8Array, label: string): FormDDatasetFiling[] {
  const files = unzipSync(zip, { filter: f => /(FORMDSUBMISSION|ISSUERS|OFFERING)\.tsv$/i.test(f.name) });
  const read = (name: string) => {
    const key = Object.keys(files).find(k => k.toUpperCase().endsWith(`${name}.TSV`));
    if (!key) throw new Error(`${label}: ${name}.tsv missing`);
    return parseTsv(strFromU8(files[key]));
  };
  const offerings = new Map<string, Record<string, string>>();
  for (const r of read('OFFERING')) if (FORM_D_HEALTH_GROUPS.has(r.INDUSTRYGROUPTYPE)) offerings.set(r.ACCESSIONNUMBER, r);
  const submissions = new Map<string, Record<string, string>>();
  for (const r of read('FORMDSUBMISSION')) if (offerings.has(r.ACCESSIONNUMBER)) submissions.set(r.ACCESSIONNUMBER, r);
  const out: FormDDatasetFiling[] = [];
  for (const r of read('ISSUERS')) {
    if (r.IS_PRIMARYISSUER_FLAG !== 'YES') continue;
    const o = offerings.get(r.ACCESSIONNUMBER);
    const s = submissions.get(r.ACCESSIONNUMBER);
    const fileDate = datasetDate(s?.FILING_DATE);
    if (!o || !s || !fileDate || !r.CIK || !r.ENTITYNAME) continue;
    out.push({
      adsh: r.ACCESSIONNUMBER,
      cik: stripCik(r.CIK),
      entityName: r.ENTITYNAME,
      stateOrCountry: r.STATEORCOUNTRY || null,
      submissionType: s.SUBMISSIONTYPE || 'D',
      fileDate,
      industryGroupType: o.INDUSTRYGROUPTYPE,
      dateOfFirstSale: datasetDate(o.SALE_DATE),
      yetToOccur: /^true$/i.test(o.YETTOOCCUR ?? ''),
      isAmendment: /^true$/i.test(o.ISAMENDMENT ?? ''),
      rawOffering: o.TOTALOFFERINGAMOUNT || null,
      rawSold: o.TOTALAMOUNTSOLD || null,
      sourceDataset: label,
    });
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════
// MATCHING (pure)
// ═══════════════════════════════════════════════════════════════════════

const US_STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR VI GU'.split(' '));

/** True when the issuer address and the company's known HQ country agree on US vs non-US. */
export function countryConsistent(hqCountry: string | null | undefined, states: Iterable<string | null>): boolean {
  const hq = (hqCountry ?? '').trim().toUpperCase();
  if (!hq || hq.length !== 2) return true;
  const list = [...states].filter((s): s is string => !!s);
  if (!list.length) return true;
  const us = list.some(s => US_STATES.has(s.toUpperCase()));
  return (hq === 'US') === us;
}

export interface FormDDatasetMatch {
  companyId: string;
  cik: string;
  filings: FormDDatasetFiling[];
}

export interface FormDDatasetMatchResult {
  matches: FormDDatasetMatch[];
  ambiguous: number;
  countryRejected: number;
  cikTaken: number;
}

/**
 * One CIK per company: every loaded filing whose issuer name exactly matches one of the
 * company's names, all from one CIK. `takenCiks` maps form_d_cik -> company already holding it.
 */
export function matchFormDDatasets(
  subjects: Array<Pick<MatchSubject, 'id' | 'name' | 'name_variations' | 'country'> & { form_d_cik?: string | null }>,
  filings: FormDDatasetFiling[],
  takenCiks: ReadonlyMap<string, string> = new Map(),
): FormDDatasetMatchResult {
  // Index filings by the first word of the loose key so each company checks a short list.
  const byFirst = new Map<string, FormDDatasetFiling[]>();
  const firstWord = (n: string) => n.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim().split(/\s+/)[0] ?? '';
  for (const f of filings) {
    const w = firstWord(f.entityName);
    if (w.length < 2) continue;
    const list = byFirst.get(w);
    if (list) list.push(f); else byFirst.set(w, [f]);
  }
  const res: FormDDatasetMatchResult = { matches: [], ambiguous: 0, countryRejected: 0, cikTaken: 0 };
  for (const s of subjects) {
    const names = [s.name, ...(s.name_variations ?? [])].filter((n): n is string => !!n);
    const cands = new Set<FormDDatasetFiling>();
    for (const n of names) for (const f of byFirst.get(firstWord(n)) ?? []) cands.add(f);
    const byCik = new Map<string, FormDDatasetFiling[]>();
    for (const f of cands) {
      if (formDNameMatch(f.entityName, names) !== 'exact') continue;
      const list = byCik.get(f.cik);
      if (list) list.push(f); else byCik.set(f.cik, [f]);
    }
    if (byCik.size === 0) continue;
    if (byCik.size > 1) { res.ambiguous++; continue; }
    const [cik, list] = [...byCik.entries()][0];
    if (s.form_d_cik && stripCik(s.form_d_cik) !== cik) { res.ambiguous++; continue; }
    const holder = takenCiks.get(cik);
    if (holder && holder !== s.id) { res.cikTaken++; continue; }
    if (!countryConsistent(s.country, list.map(f => f.stateOrCountry))) { res.countryRejected++; continue; }
    const seen = new Set<string>();
    const filingsSorted = list
      .filter(f => (seen.has(f.adsh) ? false : (seen.add(f.adsh), true)))
      .sort((a, b) => b.fileDate.localeCompare(a.fileDate))
      .slice(0, MAX_FILINGS_PER_COMPANY);
    res.matches.push({ companyId: s.id, cik, filings: filingsSorted });
  }
  return res;
}

/** A data-set filing as the (hit, doc) pair formDEventRow takes. */
export function datasetHitAndDoc(f: FormDDatasetFiling): { hit: FormDHit; doc: FormDDoc } {
  const money = (raw: string | null) => {
    if (raw == null || raw === '') return null;
    const n = Number(raw.replace(/[$,\s]/g, ''));
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const amendment = f.isAmendment || f.submissionType === 'D/A';
  return {
    hit: { adsh: f.adsh, cik: f.cik, filerName: f.entityName, form: amendment ? 'D/A' : 'D', fileDate: f.fileDate, primaryDoc: 'primary_doc.xml' },
    doc: {
      submissionType: f.submissionType,
      entityName: f.entityName,
      cik: f.cik,
      stateOrCountry: f.stateOrCountry,
      industryGroupType: f.industryGroupType,
      dateOfFirstSale: f.dateOfFirstSale,
      yetToOccur: f.yetToOccur,
      isAmendment: f.isAmendment,
      totalOfferingAmount: money(f.rawOffering),
      totalOfferingIndefinite: /indefinite/i.test(f.rawOffering ?? ''),
      totalAmountSold: money(f.rawSold),
      rawOffering: f.rawOffering,
      rawSold: f.rawSold,
    },
  };
}

export function datasetEventRows(
  m: FormDDatasetMatch,
  names: Array<string | null | undefined>,
  now = new Date(),
): FinancingEventRow[] {
  const rows: FinancingEventRow[] = [];
  for (const f of m.filings) {
    const { hit, doc } = datasetHitAndDoc(f);
    const row = formDEventRow(m.companyId, names, hit, doc, now);
    if (row) rows.push({ ...row, metadata: { ...row.metadata, dataset: f.sourceDataset } });
  }
  return rows;
}

// ═══════════════════════════════════════════════════════════════════════
// QUARTERS + RUNNER
// ═══════════════════════════════════════════════════════════════════════

export interface Quarter { year: number; quarter: number }

export function nextQuarter(q: Quarter): Quarter {
  return q.quarter === 4 ? { year: q.year + 1, quarter: 1 } : { year: q.year, quarter: q.quarter + 1 };
}

export function quarterLabel(q: Quarter): string {
  return `${q.year}q${q.quarter}`;
}

export function parseQuarterLabel(s: string | null | undefined): Quarter | null {
  const m = /^(\d{4})q([1-4])$/.exec(s ?? '');
  return m ? { year: Number(m[1]), quarter: Number(m[2]) } : null;
}

/** The last quarter that can be published by `now` (data sets appear after the quarter closes). */
export function lastClosedQuarter(now: Date): Quarter {
  const q = Math.floor(now.getUTCMonth() / 3) + 1;
  return q === 1 ? { year: now.getUTCFullYear() - 1, quarter: 4 } : { year: now.getUTCFullYear(), quarter: q - 1 };
}

/**
 * Quarters for this run: the next QUARTERS_PER_RUN from the cursor during the backfill; after
 * it, the latest STEADY_STATE_QUARTERS closed quarters (late filings and amendments land there).
 */
export function quartersForRun(cursor: string | null, now: Date, perRun = QUARTERS_PER_RUN): { quarters: Quarter[]; backfillDone: boolean } {
  const last = lastClosedQuarter(now);
  const cmp = (a: Quarter, b: Quarter) => a.year - b.year || a.quarter - b.quarter;
  let start = parseQuarterLabel(cursor);
  if (start && cmp(start, last) > 0) start = null;
  const backfillDone = !!cursor && !start;
  if (backfillDone) {
    const out: Quarter[] = [];
    let q = last;
    for (let i = 0; i < STEADY_STATE_QUARTERS; i++) {
      out.unshift(q);
      q = q.quarter === 1 ? { year: q.year - 1, quarter: 4 } : { year: q.year, quarter: q.quarter - 1 };
    }
    return { quarters: out, backfillDone };
  }
  const out: Quarter[] = [];
  let q: Quarter = start ?? { ...FORM_D_DATASETS_FROM };
  while (out.length < perRun && cmp(q, last) <= 0) { out.push(q); q = nextQuarter(q); }
  return { quarters: out, backfillDone: false };
}

export interface FormDDatasetsRunResult {
  quarters: string[];
  missingQuarters: string[];
  filings: number;
  subjects: number;
  matched: number;
  newCompanies: number;
  events: number;
  written: number;
  ambiguous: number;
  countryRejected: number;
  cikTaken: number;
  nextCursor: string | null;
  timedOut: boolean;
  errors: string[];
  sample: Array<{ company: string; cik: string; filings: number; latest: string }>;
}

export async function runFormDDatasets(
  supabase: SupabaseClient,
  opts: { dryRun?: boolean; now?: Date; timeBudgetMs?: number; quarters?: Quarter[]; fetchZip?: (url: string) => Promise<Uint8Array | null> } = {},
): Promise<FormDDatasetsRunResult> {
  const started = Date.now();
  const now = opts.now ?? new Date();
  const budget = opts.timeBudgetMs ?? 200_000;
  const fetchZip = opts.fetchZip ?? ((url: string) => secGetBytes(url, 90_000));
  const r: FormDDatasetsRunResult = {
    quarters: [], missingQuarters: [], filings: 0, subjects: 0, matched: 0, newCompanies: 0, events: 0, written: 0,
    ambiguous: 0, countryRejected: 0, cikTaken: 0, nextCursor: null, timedOut: false, errors: [], sample: [],
  };
  const cursor = await readSyncCursor<{ backfillDone?: boolean }>(supabase, FORM_D_DATASETS_CURSOR);
  const plan = opts.quarters ? { quarters: opts.quarters, backfillDone: false } : quartersForRun(cursor.cursor, now);

  const filings: FormDDatasetFiling[] = [];
  let lastLoaded: Quarter | null = null;
  for (const q of plan.quarters) {
    if (Date.now() - started > budget * 0.6) { r.timedOut = true; break; }
    const label = quarterLabel(q);
    try {
      const zip = await fetchZip(formDDatasetUrl(q.year, q.quarter));
      if (!zip) { r.missingQuarters.push(label); lastLoaded = q; continue; }
      filings.push(...parseFormDDataset(zip, label));
      r.quarters.push(label);
      lastLoaded = q;
    } catch (e) {
      r.errors.push(`${label}: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
      break;
    }
  }
  r.filings = filings.length;

  const subjects = await loadMatchSubjects(supabase);
  r.subjects = subjects.length;
  const ids = subjects.map(s => s.id);
  const formDCik = new Map<string, string | null>();
  const taken = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 500) {
    const { data, error } = await supabase.from('companies').select('id, form_d_cik').in('id', ids.slice(i, i + 500)).not('form_d_cik', 'is', null);
    if (error) { r.errors.push(`form_d_cik read: ${error.message}`); return r; }
    for (const row of (data ?? []) as Array<{ id: string; form_d_cik: string }>) {
      formDCik.set(row.id, row.form_d_cik);
      taken.set(stripCik(row.form_d_cik), row.id);
    }
  }
  const res = matchFormDDatasets(subjects.map(s => ({ ...s, form_d_cik: formDCik.get(s.id) ?? null })), filings, taken);
  r.ambiguous = res.ambiguous;
  r.countryRejected = res.countryRejected;
  r.cikTaken = res.cikTaken;
  const byId = new Map(subjects.map(s => [s.id, s]));

  for (const m of res.matches) {
    const s = byId.get(m.companyId);
    if (!s) continue;
    const rows = datasetEventRows(m, [s.name, ...(s.name_variations ?? [])], now);
    if (!rows.length) continue;
    r.matched++;
    r.events += rows.length;
    if (!formDCik.has(s.id)) r.newCompanies++;
    if (r.sample.length < 30) r.sample.push({ company: s.name, cik: padCik(m.cik), filings: rows.length, latest: rows[0].announced_at });
    if (opts.dryRun) continue;
    const up = await upsertFinancingEvents(supabase, rows);
    if (up.error) { r.errors.push(`${s.name}: ${up.error}`); continue; }
    r.written += up.written;
    if (!formDCik.has(s.id)) {
      const { error } = await supabase.from('companies').update({ form_d_cik: m.cik, form_d_checked_at: now.toISOString() }).eq('id', s.id).is('form_d_cik', null);
      if (error) r.errors.push(`${s.name} form_d_cik: ${error.message}`);
    }
  }

  if (!opts.dryRun && !opts.quarters && lastLoaded && !r.errors.length) {
    const next = nextQuarter(lastLoaded);
    const last = lastClosedQuarter(now);
    const done = plan.backfillDone || next.year > last.year || (next.year === last.year && next.quarter > last.quarter);
    r.nextCursor = done ? 'done' : quarterLabel(nextQuarter(lastLoaded));
    await writeSyncCursor(supabase, FORM_D_DATASETS_CURSOR, r.nextCursor, { backfillDone: done, lastQuarters: r.quarters, matched: r.matched });
  }
  return r;
}
