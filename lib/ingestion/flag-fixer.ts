/**
 * Flag-and-fix: a flagged deal is repaired from its primary source, not parked.
 *
 * Why (Sep 28 2026): the verifier flags a deal when the web evidence disagrees
 * with the record (wrong date, missing upfront, merged deals), then throws away
 * the corrections it found. 575 real deals sat flagged and out of every count.
 * A 25-deal manual pass found the same pattern each time: the deal is real, a
 * press release or filing states the terms, and most flagged rows duplicate a
 * row that is already right.
 *
 * Per flagged deal:
 *   1. Find a primary document: an existing citation on a primary host, else a
 *      search restricted to primary hosts (SEC, exchanges, newswires, the
 *      companies' own domains).
 *   2. Fetch it and extract the terms with the model, which must quote the
 *      document. A quote that is not in the fetched text voids the extraction.
 *   3. If a verified, cited row already holds the same deal, this row is
 *      rejected as its duplicate. Otherwise the row is corrected from the
 *      document, cited, and verified.
 *   4. No primary document: the row stays flagged and is reported unresolved.
 *
 * Every outcome is written to remediation_log (cron_source 'flag_fixer') with
 * the before -> after diff and the source URL; the daily report emails it.
 */
import Anthropic from '@anthropic-ai/sdk';
import { withSpendGuard } from '@/lib/ai/spend-guard';
import { replyText } from '@/lib/ai/response-text';
import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchWithTimeout } from '../fetch-with-timeout';
import { isTimeBudgetExceeded } from '../cron-utils';
import {
  appendVerificationNote,
  companyDomainStem,
  extractCitationUrls,
  extractUrlsFromText,
  isPressReleaseUrl,
} from './deal-verifier';
import { isPrimaryUrl, lookupPrimaryCandidates } from './primary-lookup';

const PERPLEXITY_API = 'https://api.perplexity.ai/v1/responses';
export const FLAG_FIXER_SOURCE = 'flag_fixer';

/** Hosts whose documents count as primary: regulators, exchanges, newswires. */
export const PRIMARY_HOSTS = [
  'sec.gov',
  'businesswire.com',
  'prnewswire.com',
  'globenewswire.com',
  'newswire.ca',
  'accesswire.com',
  'hkexnews.hk',
  'sse.com.cn',
  'szse.cn',
  'cninfo.com.cn',
  'release.tdnet.info',
  'asx.com.au',
  'dart.fss.or.kr',
] as const;

const FIELDS = [
  'announced_date',
  'licensor_name',
  'licensee_name',
  'asset_name',
  'deal_type',
  'upfront_usd',
  'milestones_total_usd',
  'total_deal_value_usd',
  'phase_at_signing',
] as const;
type Field = (typeof FIELDS)[number];

const DEAL_TYPES = new Set(['license', 'option', 'collaboration', 'acquisition', 'co_development', 'co_promotion', 'other']);
const PHASES = new Set(['discovery', 'preclinical', 'phase_1', 'phase_2', 'phase_3', 'approved']);

export interface FlaggedDeal {
  id: string;
  licensor_name: string | null;
  licensee_name: string | null;
  asset_name: string | null;
  deal_type: string | null;
  announced_date: string | null;
  upfront_usd: number | string | null;
  milestones_total_usd: number | string | null;
  total_deal_value_usd: number | string | null;
  phase_at_signing: string | null;
  source_url: string | null;
  press_release_url: string | null;
  verification_notes: string | null;
  /** Read since Dec 24 2026 so a re-sourced row is also counted as primary (primaryCitationFields). */
  source_type?: string | null;
  source_filing_id?: string | null;
}

/** Terms the model extracted from a primary document. */
export interface ExtractedTerms {
  same_deal: boolean;
  /**
   * Dec 24 2026: true when the document is the deal's own announcement (the signing press release or
   * filing, or the agreement itself). A hand check of the backlog dry run found the fixer re-dating
   * rows to earnings releases and quarterly reports that merely mention the deal (Arcturus/CSL to
   * 2023-03-28, AC Immune/Takeda to 2025-03-13, Lacerta/Sarepta to 2018-10-24). Such a document can
   * confirm that the deal exists, but not its date, so it no longer verifies a row (announcementCheck).
   * Undefined (older callers, tests) is treated as true.
   */
  is_announcement?: boolean;
  announced_date: string | null;
  licensor: string | null;
  licensee: string | null;
  asset_name: string | null;
  deal_type: string | null;
  upfront_usd: number | null;
  milestones_total_usd: number | null;
  total_deal_value_usd: number | null;
  phase_at_signing: string | null;
  /** Verbatim sentence(s) from the document that state the date and money. */
  evidence: string[];
  notes?: string | null;
}

/** Every outcome carries the deal label and why it was flagged, so the Slack report reads on its own. */
interface OutcomeContext { label: string; flaggedBecause: string }
export type FixOutcome = OutcomeContext & (
  | { kind: 'fixed'; dealId: string; url: string; diff: string[]; evidence?: string[] }
  | { kind: 'duplicate'; dealId: string; keeperId: string; url: string | null; evidence?: string[] }
  | { kind: 'rejected'; dealId: string; reason: string }
  | { kind: 'unresolved'; dealId: string; reason: string; attempt: number; retryOn: string });

/**
 * A flag is never left for a person. After this many attempts without a primary
 * document the row is rejected: it cannot be shown under the primary-source rule,
 * and a later primary filing re-enters through ingestion as a new, cited row.
 */
export const MAX_FIX_ATTEMPTS = 3;

/**
 * Dec 2 2026: before this date the verbatim-evidence check failed faithful quotes (curly quotes,
 * HTML entities, PDF line-wrap spaces; see evidenceKey). Attempts that failed only that check were
 * the matcher's fault, not the deal's, so they do not count toward MAX_FIX_ATTEMPTS.
 */
export const EVIDENCE_MATCHER_FIXED_AT = '2026-12-03T00:00:00Z';
const LEGACY_MATCHER_FAILURE = /was not supported by the document text/;

export interface AttemptRow { action_taken: string | null; created_at: string | null }

/** Prior fixer attempts that count toward MAX_FIX_ATTEMPTS. Pure; unit-tested. */
export function countedAttempts(rows: AttemptRow[], fixedAt = EVIDENCE_MATCHER_FIXED_AT): number {
  return rows.filter(r => !(r.created_at && r.created_at < fixedAt && LEGACY_MATCHER_FAILURE.test(r.action_taken ?? ''))).length;
}

export interface FlagFixResult {
  attempted: number;
  fixed: number;
  duplicates: number;
  rejected: number;
  unresolved: number;
  outcomes: FixOutcome[];
  errors: string[];
}

// ─── Pure helpers (unit-tested) ─────────────────────────────────────────────

function hostOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return null;
  }
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain);
}

/**
 * Primary-source candidates, best first: regulator/exchange/newswire hosts,
 * then pages on either party's own domain. Everything else (news sites,
 * aggregators, Wikipedia) is dropped: it can point to a source but is not one.
 */
