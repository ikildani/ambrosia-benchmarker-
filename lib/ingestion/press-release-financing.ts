/**
 * Financing rounds announced in issuer press releases -> company_financing_events
 * (Search & Evaluation company signals, migration 209).
 *
 * press_releases already holds the PR Newswire / GlobeNewswire / Business Wire feeds. A release whose
 * headline has the issuer announcing its own round ("Arctic Therapeutics closes oversubscribed US$21.5
 * million financing", "KymaThera Announces $80 Million Series B Financing", "Bambusa Therapeutics
 * Announces Pricing of Upsized Initial Public Offering") is a primary record of that financing: the
 * company's own statement on a wire. Trade press (STAT, Fierce, Endpoints, Labiotech) is a lead, not a
 * source of record, so only the three wires are read. No AI and no fetching: deterministic rules over
 * stored headlines.
 *
 * Rules (pure, classifyFinancingHeadline):
 *   - the headline starts with the issuer, then an announcing verb (announces / closes / completes /
 *     raises / secures / prices …);
 *   - after the verb, a round term (Series A–F, seed, financing round, private placement, IPO, public
 *     or registered direct offering, "$X million financing");
 *   - nothing that makes it someone else's round or not an equity raise: a possessive before the round
 *     ("Partner Oblenio Bio's Series B"), debt / royalty / loan / grant / milestone / fund language,
 *     results, acquisitions, investigations.
 * The issuer phrase must equal one company's name key (legal forms dropped, sector words kept); a key
 * shared by unrelated companies is skipped. A USD amount is kept (amount_usd); "up to" amounts and other
 * currencies keep amount_usd NULL with the amount in metadata.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { companyKeys, loadMatchSubjects, nameKey, type MatchSubject } from './signal-match';

export const PR_WIRE_SOURCES = ['prnewswire', 'globenewswire', 'businesswire'] as const;

export type PrFinancingType = 'equity_round' | 'ipo' | 'public_offering' | 'private_placement';

export interface PrFinancing {
  issuer: string;
  type: PrFinancingType;
  amount: number | null;
  currency: string | null;
  upTo: boolean;
}

const VERB = /^(.{2,90}?)\s*(?:,\s*inc\.?,?\s*)?\s+(?:today\s+)?(announces?|announced|closes?|closed|completes?|completed|raises?|raised|secures?|secured|prices?|priced|lands|nets|receives|obtains|reports closing of)\b(.*)$/i;
const ROUND = /\b(series\s+[a-f](?:\d|\+|-?\d)?\b|pre-?seed|seed(?:\s+(?:round|financing|funding|extension))?\b|financing\s+round|funding\s+round|equity\s+(?:financing|round)|crossover\s+(?:round|financing)|private\s+placement|\bpipe\b|initial\s+public\s+offering|\bipo\b|public\s+offering|registered\s+direct\s+offering|(?:\d|million|billion)\s*(?:in\s+)?(?:new\s+)?(?:financing|funding)\b|oversubscribed\s+(?:financing|round|funding)|\bfinancing\b)/i;
const EXCLUDE = /\b(royalt(?:y|ies)|loan|debt|credit\s+facility|term\s+loan|notes?\s+due|senior\s+notes|convertible\s+(?:senior\s+)?notes|bonds?\b|grant|award|non-?dilutive|milestone|licen[cs]e|acquisition|acquire|merger|tender\s+offer|repurchase|buyback|restructur|investigat|lawsuit|class\s+action|results|quarter|fiscal|guidance|fund\s+(?:i|ii|iii|iv|v)\b|venture\s+fund|launches\s+(?:a\s+)?(?:\$|fund)|webcast|conference|to\s+present|participation\s+in|invests?\s+in|investment\s+in|nasdaq\s+(?:delisting|notice)|deficiency|warrant\s+(?:exercise|inducement)|at-the-market|\batm\b|shelf|termination|withdraw|postpone|intent\s+to|proposed|files?\s+(?:for|registration)|confidential(?:ly)?\s+submi)/i;
const POSSESSIVE_BEFORE_ROUND = /\b[\w.-]+(?:'s|’s|s')\s+(?:[\w$€£.,-]+\s+){0,6}?(series|seed|financing|funding|round|offering|placement|ipo)\b/i;
const PARTNER = /\b(partner|portfolio\s+company|investee|subsidiary|spin-?out|backed)\b/i;

/** Amount in the headline: "$80 Million", "US$21.5 million", "€12 Million", "NT$900 Million", "CHF 4 Million". */
export function parseAmount(text: string): { amount: number; currency: string; upTo: boolean } | null {
  const m = /(up\s+to\s+|over\s+|more\s+than\s+|approximately\s+)?(US\$|USD\s?|NT\$|HK\$|A\$|C\$|S\$|\$|€|EUR\s?|£|GBP\s?|CHF\s?|SEK\s?|DKK\s?|NOK\s?|RMB\s?|CNY\s?|¥|JPY\s?|KRW\s?|₩)\s?(\d+(?:[.,]\d+)?)\s*(million|billion|mn|bn|m|b)\b/i.exec(text);
  if (!m) return null;
  const cur = m[2].trim().toUpperCase();
  const currency = cur === '$' || cur === 'US$' || cur === 'USD' ? 'USD'
    : cur === '€' ? 'EUR' : cur === '£' ? 'GBP' : cur === '¥' ? 'JPY' : cur === '₩' ? 'KRW'
    : cur === 'NT$' ? 'TWD' : cur === 'HK$' ? 'HKD' : cur === 'A$' ? 'AUD' : cur === 'C$' ? 'CAD' : cur === 'S$' ? 'SGD'
    : cur === 'RMB' ? 'CNY' : cur;
  const n = Number(m[3].replace(',', '.'));
  const unit = m[4].toLowerCase();
  const mult = unit.startsWith('b') ? 1e9 : 1e6;
  if (!Number.isFinite(n) || n <= 0) return null;
  return { amount: Math.round(n * mult), currency, upTo: /up\s+to/i.test(m[1] ?? '') };
}

