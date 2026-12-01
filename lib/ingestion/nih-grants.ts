/**
 * NIH awards to companies (Search & Evaluation company signals, company_grants; migrations 198, 206).
 *
 * NIH RePORTER publishes every award with the organization's legal name, type, state/country,
 * amount and notice date (free API, no key, ~1 request/second). Small private biotechs rarely file
 * anything else, so for them an award is often the only primary-source funding evidence.
 *
 *   198  SBIR (R43/R44, U43/U44, SB1) and STTR (R41/R42) awards, FY 2008 onward.
 *   206  every award to a "Domestic For-Profits" organization (SBIR/STTR, R&D contracts N01/N43/N44
 *        /75N, cooperative agreements, research grants), plus awards to organizations in the main
 *        non-US biotech countries (RePORTER gives foreign organizations no type, so a foreign award
 *        is matched only to a company row whose country agrees), FY 1985 onward.
 *
 * Bulk, not per company: each run pulls whole fiscal years (≈3,000 for-profit awards each, 500 per
 * page) and matches organization names against every feed company locally. A match needs equal
 * name keys (legal forms dropped, sector words kept, distinctive core), at most two distinct org
 * states for that key, a company country that agrees with the award's (when the row has one), and
 * for SBIR/STTR no large-pharma company row (SBIR excludes them). One company_grants row per award
 * (appl_id); evidence is the RePORTER fields verbatim.
 *
 * Backfill FY 1985 onward over a few runs (cursor nih_grants_v2), then refresh the two latest
 * fiscal years.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchWithTimeout } from '@/lib/fetch-with-timeout';
import { readSyncCursor, writeSyncCursor } from '@/lib/radar/sync-cursor';
import { SIGNAL_USER_AGENT, companyKeys, isDistinctiveKey, loadMatchSubjects, nameKey, type MatchSubject } from './signal-match';

export const NIH_REPORTER_SEARCH_URL = 'https://api.reporter.nih.gov/v2/projects/search';
export const NIH_SBIR_ACTIVITY_CODES = ['R41', 'R42', 'R43', 'R44', 'U43', 'U44', 'SB1'] as const;
const STTR_CODES = new Set(['R41', 'R42']);
export const NIH_FIRST_FISCAL_YEAR = 1985;
/** v2 (206): the 198 cursor finished FY 2008+ SBIR only; v2 re-walks from 1985 with every award type. */
export const NIH_GRANTS_CURSOR = 'nih_grants_v2';
export const NIH_FOR_PROFIT_TYPE = 'Domestic For-Profits';
/** RePORTER org_country names of the non-US countries queried, with their ISO codes. */
export const NIH_FOREIGN_COUNTRIES: Readonly<Record<string, string>> = {
  GERMANY: 'DE', 'UNITED KINGDOM': 'GB', FRANCE: 'FR', SWITZERLAND: 'CH', CANADA: 'CA', ISRAEL: 'IL', NETHERLANDS: 'NL',
  BELGIUM: 'BE', DENMARK: 'DK', SWEDEN: 'SE', AUSTRALIA: 'AU', JAPAN: 'JP', 'KOREA, REPUBLIC OF': 'KR', 'SOUTH KOREA': 'KR',
  CHINA: 'CN', SPAIN: 'ES', ITALY: 'IT', AUSTRIA: 'AT', IRELAND: 'IE', FINLAND: 'FI', NORWAY: 'NO', SINGAPORE: 'SG',
  TAIWAN: 'TW', INDIA: 'IN', 'NEW ZEALAND': 'NZ', POLAND: 'PL', HUNGARY: 'HU', 'CZECH REPUBLIC': 'CZ', PORTUGAL: 'PT',
};
const PAGE = 500;
/** RePORTER rejects offsets past 14,999 (≈3,000 for-profit awards a year, far below). */
const MAX_OFFSET = 14_500;
const REQUEST_GAP_MS = 1_100;

export interface NihProject {
  appl_id?: number;
  project_num?: string;
  fiscal_year?: number;
  award_amount?: number | null;
  award_notice_date?: string | null;
  project_start_date?: string | null;
  activity_code?: string | null;
  project_title?: string | null;
  funding_mechanism?: string | null;
  organization?: { org_name?: string | null; org_state?: string | null; org_city?: string | null; org_country?: string | null } | null;
  organization_type?: { name?: string | null } | null;
}