export function primaryCandidates(urls: string[], parties: { licensor?: string | null; licensee?: string | null }): string[] {
  const stems = [companyDomainStem(parties.licensor), companyDomainStem(parties.licensee)].filter((s): s is string => !!s);
  const scored: Array<{ url: string; rank: number }> = [];
  const seen = new Set<string>();
  for (const url of urls) {
    const host = hostOf(url);
    if (!host || seen.has(url)) continue;
    seen.add(url);
    if (PRIMARY_HOSTS.some(h => hostMatches(host, h))) scored.push({ url, rank: host.endsWith('sec.gov') ? 0 : 1 });
    else if (stems.some(stem => host.split('.').some(label => label === stem || label.startsWith(stem)))) scored.push({ url, rank: 2 });
  }
  return scored.sort((a, b) => a.rank - b.rank).map(s => s.url);
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"',
  ndash: '-', mdash: '-', hellip: '...', reg: '', trade: '', copy: '', middot: ' ', bull: ' ',
};

/** Decode numeric and the common named HTML entities (SEC filings write curly quotes as &#8220; / &#x201C;). */
export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d{1,7});/g, (_, d) => safeChar(Number(d)))
    .replace(/&([a-z]{2,8});/gi, (m, n) => NAMED_ENTITIES[n.toLowerCase()] ?? m);
}

function safeChar(code: number): string {
  try { return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' '; } catch { return ' '; }
}