function decode(s: string): string {
  return s.replace(/&#8217;|&rsquo;/g, '’').replace(/&#8216;|&lsquo;/g, '‘').replace(/&amp;/g, '&').replace(/&quot;|&#8220;|&#8221;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}

/** The issuer's own financing round in a headline, or null. */
export function classifyFinancingHeadline(raw: string | null | undefined): PrFinancing | null {
  const h = decode(raw ?? '');
  if (!h || h.length > 300) return null;
  const m = VERB.exec(h);
  if (!m) return null;
  const issuer = m[1].replace(/\s*\((?:nasdaq|nyse|otc|tsx|asx|hkex|lse|aim|euronext|six|ticker)[^)]*\)/gi, '').replace(/[,:;\s]+$/, '').trim();
  const rest = m[3];
  if (!ROUND.test(rest)) return null;
  if (EXCLUDE.test(h)) return null;
  if (POSSESSIVE_BEFORE_ROUND.test(rest) || PARTNER.test(rest.split(ROUND)[0] ?? '') || PARTNER.test(issuer)) return null;
  if (/^(stat\+?|fierce|endpoints|exclusive|breaking|update|correction)\b/i.test(issuer)) return null;
  const type: PrFinancingType = /initial\s+public\s+offering|\bipo\b/i.test(rest) ? 'ipo'
    : /public\s+offering|registered\s+direct/i.test(rest) ? 'public_offering'
    : /private\s+placement|\bpipe\b/i.test(rest) ? 'private_placement'
    : 'equity_round';
  // A public offering of a company that is not yet listed would be an IPO; one that is listed is a
  // follow-on. Both are raises. A plain "financing" without a round word needs an amount.
  if (type === 'equity_round' && !/series|seed|round|oversubscribed/i.test(rest) && !parseAmount(rest)) return null;
  const amt = parseAmount(rest);
  return { issuer, type, amount: amt?.amount ?? null, currency: amt?.currency ?? null, upTo: amt?.upTo ?? false };
}

export interface PressReleaseRow {
  id: string;
  source: string;
  source_url: string | null;
  headline: string | null;
  published_at: string | null;
}

export interface PrFinancingEventRow {
  company_id: string;
  event_type: PrFinancingType;
  amount_usd: number | null;
  amount_offered_usd: number | null;
  currency: string | null;
  announced_at: string;
  source: 'press_release';
  source_url: string;
  source_id: string;
  evidence: string;
  metadata: Record<string, unknown>;
  fetched_at: string;
}

/** name key -> company ids (several rows of one family count as one owner). */
export function buildIssuerIndex(subjects: MatchSubject[]): Map<string, MatchSubject[]> {
  const idx = new Map<string, MatchSubject[]>();
  for (const s of subjects) for (const k of companyKeys(s.name, s.name_variations).en) {
    const a = idx.get(k);
    if (a) { if (!a.some(x => x.id === s.id)) a.push(s); } else idx.set(k, [s]);
  }
  return idx;
}

/** Companies the issuer phrase names: every row of one owner (family or same name key), else []. */
export function resolveIssuer(issuer: string, idx: Map<string, MatchSubject[]>): MatchSubject[] {
  const hits = idx.get(nameKey(issuer)) ?? [];
  const owners = new Set(hits.map(s => s.family_id ?? nameKey(s.name)));
  return owners.size === 1 ? hits : [];
}

export function financingEvents(pr: PressReleaseRow, idx: Map<string, MatchSubject[]>, now = new Date()): PrFinancingEventRow[] {
  if (!(PR_WIRE_SOURCES as readonly string[]).includes(pr.source) || !pr.published_at || !pr.source_url || !/^https:\/\//.test(pr.source_url)) return [];
  const f = classifyFinancingHeadline(pr.headline);
  if (!f) return [];
  const companies = resolveIssuer(f.issuer, idx);
  return companies.map(c => ({
    company_id: c.id,
    event_type: f.type,
    amount_usd: f.currency === 'USD' && !f.upTo ? f.amount : null,
    amount_offered_usd: f.currency === 'USD' && f.upTo ? f.amount : null,
    currency: f.currency,
    announced_at: pr.published_at!.slice(0, 10),
    source: 'press_release' as const,
    source_url: pr.source_url!,
    source_id: `press_release:${pr.id}`,
    evidence: `${pr.source} ${pr.published_at!.slice(0, 10)}: "${decode(pr.headline ?? '')}"`.slice(0, 1000),
    metadata: { press_release_id: pr.id, wire: pr.source, headline_key: decode(pr.headline ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(), issuer_phrase: f.issuer, amount: f.amount, currency: f.currency, up_to: f.upTo },
    fetched_at: now.toISOString(),
  }));
}

export function dedupeFinancingRows(rows: PrFinancingEventRow[]): PrFinancingEventRow[] {
  const best = new Map<string, PrFinancingEventRow>();
  for (const r of rows) {
    const k = `${r.company_id}|${r.announced_at}|${String(r.metadata.headline_key ?? r.evidence).toLowerCase()}`;
    const cur = best.get(k);
    if (!cur || r.source_id < cur.source_id) best.set(k, r);
  }
  return [...best.values()];
}

export interface PrFinancingRunResult {
  releases: number;
  classified: number;
  matched: number;
  events: number;
  written: number;
  errors: string[];
  sample: Array<{ company: string; headline: string; type: string }>;
  unmatchedIssuers: string[];
  rows?: PrFinancingEventRow[];
}

/** Coarse SQL pre-filter; the classifier decides. */
const HEADLINE_FILTER = ['series', 'financing', 'funding', 'seed', 'placement', 'public offering', 'raises', 'direct offering'];

export async function runPressReleaseFinancing(
  supabase: SupabaseClient,
  opts: { dryRun?: boolean; sinceDays?: number | null; now?: Date; subjects?: MatchSubject[] } = {},
): Promise<PrFinancingRunResult> {
  const r: PrFinancingRunResult = { releases: 0, classified: 0, matched: 0, events: 0, written: 0, errors: [], sample: [], unmatchedIssuers: [] };
  const now = opts.now ?? new Date();
  const subjects = opts.subjects ?? await loadMatchSubjects(supabase);
  const idx = buildIssuerIndex(subjects);
  const byId = new Map(subjects.map(s => [s.id, s]));
  const rows: PrFinancingEventRow[] = [];
  const since = opts.sinceDays == null ? null : new Date(now.getTime() - opts.sinceDays * 86_400_000).toISOString();
  for (let from = 0; ; from += 1000) {
    let q = supabase.from('press_releases').select('id, source, source_url, headline, published_at')
      .in('source', [...PR_WIRE_SOURCES])
      .or(HEADLINE_FILTER.map(w => `headline.ilike.%${w}%`).join(','))
      .order('id').range(from, from + 999);
    if (since) q = q.gte('published_at', since);
    const { data, error } = await q;
    if (error) { r.errors.push(`press_releases: ${error.message}`); break; }
    for (const pr of (data ?? []) as PressReleaseRow[]) {
      r.releases++;
      const f = classifyFinancingHeadline(pr.headline);
      if (!f) continue;
      r.classified++;
      const ev = financingEvents(pr, idx, now);
      if (!ev.length) { if (r.unmatchedIssuers.length < 400) r.unmatchedIssuers.push(f.issuer); continue; }
      r.matched++;
      rows.push(...ev);
      if (r.sample.length < 60) r.sample.push({ company: byId.get(ev[0].company_id)?.name ?? ev[0].company_id, headline: (pr.headline ?? '').slice(0, 140), type: f.type });
    }
    if ((data ?? []).length < 1000) break;
  }
  // One release is often stored once per feed (PR_Newswire_Pharma and _Biotech): one event per
  // company, day and headline, keeping the lowest press_releases id so re-runs pick the same row.
  const unique = dedupeFinancingRows(rows);
  rows.length = 0;
  rows.push(...unique);
  r.events = rows.length;
  if (opts.dryRun) { r.rows = rows; return r; }
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('company_financing_events').upsert(rows.slice(i, i + 500), { onConflict: 'company_id,source,source_id' });
    if (error) { r.errors.push(`upsert: ${error.message}`); break; }
    r.written += Math.min(500, rows.length - i);
  }
  return r;
}