/** Legal forms US companies do not use, at the end of a company name. */
export const NON_US_LEGAL_FORM = /[\s,](ltd|limited|pty|gmbh|ag|s\.?a\.?s?|b\.?v\.?|n\.?v\.?|k\.?k\.?|ab|oy|oyj|s\.?p\.?a\.?|s\.?r\.?l\.?|plc|a\/s|asa|kft|sarl|s\.?l\.?u?|co\.,? ?ltd)\.?\)?$/i;

export type NihProgram = 'nih_sbir' | 'nih_sttr' | 'nih_contract' | 'nih_research';

export interface GrantRow {
  company_id: string;
  program: NihProgram;
  source: 'nih_reporter';
  award_id: string;
  project_num: string;
  activity_code: string | null;
  fiscal_year: number;
  award_amount_usd: number | null;
  awarded_at: string;
  title: string | null;
  org_name: string;
  org_state: string | null;
  match_method: 'exact_name';
  resolution_confidence: number;
  source_url: string;
  evidence: string;
  fetched_at: string;
}

// ═══════════════════════════════════════════════════════════════════════
// PURE
// ═══════════════════════════════════════════════════════════════════════

function day(raw: string | null | undefined): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw ?? '');
  return m ? m[1] : null;
}

/** ISO country of the award's organization: US for domestic, else the mapped RePORTER name. */
export function nihOrgCountry(p: NihProject): string | null {
  const c = (p.organization?.org_country ?? '').trim().toUpperCase();
  if (!c) return p.organization?.org_state ? 'US' : null;
  if (c === 'UNITED STATES') return 'US';
  return NIH_FOREIGN_COUNTRIES[c] ?? null;
}

/** SBIR/STTR by activity code; R&D contracts (N-series, 75N contract numbers, "Contracts" mechanism); else research. */
export function nihProgram(p: NihProject): NihProgram {
  const code = (p.activity_code ?? '').toUpperCase();
  if (STTR_CODES.has(code)) return 'nih_sttr';
  if ((NIH_SBIR_ACTIVITY_CODES as readonly string[]).includes(code) || /SBIR|STTR/i.test(p.funding_mechanism ?? '')) return 'nih_sbir';
  if (/^N\d\d$/.test(code) || /^75N/i.test(p.project_num ?? '') || /contract/i.test(p.funding_mechanism ?? '')) return 'nih_contract';
  return 'nih_research';
}

/** Date the award became known: notice date, else project start, else the fiscal year's first day. */
export function awardDate(p: NihProject): string | null {
  return day(p.award_notice_date) ?? day(p.project_start_date) ?? (p.fiscal_year ? `${p.fiscal_year - 1}-10-01` : null);
}

export interface NihMatchResult {
  rows: GrantRow[];
  matchedCompanies: number;
  matchedOrgKeys: number;
  skippedMultiState: number;
  skippedCountry: number;
}

/**
 * Match awards to companies by exact name key. Every company row with the key gets the award
 * (duplicate rows of one company); a key whose awards span more than two states is skipped. An
 * award whose organization is not a domestic for-profit and not in a mapped foreign country is
 * ignored; a company row with a country only takes awards from that country; SBIR/STTR awards never
 * go to large-pharma rows.
 */