/** HTML to plain text, capped. */
export function documentText(raw: string, max = 40_000): string {
  return decodeEntities(raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

/**
 * Comparison key for the verbatim-evidence check (Dec 2 2026). The old key only lower-cased and
 * collapsed spaces, so three kinds of faithful quotes failed and real deals were rejected:
 *   - SEC filings keep curly quotes as entities (&#8220;), and filings/PDFs use curly quotes where
 *     the model writes straight ones ("Caldera Therapeutics" vs “Caldera Therapeutics”);
 *   - PDF text from HKEX/CNINFO/TDnet carries line-wrap spaces inside words and between CJK
 *     characters ("虚 假记载", "2026年 11月 4日") that the model does not reproduce;
 *   - full-width digits and punctuation (，：（）) against their ASCII forms.
 * The key is NFKC-folded, drops every quote mark and all whitespace, and maps dashes to '-'.
 * Quotes are still required to be long (20+ characters, 12+ when CJK) and present in full.
 */
export function evidenceKey(s: string): string {
  return decodeEntities(s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/["'`\u2018-\u201f\u2032\u2033\u300c-\u300f\uff02\uff07]/g, '')
    .replace(/\s+/g, '');
}

/**
 * True when every evidence quote appears in the fetched document. This is the
 * guard against an extraction the model did not read off the page. A quote the
 * model shortened with an ellipsis must match piece by piece (each piece 12+ characters).
 */
export function evidenceSupported(evidence: string[] | undefined, text: string): boolean {
  if (!evidence || evidence.length === 0) return false;
  const hay = evidenceKey(text);
  return evidence.every(q => {
    if (typeof q !== 'string') return false;
    const pieces = q.split(/\.{3,}|\u2026/).map(p => evidenceKey(p).replace(/^[.,;:\s]+|[.,;:\s]+$/g, '')).filter(Boolean);
    if (pieces.length === 0) return false;
    const total = pieces.reduce((n, p) => n + p.length, 0);
    const minTotal = CJK.test(q) ? 12 : 20;
    if (total < minTotal) return false;
    if (pieces.length > 1 && pieces.some(p => p.length < (CJK.test(p) ? 6 : 12))) return false;
    return pieces.every(p => hay.includes(p));
  });
}

function usd(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function normalizePhase(p: string | null | undefined): string | null {
  if (!p) return null;
  const s = p.toLowerCase().replace(/\s+/g, '_').replace(/^phase(\d)/, 'phase_$1');
  return PHASES.has(s) ? s : null;
}

/**
 * Column patch from the extracted terms: only fields the document states and
 * that differ from the row. Party names are left alone unless the document
 * shows the roles reversed (renames break entity links and the dedupe keys).
 */
export function buildPatch(deal: FlaggedDeal, t: ExtractedTerms, today = new Date().toISOString().slice(0, 10)): Partial<Record<Field, string | number | null>> {
  const patch: Partial<Record<Field, string | number | null>> = {};
  if (t.announced_date && /^\d{4}-\d{2}-\d{2}$/.test(t.announced_date) && t.announced_date >= '2000-01-01' && t.announced_date <= today
      && t.announced_date !== deal.announced_date) {
    patch.announced_date = t.announced_date;
  }
  for (const k of ['upfront_usd', 'milestones_total_usd', 'total_deal_value_usd'] as const) {
    const v = usd(t[k]);
    if (v != null && v !== usd(deal[k])) patch[k] = v;
  }
  // Upfront can never exceed the headline total.
  const up = (patch.upfront_usd as number | undefined) ?? usd(deal.upfront_usd);
  const tot = (patch.total_deal_value_usd as number | undefined) ?? usd(deal.total_deal_value_usd);
  if (up != null && tot != null && up > tot * 1.05) delete patch.upfront_usd;
  const phase = normalizePhase(t.phase_at_signing);
  if (phase && phase !== deal.phase_at_signing) patch.phase_at_signing = phase;
  if (t.deal_type && DEAL_TYPES.has(t.deal_type) && t.deal_type !== deal.deal_type) patch.deal_type = t.deal_type;
  if (t.asset_name) {
    const a = t.asset_name.trim();
    if (a.length >= 2 && a.length <= 120 && a !== deal.asset_name) patch.asset_name = a;
  }
  return patch;
}

/** True when the document names the parties the other way round. */
export function rolesReversed(deal: FlaggedDeal, t: ExtractedTerms): boolean {
  const s = (x: string | null | undefined) => companyDomainStem(x) ?? (x || '').toLowerCase();
  if (!t.licensor || !t.licensee || !deal.licensor_name || !deal.licensee_name) return false;
  return s(t.licensor) === s(deal.licensee_name) && s(t.licensee) === s(deal.licensor_name) && s(t.licensor) !== s(t.licensee);
}

export function describeDiff(deal: FlaggedDeal, patch: Record<string, unknown>): string[] {
  return Object.entries(patch).map(([k, v]) => `${k}: ${deal[k as keyof FlaggedDeal] ?? 'null'} -> ${v ?? 'null'}`);
}

/** Days between two ISO dates (absolute). */
function dayGap(a: string | null, b: string | null): number {
  if (!a || !b) return Infinity;
  return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
}

export interface CandidateRow {
  id: string;
  licensor_name: string | null;
  licensee_name: string | null;
  announced_date: string | null;
  upfront_usd: number | string | null;
  total_deal_value_usd: number | string | null;
  verification_status: string | null;
  source_url: string | null;
  press_release_url: string | null;
  is_synthetic: boolean | null;
}

/**
 * The verified, cited row that already holds this deal, if any: same two
 * parties (either role order), announced within 45 days of the document date,
 * and money that agrees within 10% where both sides state it.
 */
export function findKeeper(dealId: string, t: ExtractedTerms, rows: CandidateRow[]): CandidateRow | null {
  const stem = (x: string | null | undefined) => companyDomainStem(x) ?? (x || '').toLowerCase().trim();
  const a = stem(t.licensor), b = stem(t.licensee);
  const close = (x: unknown, y: unknown) => {
    const p = usd(x), q = usd(y);
    return p == null || q == null || Math.abs(p - q) <= 0.1 * Math.max(p, q);
  };
  const matches = rows.filter(r => r.id !== dealId && !r.is_synthetic && r.verification_status === 'verified'
    && (r.source_url || r.press_release_url)
    && ((stem(r.licensor_name) === a && stem(r.licensee_name) === b) || (stem(r.licensor_name) === b && stem(r.licensee_name) === a))
    && dayGap(r.announced_date, t.announced_date) <= 45
    && close(r.upfront_usd, t.upfront_usd) && close(r.total_deal_value_usd, t.total_deal_value_usd));
  return matches.sort((x, y) => dayGap(x.announced_date, t.announced_date) - dayGap(y.announced_date, t.announced_date))[0] ?? null;
}

// ─── Network steps ─────────────────────────────────────────────────────────

async function searchPrimary(deal: FlaggedDeal, perplexityApiKey: string): Promise<string[]> {
  const asset = deal.asset_name && deal.asset_name.length <= 40 && !deal.asset_name.includes('_') ? ` "${deal.asset_name}"` : '';
  const input = `"${deal.licensor_name}" "${deal.licensee_name}"${asset} agreement press release OR 8-K announcement upfront milestones`;
  const res = await fetchWithTimeout(PERPLEXITY_API, {
    timeoutMs: 20_000,
    retries: 1,
    method: 'POST',
    headers: { Authorization: `Bearer ${perplexityApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ preset: 'fast-search', input }),
  });
  if (!res.ok) throw new Error(`Perplexity ${res.status}`);
  const data = await res.json();
  const urls = extractCitationUrls(data);
  let text = '';
  for (const item of data.output || []) {
    if (item.type === 'message') for (const c of item.content || []) if (c.type === 'output_text') text += c.text + '\n';
  }
  if (urls.length === 0) urls.push(...extractUrlsFromText(text));
  return urls;
}

/** True for a PDF by URL or content type (HKEX, ASX, CNINFO and TDnet announcements are PDFs). */
export function isPdf(url: string, contentType: string | null): boolean {
  return /application\/pdf/i.test(contentType ?? '') || /\.pdf(?:$|[?#])/i.test(url);
}

/** Shortest page text accepted as a primary document. */
export const MIN_DOCUMENT_CHARS = 400;

export interface FetchedDocument { text: string | null; reason: string | null }

/**
 * Fetch a primary document as plain text, with the reason when it could not be read (Dec 6 2026).
 * The reason used to be dropped, so a whole host refusing us (newswire pages from our servers) looked
 * like "deferred" forever with nothing in the data saying why.
 */
export async function fetchDocumentDetailed(url: string, fetcher: typeof fetchWithTimeout = fetchWithTimeout): Promise<FetchedDocument> {
  let res: Response;
  try {
    res = await fetcher(url, {
      timeoutMs: 20_000,
      headers: { 'User-Agent': 'Solidus research@ambrosiaventures.co', Accept: 'text/html,application/xhtml+xml,text/plain,application/pdf' },
    });
  } catch (e) {
    const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    return { text: null, reason: /abort/i.test(msg) ? 'timeout after 20s' : `network error (${msg.slice(0, 80)})` };
  }
  if (!res.ok) return { text: null, reason: `HTTP ${res.status}` };
  let text: string;
  try {
    if (isPdf(url, res.headers.get('content-type'))) {
      // Nov 23 2026: exchange citations are PDFs; reading them as HTML gave binary noise and
      // every exchange-sourced row failed the verbatim-evidence check.
      const { extractText, getDocumentProxy } = await import('unpdf');
      const pdf = await getDocumentProxy(new Uint8Array(await res.arrayBuffer()));
      const { text: raw } = await extractText(pdf, { mergePages: true });
      text = String(raw).replace(/\s+/g, ' ').trim().slice(0, 40_000);
    } else {
      text = documentText(await res.text());
    }
  } catch (e) {
    return { text: null, reason: `unreadable body (${String(e).slice(0, 80)})` };
  }
  if (text.length < MIN_DOCUMENT_CHARS) return { text: null, reason: `page text ${text.length} chars (under ${MIN_DOCUMENT_CHARS})` };
  return { text, reason: null };
}

export async function extractTerms(anthropic: Anthropic, deal: FlaggedDeal, url: string, text: string): Promise<ExtractedTerms | null> {
  const record = {
    licensor: deal.licensor_name, licensee: deal.licensee_name, asset: deal.asset_name, deal_type: deal.deal_type,
    announced_date: deal.announced_date, upfront_usd: deal.upfront_usd, milestones_total_usd: deal.milestones_total_usd,
    total_deal_value_usd: deal.total_deal_value_usd, phase: deal.phase_at_signing,
  };
  const msg = await anthropic.messages.create({
    model: 'claude-opus-4-6',
    max_tokens: 900,
    system: 'You extract biopharma deal terms from a primary document (press release or regulatory filing). Use only what the document states. Return ONLY valid JSON.',
    messages: [{
      role: 'user',
      content: `Database record (may be wrong): ${JSON.stringify(record)}

Document (${url}):
${text.slice(0, 30_000)}

Return JSON:
{"same_deal": boolean, "is_announcement": boolean, "announced_date": "YYYY-MM-DD"|null, "licensor": string|null, "licensee": string|null, "asset_name": string|null, "deal_type": "license"|"option"|"collaboration"|"acquisition"|"co_development"|"co_promotion"|"other"|null, "upfront_usd": number|null, "milestones_total_usd": number|null, "total_deal_value_usd": number|null, "phase_at_signing": "discovery"|"preclinical"|"phase_1"|"phase_2"|"phase_3"|"approved"|null, "evidence": [string], "notes": string|null}

Rules:
- same_deal: true only if the document announces the deal between these two companies that the record describes (either role order). A different deal between the same companies is false.
- is_announcement: true only if this document is the deal's own announcement: the press release or filing that reports the signing (8-K/6-K item 1.01, exchange announcement), or the agreement itself. False for quarterly or annual results, earnings releases, investor updates, closing or milestone news, amendments and any later document that only mentions the deal.
- announced_date: the dateline of the announcement, not the closing date. When is_announcement is false, give the announcement date only if the document states it explicitly, else null. For an 8-K or 6-K without a press release, use the date the agreement was entered into (the "earliest event reported"), not the filing date.
- licensor = the party granting rights or being acquired; licensee = the party paying.
- Money in USD. upfront_usd = cash due at signing/closing (acquisitions: the equity value or per-share cash total the document states). milestones_total_usd = all contingent payments incl. CVRs. total_deal_value_usd = the headline "up to" total. A value the document does not state is null; never compute one it does not give, except total = upfront + milestones when both are stated.
- Financing deals (royalty purchases, loans) are "other".
- evidence: 1-3 sentences copied VERBATIM from the document that state the date and the money. They are checked against the text.`,
    }],
  });
  const m = replyText(msg.content).match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]) as ExtractedTerms;
  } catch {
    return null;
  }
}

async function log(supabase: SupabaseClient, issueType: string, dealId: string, action: string, newValue: string | null, needsReview: boolean, cronSource: string = FLAG_FIXER_SOURCE) {
  await supabase.from('remediation_log').insert({
    cron_source: cronSource,
    issue_type: issueType,
    deal_id: dealId,
    field_name: '*',
    new_value: newValue,
    action_taken: action.slice(0, 1000),
    confidence: needsReview ? null : 90,
    auto_fixed: !needsReview,
    needs_review: needsReview,
  }).then(() => {}, () => {});
}

const DEAL_COLUMNS = 'id, licensor_name, licensee_name, asset_name, deal_type, announced_date, upfront_usd, milestones_total_usd, total_deal_value_usd, phase_at_signing, source_url, press_release_url, verification_notes, source_type, source_filing_id';

/** Source types deal_coverage_stats() (migration 148) counts as primary when source_url is set. */
export const PRIMARY_SOURCE_TYPES = ['sec_8k', 'sec_6k', 'sec_10k', 'sec_10q', 'hkex', 'tdnet', 'asx', 'cninfo', 'mfn', 'dart', 'press_release'] as const;

/**
 * Columns that make a re-sourced row count as primary in deal_coverage_stats() (Dec 24 2026).
 * The public count takes source_filing_id, press_release_url, or source_url with a primary source_type.
 * A 'manual' or 'perplexity_discovery' row re-cited to an SEC filing or exchange PDF set only source_url,
 * so it became verified without entering the primary count. This adds the SEC accession (parsed from
 * the Archives path) or the exchange source_type, and never overwrites a value already set. Pure; unit-tested.
 */
export function primaryCitationFields(url: string, deal: Pick<FlaggedDeal, 'source_type' | 'source_filing_id'>): Record<string, string> {
  const out: Record<string, string> = {};
  const host = hostOf(url) ?? '';
  const sec = url.match(/sec\.gov\/Archives\/edgar\/data\/\d+\/(\d{10})(\d{2})(\d{6})\//);
  if (sec && !deal.source_filing_id) out.source_filing_id = `${sec[1]}-${sec[2]}-${sec[3]}`;
  const typed = (PRIMARY_SOURCE_TYPES as readonly string[]).includes(deal.source_type ?? '');
  if (!typed) {
    const exchange: Array<[string, string]> = [['hkexnews.hk', 'hkex'], ['cninfo.com.cn', 'cninfo'], ['sse.com.cn', 'cninfo'], ['szse.cn', 'cninfo'],
      ['release.tdnet.info', 'tdnet'], ['asx.com.au', 'asx'], ['dart.fss.or.kr', 'dart']];
    const hit = exchange.find(([h]) => hostMatches(host, h));
    if (hit) out.source_type = hit[1];
    else if (sec) out.source_type = /6-?k/i.test(url) ? 'sec_6k' : 'sec_8k';
    else if (isPressReleaseUrl(url)) out.source_type = 'press_release';
  }
  return out;
}

/**
 * Repair flagged deals from primary sources. Rows the fixer tried in the last
 * `retryAfterDays` are skipped, so the unresolved ones rotate instead of
 * consuming every run.
 */
export async function fixFlaggedDeals(
  supabase: SupabaseClient,
  /**
   * Null when Perplexity is not configured or is down (lib/ingestion/perplexity-health.ts).
   * Then only rows whose own citation is a primary document are attempted; the others are
   * left as they are, without spending one of their MAX_FIX_ATTEMPTS on an outage.
   */
  perplexityApiKey: string | null,
  anthropicApiKey: string,
  options?: {
    maxDeals?: number; timeBudgetMs?: number; retryAfterDays?: number; ids?: string[];
    /** Dec 24 2026: read and extract only; no row, log or ledger write (scripts/flag-backlog.ts). */
    dryRun?: boolean;
    /** Injected client (dry runs use an unguarded, cost-capped client so the spend ledger is not written). */
    anthropic?: Anthropic;
  },
): Promise<FlagFixResult> {
  const start = Date.now();
  const maxDeals = options?.maxDeals ?? 8;
  const budget = options?.timeBudgetMs ?? 240_000;
  const retryAfterDays = options?.retryAfterDays ?? 3;
  const result: FlagFixResult = { attempted: 0, fixed: 0, duplicates: 0, rejected: 0, unresolved: 0, outcomes: [], errors: [] };
  const dry = !!options?.dryRun;
  const anthropic = options?.anthropic ?? new Anthropic(withSpendGuard('flag-fixer', { apiKey: anthropicApiKey }));

  const since = new Date(Date.now() - retryAfterDays * 86_400_000).toISOString();
  const { data: recent } = await supabase.from('remediation_log').select('deal_id')
    .eq('cron_source', FLAG_FIXER_SOURCE).gte('created_at', since).limit(2000);
  const skip = new Set((recent ?? []).map(r => r.deal_id as string));

  // Dec 24 2026: least recently attempted first. The queue used to read the 200 newest rows by
  // announced_date and then drop every row that was neither primary-cited nor announced in the last
  // 180 days; only 4 of those 200 qualified, so 1,000+ older flags (167 of them primary-cited rows
  // flagged by the pre-Dec-3 evidence matcher) were never reached. Every attempt stamps
  // verify_attempted_at, so the backlog now rotates through every row.
  let query = supabase.from('deals').select(DEAL_COLUMNS)
    .eq('verification_status', 'flagged').eq('is_synthetic', false)
    .order('verify_attempted_at', { ascending: true, nullsFirst: true })
    .order('announced_date', { ascending: false, nullsFirst: false })
    .limit(maxDeals * 5 + skip.size);
  if (options?.ids?.length) query = query.in('id', options.ids);
  const { data: rows, error } = await query;
  if (error) {
    result.errors.push(`pick: ${error.message}`);
    return result;
  }
  const queue = pickQueue((rows ?? []) as FlaggedDeal[], skip, { maxDeals, explicitIds: !!options?.ids?.length });

  for (const deal of queue) {
    if (isTimeBudgetExceeded(start, budget)) break;
    result.attempted++;
    try {
      const outcome = await fixOne(supabase, anthropic, perplexityApiKey, deal, dry);
      result.outcomes.push(outcome);
      if (outcome.kind === 'fixed') result.fixed++;
      else if (outcome.kind === 'duplicate') result.duplicates++;
      else if (outcome.kind === 'rejected') result.rejected++;
      else result.unresolved++;
    } catch (e) {
      result.errors.push(`${deal.licensor_name}/${deal.licensee_name}: ${String(e).slice(0, 200)}`);
    }
  }
  return result;
}

/**
 * The rows this run attempts. Pure; unit-tested. Rows the fixer tried within retryAfterDays are skipped
 * unless named explicitly. Dec 24 2026: no row is held back for a paid search any more. Perplexity has
 * been out since Oct 15 and the free lookup (issuer wire release, a primary-cited twin row, SEC
 * full-text search from 2001) covers old rows too, so every flag reaches an outcome: corrected and
 * cited, retired as a duplicate, or rejected after MAX_FIX_ATTEMPTS attempts without a primary document.
 */
export function pickQueue(rows: FlaggedDeal[], skip: Set<string>, opts: { maxDeals: number; explicitIds?: boolean }): FlaggedDeal[] {
  return rows.filter(r => opts.explicitIds || !skip.has(r.id)).slice(0, opts.maxDeals);
}

/** Label and flag reason for the report: the last verifier or pipeline note on the row. */
export function outcomeContext(deal: Pick<FlaggedDeal, 'licensor_name' | 'licensee_name' | 'asset_name' | 'verification_notes'>): OutcomeContext {
  const label = `${deal.licensor_name ?? '?'} → ${deal.licensee_name ?? '?'}${deal.asset_name ? ` (${deal.asset_name})` : ''}`;
  const notes = (deal.verification_notes ?? '').replace(/\[\d{4}-\d{2}-\d{2} flag-and-fix:[^\]]*\]/g, '').trim();
  const parts = notes.split(/\s\|\s|\s(?=\[\d{4}-\d{2}-\d{2})/).map(p => p.trim()).filter(Boolean);
  const last = parts[parts.length - 1] ?? 'flagged by the verifier';
  return { label, flaggedBecause: last.length > 220 ? `${last.slice(0, 217)}...` : last };
}

/** True when the row's own citation is on a primary host or either party's domain. */
export function hasPrimaryCitation(deal: Pick<FlaggedDeal, 'source_url' | 'press_release_url' | 'licensor_name' | 'licensee_name'>): boolean {
  const urls = [deal.source_url, deal.press_release_url].filter((u): u is string => !!u);
  return primaryCandidates(urls, { licensor: deal.licensor_name, licensee: deal.licensee_name }).length > 0;
}

async function fixOne(supabase: SupabaseClient, anthropic: Anthropic, perplexityApiKey: string | null, deal: FlaggedDeal, dry = false): Promise<FixOutcome> {
  const ctx = outcomeContext(deal);
  const outcome = await fixOneInner(supabase, anthropic, perplexityApiKey, deal, dry);
  return { ...ctx, ...outcome } as FixOutcome;
}

type BareOutcome =
  | { kind: 'fixed'; dealId: string; url: string; diff: string[]; evidence?: string[] }
  | { kind: 'duplicate'; dealId: string; keeperId: string; url: string | null; evidence?: string[] }
  | { kind: 'rejected'; dealId: string; reason: string }
  | { kind: 'unresolved'; dealId: string; reason: string; attempt: number; retryOn: string };

export type CandidateTerms =
  | { terms: ExtractedTerms; url: string }
  | { terms: null; reason: string; fetched: boolean; fetchFailures: string[] };

/**
 * Null when the extraction may verify a row; else why not. A later document that only mentions the
 * deal (results release, quarterly report) cannot date it, so it is skipped and the next candidate is
 * tried; if none is the announcement the row stays unresolved and, after MAX_FIX_ATTEMPTS, is rejected.
 * Pure; unit-tested.
 */
export function announcementCheck(t: Pick<ExtractedTerms, 'is_announcement'>): string | null {
  return t.is_announcement === false ? 'document mentions the deal but is not its announcement (cannot date it)' : null;
}

/** Fetch each candidate in turn and keep the first extraction whose quotes are in the fetched text. */
async function termsFromCandidates(anthropic: Anthropic, deal: FlaggedDeal, candidates: string[], max = 3): Promise<CandidateTerms> {
  let reason = candidates.length === 0 ? 'no primary source (SEC, exchange, newswire or company site) found' : 'primary source did not describe this deal';
  let fetched = false;
  const fetchFailures: string[] = [];
  for (const candidate of candidates.slice(0, max)) {
    const doc = await fetchDocumentDetailed(candidate);
    if (!doc.text) {
      const why = `${hostOf(candidate) ?? candidate}: ${doc.reason}`;
      fetchFailures.push(why);
      reason = `could not fetch ${candidate} (${doc.reason})`;
      continue;
    }
    const text = doc.text;
    fetched = true;
    const t = await extractTerms(anthropic, deal, candidate, text);
    if (!t || !t.same_deal) { reason = `primary source ${candidate} did not describe this deal`; continue; }
    if (!evidenceSupported(t.evidence, text)) { reason = `extraction from ${candidate} was not supported by the document text`; continue; }
    const notAnnouncement = announcementCheck(t);
    if (notAnnouncement) { reason = `${candidate}: ${notAnnouncement}`; continue; }
    return { terms: t, url: candidate };
  }
  return { terms: null, reason, fetched, fetchFailures };
}

async function fixOneInner(supabase: SupabaseClient, anthropic: Anthropic, perplexityApiKey: string | null, deal: FlaggedDeal, dry = false): Promise<BareOutcome> {
  const parties = { licensor: deal.licensor_name, licensee: deal.licensee_name };
  const existing = [deal.source_url, deal.press_release_url].filter((u): u is string => !!u);
  let candidates = primaryCandidates(existing, parties);
  // Dec 2 2026: a trade-press row looks up the issuer's release or filing before any paid search.
  let lookupIncomplete = false;
  if (candidates.length === 0) {
    const lookup = await lookupPrimaryCandidates(supabase, deal);
    candidates = primaryCandidates(lookup.urls, parties);
    lookupIncomplete = !lookup.complete;
  }
  if (candidates.length === 0 && perplexityApiKey) candidates = primaryCandidates(await searchPrimary(deal, perplexityApiKey), parties);
  if (candidates.length === 0 && lookupIncomplete && !perplexityApiKey) {
    // The lookup could not finish (database or EDGAR error): not an attempt. Logged so the row rotates.
    if (!dry) await log(supabase, 'flagged_lookup_deferred', deal.id, 'primary lookup incomplete; retried in 3 days without counting an attempt', null, false);
    return { kind: 'unresolved', dealId: deal.id, reason: 'primary lookup incomplete', attempt: 0, retryOn: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10) };
  }

  const found = await termsFromCandidates(anthropic, deal, candidates);
  const terms = found.terms;
  const url = found.terms ? found.url : null;
  const lastReason = found.terms ? '' : found.reason;

  if (!terms || !url) {
    const { data: priorRows } = await supabase.from('remediation_log').select('action_taken, created_at')
      .eq('cron_source', FLAG_FIXER_SOURCE).eq('deal_id', deal.id).eq('issue_type', 'flagged_unresolved').limit(50);
    const attempt = countedAttempts((priorRows ?? []) as AttemptRow[]) + 1;
    if (attempt >= MAX_FIX_ATTEMPTS) {
      const reason = `no primary document after ${attempt} attempts (${lastReason})`;
      if (dry) return { kind: 'rejected', dealId: deal.id, reason };
      await supabase.from('deals').update({
        verification_status: 'rejected',
        verified: false,
        verify_attempted_at: new Date().toISOString(),
        verification_notes: appendVerificationNote(deal.verification_notes, `[${today()} flag-and-fix: rejected, ${reason}. Removed from counts; a primary filing re-enters through ingestion.]`),
      }).eq('id', deal.id);
      await log(supabase, 'flagged_rejected_no_source', deal.id, reason, null, false);
      return { kind: 'rejected', dealId: deal.id, reason };
    }
    const retryOn = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    if (dry) return { kind: 'unresolved', dealId: deal.id, reason: lastReason, attempt, retryOn };
    await supabase.from('deals').update({
      verify_attempted_at: new Date().toISOString(),
      verification_notes: appendVerificationNote(deal.verification_notes, `[${today()} flag-and-fix: attempt ${attempt} of ${MAX_FIX_ATTEMPTS}, ${lastReason}; held out of counts, retry ${retryOn}]`),
    }).eq('id', deal.id);
    await log(supabase, 'flagged_unresolved', deal.id, `attempt ${attempt} of ${MAX_FIX_ATTEMPTS}: ${lastReason}`, null, false);
    return { kind: 'unresolved', dealId: deal.id, reason: lastReason, attempt, retryOn };
  }

  return applyTerms(supabase, deal, terms, url, FIXER_MODE, dry);
}

/** How a successful primary-document check is written: the flag-fixer's wording or the pending verifier's. */
interface ApplyMode { tag: string; cronSource: string; fixedIssue: string; duplicateIssue: string }
const FIXER_MODE: ApplyMode = { tag: 'flag-and-fix', cronSource: FLAG_FIXER_SOURCE, fixedIssue: 'flagged_fixed', duplicateIssue: 'flagged_duplicate' };
export const PRIMARY_VERIFY_SOURCE = 'primary_verify';
const PENDING_MODE: ApplyMode = { tag: 'primary-verify', cronSource: PRIMARY_VERIFY_SOURCE, fixedIssue: 'pending_verified', duplicateIssue: 'pending_duplicate' };

/**
 * The document supports the deal: retire the row as the duplicate of a verified, cited row
 * that already holds it, or correct it from the document, cite it and set it verified.
 */
async function applyTerms(supabase: SupabaseClient, deal: FlaggedDeal, terms: ExtractedTerms, url: string, mode: ApplyMode, dry = false): Promise<BareOutcome> {
  // Already held by a verified, cited row? Then this one is its duplicate.
  const { data: others } = await supabase.from('deals')
    .select('id, licensor_name, licensee_name, announced_date, upfront_usd, total_deal_value_usd, verification_status, source_url, press_release_url, is_synthetic')
    .or(`licensor_name.ilike.%${likeToken(terms.licensor ?? deal.licensor_name)}%,licensee_name.ilike.%${likeToken(terms.licensor ?? deal.licensor_name)}%`)
    .limit(200);
  const keeper = findKeeper(deal.id, terms, (others ?? []) as CandidateRow[]);
  if (keeper) {
    if (dry) return { kind: 'duplicate', dealId: deal.id, keeperId: keeper.id, url, evidence: terms.evidence };
    return markDuplicate(supabase, deal, keeper.id, url, mode);
  }

  const patch: Record<string, unknown> = buildPatch(deal, terms);
  if (rolesReversed(deal, terms)) {
    const { data: full } = await supabase.from('deals')
      .select('licensor_name, licensee_name, licensor_id, licensee_id, licensor_country, licensee_country, licensor_region, licensee_region')
      .eq('id', deal.id).maybeSingle();
    if (full) Object.assign(patch, {
      licensor_name: full.licensee_name, licensee_name: full.licensor_name, licensor_id: full.licensee_id, licensee_id: full.licensor_id,
      licensor_country: full.licensee_country, licensee_country: full.licensor_country, licensor_region: full.licensee_region, licensee_region: full.licensor_region,
    });
  }
  const diff = describeDiff(deal, patch).filter(d => !/^(licensor|licensee)_(id|country|region)/.test(d));
  if (dry) return { kind: 'fixed', dealId: deal.id, url, diff, evidence: terms.evidence };
  const money = ['upfront_usd', 'total_deal_value_usd'].some(k => usd(patch[k] ?? deal[k as keyof FlaggedDeal]) != null);
  const update: Record<string, unknown> = {
    ...patch,
    // A row cited to trade press is re-cited to the primary document (trade press is a lead, not a source).
    ...primaryCitationFields(isPrimaryUrl(deal.source_url) ? deal.source_url! : url, deal),
    source_url: isPrimaryUrl(deal.source_url) ? deal.source_url : url,
    press_release_url: isPrimaryUrl(deal.press_release_url) ? deal.press_release_url : (isPressReleaseUrl(url) ? url : deal.press_release_url),
    verification_status: 'verified',
    verified: true,
    verify_attempted_at: new Date().toISOString(),
    ...(money ? { terms_disclosed: true } : {}),
    verification_notes: appendVerificationNote(deal.verification_notes,
      `[${today()} ${mode.tag}: ${mode === FIXER_MODE ? 're-sourced from' : 'verified against'} ${url}${deal.source_url && !isPrimaryUrl(deal.source_url) ? ` (was cited to ${deal.source_url})` : ''}; ${diff.length ? diff.join('; ') : 'record matched the source'}]`),
  };
  const { error } = await supabase.from('deals').update(update).eq('id', deal.id);
  if (error?.code === '23505') {
    // The corrected terms collide with a row that already holds them.
    const { data: twin } = await supabase.from('deals').select('id')
      .eq('licensor_name', deal.licensor_name).eq('licensee_name', deal.licensee_name)
      .eq('total_deal_value_usd', (patch.total_deal_value_usd ?? deal.total_deal_value_usd) as number)
      .neq('id', deal.id).limit(1).maybeSingle();
    if (twin?.id) return markDuplicate(supabase, deal, twin.id, url, mode);
  }
  if (error) throw new Error(`save: ${error.message}`);
  await log(supabase, mode.fixedIssue, deal.id, diff.join('; ') || 'record matched the source; cited and verified', url, false, mode.cronSource);
  return { kind: 'fixed', dealId: deal.id, url, diff };
}

async function markDuplicate(supabase: SupabaseClient, deal: FlaggedDeal, keeperId: string, url: string | null, mode: ApplyMode = FIXER_MODE): Promise<BareOutcome> {
  await supabase.from('deals').update({
    verification_status: 'rejected',
    verified: false,
    duplicate_of: keeperId,
    verify_attempted_at: new Date().toISOString(),
    verification_notes: appendVerificationNote(deal.verification_notes,
      `[${today()} ${mode.tag}: duplicate of ${keeperId} (same deal, already verified and cited${url ? `; checked against ${url}` : ''}). Removed from counts.]`),
  }).eq('id', deal.id);
  await log(supabase, mode.duplicateIssue, deal.id, `duplicate of ${keeperId}`, keeperId, false, mode.cronSource);
  return { kind: 'duplicate', dealId: deal.id, keeperId, url };
}

// ─── Settled flags: retire without a model call (Dec 24 2026) ──────────────

/**
 * 307 of the 1,270 flagged rows were already settled and only their status said otherwise:
 * 220 synthetic rows (superseded dedupe copies and the fabricated rows of migrations 051/053) and
 * 87 real rows whose duplicate_of points at a verified, cited keeper. Both are off every surface
 * (deals_verified excludes synthetic and duplicate_of rows), and the fixer never selected them
 * (is_synthetic = false filter) or re-extracted the keeper's deal. They are closed here as
 * 'rejected', with the reason on the row and in remediation_log. No dedupe group is read, so this
 * works while recompute_deal_dedupe() is not promoting new rows.
 */
export interface SettledRow {
  id: string;
  is_synthetic: boolean | null;
  duplicate_of: string | null;
  verification_notes: string | null;
}
export interface KeeperRow {
  id: string;
  verification_status: string | null;
  is_synthetic: boolean | null;
  duplicate_of: string | null;
  source_url: string | null;
  press_release_url: string | null;
  source_filing_id: string | null;
}
export type SettledAction = 'retire_duplicate' | 'retire_synthetic' | null;

/** What closes a settled flag, or null when the row needs the fixer. Pure; unit-tested. */
export function settledAction(row: SettledRow, keeper: KeeperRow | null): SettledAction {
  const keeperHolds = !!keeper && keeper.id !== row.id && keeper.verification_status === 'verified' && !keeper.is_synthetic
    && !keeper.duplicate_of && !!(keeper.source_url || keeper.press_release_url || keeper.source_filing_id);
  if (row.duplicate_of && keeperHolds) return 'retire_duplicate';
  if (row.is_synthetic) return 'retire_synthetic';
  return null;
}

export interface SettledResult { scanned: number; retiredDuplicate: number; retiredSynthetic: number; left: number; planned: Array<{ id: string; action: Exclude<SettledAction, null>; keeperId: string | null }>; errors: string[] }

export async function retireSettledFlags(supabase: SupabaseClient, options?: { dryRun?: boolean; max?: number }): Promise<SettledResult> {
  const dry = !!options?.dryRun;
  const max = options?.max ?? 500;
  const out: SettledResult = { scanned: 0, retiredDuplicate: 0, retiredSynthetic: 0, left: 0, planned: [], errors: [] };
  const { data, error } = await supabase.from('deals').select('id, is_synthetic, duplicate_of, verification_notes')
    .eq('verification_status', 'flagged').or('is_synthetic.eq.true,duplicate_of.not.is.null').limit(max);
  if (error) { out.errors.push(`pick: ${error.message}`); return out; }
  const rows = (data ?? []) as SettledRow[];
  out.scanned = rows.length;
  const keeperIds = [...new Set(rows.map(r => r.duplicate_of).filter((x): x is string => !!x))];
  const keepers = new Map<string, KeeperRow>();
  for (let i = 0; i < keeperIds.length; i += 200) {
    const { data: ks, error: kErr } = await supabase.from('deals')
      .select('id, verification_status, is_synthetic, duplicate_of, source_url, press_release_url, source_filing_id').in('id', keeperIds.slice(i, i + 200));
    if (kErr) { out.errors.push(`keepers: ${kErr.message}`); return out; }
    for (const k of (ks ?? []) as KeeperRow[]) keepers.set(k.id, k);
  }
  for (const row of rows) {
    const keeper = row.duplicate_of ? keepers.get(row.duplicate_of) ?? null : null;
    const action = settledAction(row, keeper);
    if (!action) { out.left++; continue; }
    out.planned.push({ id: row.id, action, keeperId: action === 'retire_duplicate' ? keeper!.id : null });
    if (action === 'retire_duplicate') out.retiredDuplicate++; else out.retiredSynthetic++;
    if (dry) continue;
    const note = action === 'retire_duplicate'
      ? `[${today()} flag-and-fix: retired, duplicate of ${keeper!.id} (verified and cited). Removed from counts.]`
      : `[${today()} flag-and-fix: retired, synthetic row${row.duplicate_of ? ` superseded by ${row.duplicate_of}` : ''}; never on a public surface.]`;
    const { error: uErr } = await supabase.from('deals').update({
      verification_status: 'rejected',
      verified: false,
      verification_notes: appendVerificationNote(row.verification_notes, note),
    }).eq('id', row.id).eq('verification_status', 'flagged');
    if (uErr) { out.errors.push(`${row.id}: ${uErr.message}`); continue; }
    await log(supabase, action === 'retire_duplicate' ? 'flagged_duplicate' : 'flagged_retired_synthetic', row.id,
      action === 'retire_duplicate' ? `duplicate of ${keeper!.id}` : 'synthetic row retired', keeper?.id ?? null, false);
  }
  return out;
}

// ─── Pending deals: verification from the primary document ─────────────────

export interface PrimaryVerifyResult {
  attempted: number;
  verified: number;
  duplicates: number;
  /** Cited document did not support the row: flagged, so the fixer takes it (owner rule). */
  flagged: number;
  /** Document could not be fetched: left pending, retried after 12 hours. */
  deferred: number;
  /** Trade-press rows whose primary document was found by lookup (lib/ingestion/primary-lookup.ts). */
  lookedUp?: number;
  /** Trade-press rows with no primary document found yet: left pending, looked up again later. */
  noPrimary?: number;
  /** Rows flagged because their cited document stayed unfetchable (FETCH_DEFERRAL_CAP). Also counted in flagged. */
  fetchExhausted?: number;
  /** Why documents could not be fetched this run, by "host: reason" (e.g. "www.prnewswire.com: HTTP 403"). */
  fetchFailures?: Record<string, number>;
  flaggedDeals: Array<{ id: string; label: string; reason: string }>;
  errors: string[];
}

/**
 * Deferral cap (Dec 6 2026). A pending row whose cited document cannot be fetched used to be re-stamped
 * every 12 hours forever: 51 PR Newswire rows from the Dec 3 catch-up sat pending with no reason recorded,
 * while the same pages fetched fine from a workstation. Each deferral is now logged with its reason
 * (remediation_log issue 'pending_fetch_deferred'), and after FETCH_DEFERRAL_CAP.attempts deferrals spread
 * over at least FETCH_DEFERRAL_CAP.minDays the row is flagged, so the flag-fixer's lookup and its
 * reject-after-3-attempts rule decide it instead.
 */
export const FETCH_DEFERRAL_CAP = { attempts: 6, minDays: 3 } as const;
export const FETCH_DEFERRED_ISSUE = 'pending_fetch_deferred';

/** True when this deferral (the one being recorded now) exhausts the cap, given the earlier deferral rows. */
export function fetchDeferralExhausted(prior: Array<{ created_at: string | null }>, now = Date.now(), cap = FETCH_DEFERRAL_CAP): boolean {
  if (prior.length + 1 < cap.attempts) return false;
  const first = Math.min(...prior.map(r => (r.created_at ? Date.parse(r.created_at) : NaN)).filter(Number.isFinite));
  return Number.isFinite(first) && now - first >= cap.minDays * 86_400_000;
}

/**
 * Verify pending deals from the primary document they cite, newest first (Nov 23 2026).
 *
 * Perplexity has been out of quota since Oct 15 and nothing became verified after Sep 30.
 * Every row the filing and newswire pipelines insert already cites its primary document,
 * so the check needs no search: fetch that document by code, extract the terms, require the
 * quotes to be in the fetched text, then verify (correcting from the document), retire as a
 * duplicate, or flag with the reason so the flag-fixer resolves it.
 */
export async function verifyPendingFromPrimary(
  supabase: SupabaseClient,
  anthropicApiKey: string,
  options?: { maxDeals?: number; timeBudgetMs?: number; retryAfterHours?: number },
): Promise<PrimaryVerifyResult> {
  const start = Date.now();
  const maxDeals = options?.maxDeals ?? 6;
  const budget = options?.timeBudgetMs ?? 100_000;
  const cutoff = new Date(Date.now() - (options?.retryAfterHours ?? 12) * 3_600_000).toISOString();
  const result: PrimaryVerifyResult = { attempted: 0, verified: 0, duplicates: 0, flagged: 0, deferred: 0, flaggedDeals: [], errors: [] };

  const { data: rows, error } = await supabase.from('deals')
    .select(`${DEAL_COLUMNS}, created_at`)
    .eq('verification_status', 'pending').eq('is_synthetic', false)
    .or(`verify_attempted_at.is.null,verify_attempted_at.lt.${cutoff}`)
    .order('created_at', { ascending: false })
    .limit(maxDeals * 10);
  if (error) { result.errors.push(`pick: ${error.message}`); return result; }
  // Dec 2 2026: rows cited only to trade press are no longer skipped; their primary document is looked
  // up (issuer newswire release, a primary-cited twin row, SEC full-text search) before any model call.
  const queue = ((rows ?? []) as FlaggedDeal[]).filter(d => hasPrimaryCitation(d) || withinLookupWindow(d.announced_date)).slice(0, maxDeals);
  if (queue.length === 0) return result;

  const anthropic = new Anthropic(withSpendGuard('primary-verify', { apiKey: anthropicApiKey }));
  for (const deal of queue) {
    if (isTimeBudgetExceeded(start, budget)) break;
    result.attempted++;
    try {
      const parties = { licensor: deal.licensor_name, licensee: deal.licensee_name };
      let candidates = primaryCandidates([deal.source_url, deal.press_release_url].filter((u): u is string => !!u), parties);
      let lookedUp = false;
      if (candidates.length === 0) {
        lookedUp = true;
        const lookup = await lookupPrimaryCandidates(supabase, deal);
        candidates = primaryCandidates(lookup.urls, parties);
        if (candidates.length === 0) {
          // No primary document yet (the issuer release may not be out, or not on a source we read):
          // stays pending, out of public counts, and is looked up again after retryAfterHours.
          await supabase.from('deals').update({ verify_attempted_at: new Date().toISOString() }).eq('id', deal.id);
          result.noPrimary = (result.noPrimary ?? 0) + 1;
          continue;
        }
        result.lookedUp = (result.lookedUp ?? 0) + 1;
      }
      let found = await termsFromCandidates(anthropic, deal, candidates, 2);
      if (!found.terms && !found.fetched && !lookedUp) {
        // The cited release could not be fetched with our declared agent (GlobeNewswire article pages
        // answer 403): the same release is usually the issuer's SEC exhibit or another wire's copy.
        const lookup = await lookupPrimaryCandidates(supabase, deal);
        const more = primaryCandidates(lookup.urls, parties).filter(u => !candidates.includes(u));
        if (more.length > 0) {
          const firstFailures = found.fetchFailures;
          found = await termsFromCandidates(anthropic, deal, more, 2);
          if (!found.terms) found = { ...found, fetchFailures: [...firstFailures, ...found.fetchFailures] };
        }
      }
      if (found.terms) {
        const outcome = await applyTerms(supabase, deal, found.terms, found.url, PENDING_MODE);
        if (outcome.kind === 'duplicate') result.duplicates++; else result.verified++;
        continue;
      }
      const stamp = new Date().toISOString();
      for (const f of found.fetchFailures) result.fetchFailures = { ...result.fetchFailures, [f]: (result.fetchFailures?.[f] ?? 0) + 1 };
      if (!found.fetched) {
        const why = found.fetchFailures.join('; ') || found.reason;
        const { data: prior } = await supabase.from('remediation_log').select('created_at')
          .eq('cron_source', PRIMARY_VERIFY_SOURCE).eq('issue_type', FETCH_DEFERRED_ISSUE).eq('deal_id', deal.id).limit(50);
        const priorRows = (prior ?? []) as Array<{ created_at: string | null }>;
        await log(supabase, FETCH_DEFERRED_ISSUE, deal.id, `deferral ${priorRows.length + 1}: ${why}`, null, false, PRIMARY_VERIFY_SOURCE);
        if (!fetchDeferralExhausted(priorRows)) {
          await supabase.from('deals').update({
            verify_attempted_at: stamp,
            // One note on the first deferral; later ones are in remediation_log only, so the note does not grow every 12 hours.
            ...(priorRows.length === 0 ? { verification_notes: appendVerificationNote(deal.verification_notes, `[${today()} primary-verify: deferred, ${why}]`) } : {}),
          }).eq('id', deal.id);
          result.deferred++;
          continue;
        }
        found = { ...found, reason: `cited document unfetchable after ${priorRows.length + 1} attempts over ${FETCH_DEFERRAL_CAP.minDays}+ days (${why})` };
        result.fetchExhausted = (result.fetchExhausted ?? 0) + 1;
      }
      await supabase.from('deals').update({
        verification_status: 'flagged',
        verify_attempted_at: stamp,
        verification_notes: appendVerificationNote(deal.verification_notes, `[${today()} primary-verify: flagged, ${found.reason}]`),
      }).eq('id', deal.id);
      await log(supabase, 'pending_flagged', deal.id, found.reason, null, false, PRIMARY_VERIFY_SOURCE);
      result.flagged++;
      result.flaggedDeals.push({ id: deal.id, label: outcomeContext(deal).label, reason: found.reason });
    } catch (e) {
      // Budget refusals land here too: the row stays pending and unstamped, so it is first in line tomorrow.
      result.errors.push(`${deal.licensor_name}/${deal.licensee_name}: ${String(e).slice(0, 200)}`);
      if (/Daily AI budget reached/.test(String(e))) break;
    }
  }
  return result;
}

/** Rows the free primary lookup covers without a paid search: announced in the last LOOKUP_WINDOW_DAYS. */
export const LOOKUP_WINDOW_DAYS = 180;
export function withinLookupWindow(announced: string | null | undefined, now = Date.now()): boolean {
  const t = announced ? Date.parse(announced) : NaN;
  return Number.isFinite(t) && now - t <= LOOKUP_WINDOW_DAYS * 86_400_000;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** A short distinctive token of a company name, safe inside a PostgREST ilike. */
export function likeToken(name: string | null | undefined): string {
  const stem = companyDomainStem(name) ?? (name || '').split(/\s+/)[0] ?? '';
  return stem.replace(/[^a-z0-9]/gi, '').slice(0, 20) || 'zzzz';
}