export function matchNihProjects(subjects: MatchSubject[], projects: NihProject[], now = new Date()): NihMatchResult {
  const byKey = new Map<string, MatchSubject[]>();
  for (const s of subjects) {
    for (const k of companyKeys(s.name, s.name_variations).en) {
      const a = byKey.get(k) ?? [];
      a.push(s);
      byKey.set(k, a);
    }
  }
  const projectsByKey = new Map<string, NihProject[]>();
  for (const p of projects) {
    const country = nihOrgCountry(p);
    const domestic = country === 'US';
    // Domestic awards count only for for-profit organizations (198 SBIR/STTR rows predate the type filter).
    if (!country) continue;
    if (domestic && p.organization_type?.name && p.organization_type.name !== NIH_FOR_PROFIT_TYPE && nihProgram(p) !== 'nih_sbir' && nihProgram(p) !== 'nih_sttr') continue;
    const k = nameKey(p.organization?.org_name);
    if (!isDistinctiveKey(k) || !byKey.has(k)) continue;
    const a = projectsByKey.get(k) ?? [];
    a.push(p);
    projectsByKey.set(k, a);
  }
  const rows: GrantRow[] = [];
  const companies = new Set<string>();
  let skippedMultiState = 0;
  let skippedCountry = 0;
  let matchedOrgKeys = 0;
  for (const [k, ps] of projectsByKey) {
    const states = new Set(ps.map(p => p.organization?.org_state ?? '?'));
    if (states.size > 2) { skippedMultiState++; continue; }
    matchedOrgKeys++;
    const confidence = states.size === 1 ? 92 : 85;
    for (const s of byKey.get(k) ?? []) {
      for (const p of ps) {
        const at = awardDate(p);
        if (!p.appl_id || !p.project_num || !p.fiscal_year || !at) continue;
        const program = nihProgram(p);
        if ((program === 'nih_sbir' || program === 'nih_sttr') && s.company_type === 'large_pharma') continue;
        const orgCountry = nihOrgCountry(p);
        const subjectCountry = (s.country ?? '').toUpperCase() || null;
        // Foreign awards need a company row in the same country; a domestic award skips rows placed elsewhere.
        if (orgCountry !== 'US' ? subjectCountry !== orgCountry : subjectCountry !== null && subjectCountry !== 'US') { skippedCountry++; continue; }
        // A row whose own legal form is non-US ("Circadian Technologies Ltd.", Australia) is not the
        // US organization of the same name ("CIRCADIAN TECHNOLOGIES, INC.", MA), whatever its stored country.
        if (orgCountry === 'US' && NON_US_LEGAL_FORM.test(s.name.trim())) { skippedCountry++; continue; }
        const code = (p.activity_code ?? '').toUpperCase() || null;
        const org = p.organization?.org_name ?? '';
        companies.add(s.id);
        rows.push({
          company_id: s.id,
          program,
          source: 'nih_reporter',
          award_id: String(p.appl_id),
          project_num: p.project_num,
          activity_code: code,
          fiscal_year: p.fiscal_year,
          award_amount_usd: typeof p.award_amount === 'number' && p.award_amount >= 0 ? p.award_amount : null,
          awarded_at: at,
          title: p.project_title?.slice(0, 300) ?? null,
          org_name: org,
          org_state: p.organization?.org_state ?? null,
          match_method: 'exact_name',
          resolution_confidence: confidence,
          source_url: `https://reporter.nih.gov/project-details/${p.appl_id}`,
          evidence: [
            `NIH ${code ?? program} ${p.project_num} FY${p.fiscal_year}`,
            `organization "${org}"${p.organization?.org_state ? ` (${p.organization.org_state})` : orgCountry && orgCountry !== 'US' ? ` (${p.organization?.org_country})` : ''}`,
            p.organization_type?.name && p.organization_type.name !== 'Unavailable' ? `type ${p.organization_type.name}` : null,
            typeof p.award_amount === 'number' ? `award_amount ${p.award_amount}` : null,
            day(p.award_notice_date) ? `award_notice_date ${day(p.award_notice_date)}` : null,
          ].filter(Boolean).join('; ').slice(0, 500),
          fetched_at: now.toISOString(),
        });
      }
    }
  }
  return { rows, matchedCompanies: companies.size, matchedOrgKeys, skippedMultiState, skippedCountry };
}

/** Fiscal years to fetch this run: continue the backfill, else refresh the latest two. */
export function nihYearsToFetch(nextYear: number | null | undefined, now: Date, perRun: number): number[] {
  const current = now.getUTCMonth() >= 9 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
  const start = nextYear ?? NIH_FIRST_FISCAL_YEAR;
  if (start <= current - 1) {
    const out: number[] = [];
    for (let y = start; y <= current && out.length < perRun; y++) out.push(y);
    return out;
  }
  return [current - 1, current];
}

// ═══════════════════════════════════════════════════════════════════════
// NETWORK + RUNNER
// ═══════════════════════════════════════════════════════════════════════

/** One fiscal year: every for-profit award, then every award to an organization in a mapped foreign country. */
export async function fetchNihFiscalYear(fy: number): Promise<NihProject[]> {
  const domestic = await fetchNihQuery(fy, { organization_type: [NIH_FOR_PROFIT_TYPE] });
  const foreign = await fetchNihQuery(fy, { org_countries: Object.keys(NIH_FOREIGN_COUNTRIES) });
  const seen = new Set<number>();
  return [...domestic, ...foreign].filter(p => (p.appl_id && !seen.has(p.appl_id) ? (seen.add(p.appl_id), true) : false));
}

async function fetchNihQuery(fy: number, criteria: Record<string, unknown>): Promise<NihProject[]> {
  const out: NihProject[] = [];
  for (let offset = 0; offset <= MAX_OFFSET; offset += PAGE) {
    const res = await fetchWithTimeout(NIH_REPORTER_SEARCH_URL, {
      method: 'POST',
      headers: { 'User-Agent': SIGNAL_USER_AGENT, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        criteria: { ...criteria, fiscal_years: [fy] },
        include_fields: ['ApplId', 'ProjectNum', 'FiscalYear', 'Organization', 'OrganizationType', 'AwardAmount', 'AwardNoticeDate', 'ProjectStartDate', 'ActivityCode', 'ProjectTitle', 'FundingMechanism'],
        offset, limit: PAGE,
      }),
      timeoutMs: 60_000,
      retries: 2,
    });
    if (!res.ok) throw new Error(`NIH RePORTER ${res.status} (FY${fy}, offset ${offset})`);
    const json = (await res.json()) as { meta?: { total?: number }; results?: NihProject[] };
    const results = json.results ?? [];
    out.push(...results);
    await new Promise(r => setTimeout(r, REQUEST_GAP_MS));
    if (!results.length || offset + PAGE >= (json.meta?.total ?? 0)) break;
  }
  return out;
}

export interface NihRunResult {
  years: number[];
  projects: number;
  rows: number;
  companies: number;
  orgKeys: number;
  skippedMultiState: number;
  skippedCountry: number;
  written: number;
  timedOut: boolean;
  errors: string[];
  sample: Array<{ company: string; org: string; project: string; fy: number }>;
}

export async function runNihGrants(
  supabase: SupabaseClient,
  opts: {
    dryRun?: boolean; timeBudgetMs?: number; yearsPerRun?: number; now?: Date;
    /** Explicit fiscal years (backfill script); the cursor is then neither read for years nor advanced. */
    years?: number[];
    /** Replaces the network fetch (the backfill script's local cache). */
    fetchYear?: (fy: number) => Promise<NihProject[]>;
    subjects?: MatchSubject[];
    onRows?: (rows: GrantRow[]) => void;
    /** Write only these programs (before migration 206 widens the program check: SBIR/STTR only). */
    programs?: ReadonlySet<NihProgram>;
  } = {},
): Promise<NihRunResult> {
  const started = Date.now();
  const now = opts.now ?? new Date();
  const budget = opts.timeBudgetMs ?? 200_000;
  const r: NihRunResult = { years: [], projects: 0, rows: 0, companies: 0, orgKeys: 0, skippedMultiState: 0, skippedCountry: 0, written: 0, timedOut: false, errors: [], sample: [] };
  const cursor = await readSyncCursor<{ nextYear?: number }>(supabase, NIH_GRANTS_CURSOR);
  const years = opts.years ?? nihYearsToFetch(cursor.state.nextYear, now, opts.yearsPerRun ?? 6);
  const subjects = opts.subjects ?? await loadMatchSubjects(supabase);
  const byId = new Map(subjects.map(s => [s.id, s]));
  let lastDone: number | null = null;
  const companies = new Set<string>();
  for (const fy of years) {
    if (Date.now() - started > budget) { r.timedOut = true; break; }
    let projects: NihProject[];
    try {
      projects = await (opts.fetchYear ?? fetchNihFiscalYear)(fy);
    } catch (e) {
      r.errors.push(e instanceof Error ? e.message : String(e));
      break;
    }
    r.years.push(fy);
    r.projects += projects.length;
    const m = matchNihProjects(subjects, projects, now);
    if (opts.programs) m.rows = m.rows.filter(x => opts.programs!.has(x.program));
    r.rows += m.rows.length;
    r.orgKeys += m.matchedOrgKeys;
    r.skippedMultiState += m.skippedMultiState;
    r.skippedCountry += m.skippedCountry;
    m.rows.forEach(x => companies.add(x.company_id));
    opts.onRows?.(m.rows);
    for (const x of m.rows) {
      if (r.sample.length >= 30) break;
      r.sample.push({ company: byId.get(x.company_id)?.name ?? x.company_id, org: x.org_name, project: x.project_num, fy: x.fiscal_year });
    }
    if (!opts.dryRun && m.rows.length) {
      for (let i = 0; i < m.rows.length; i += 500) {
        const { error } = await supabase.from('company_grants').upsert(m.rows.slice(i, i + 500), { onConflict: 'company_id,source,award_id' });
        if (error) { r.errors.push(`upsert FY${fy}: ${error.message}`); break; }
        r.written += Math.min(500, m.rows.length - i);
      }
    }
    lastDone = fy;
  }
  r.companies = companies.size;
  if (!opts.dryRun && !opts.years && lastDone !== null) {
    const next = Math.max(lastDone + 1, cursor.state.nextYear ?? NIH_FIRST_FISCAL_YEAR);
    try { await writeSyncCursor(supabase, NIH_GRANTS_CURSOR, String(lastDone), { nextYear: next, lastRunAt: now.toISOString() }); }
    catch (e) { r.errors.push(`cursor: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return r;
}
