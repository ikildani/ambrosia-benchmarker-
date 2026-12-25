/**
 * Primary-document lookup for deals first seen in trade press (Dec 2 2026).
 *
 * Trade press (BioPharma Dive, BioSpace, BioWorld, STAT) is a lead, not a source of record:
 * public counts take only rows cited to a filing or the issuer's own press release. Until now the
 * only way a trade-press row found its primary document was a Perplexity search, and Perplexity has
 * been out of quota since Oct 15. So verifyPendingFromPrimary skipped those rows (no primary
 * citation) and fixFlaggedDeals skipped them too: Silence/Merck KGaA, Rona/Roche, argenx/Unnatural
 * Products, Shionogi/F2G, Gilead/Genesis, Schrödinger/Enpicom sat pending, and Ollin/J&J and two
 * Insmed/Sanofi rows sat flagged, none of them ever attempted.
 *
 * This lookup needs no paid search. In order:
 *   1. press_releases: an issuer newswire release (PR Newswire, GlobeNewswire, Business Wire)
 *      published within WIRE_WINDOW_DAYS of the announcement that names both parties;
 *   2. deals: another row for the same two parties within 45 days that already cites a primary
 *      document (an exchange filing or newswire release), whose citation is reused;
 *   3. SEC EDGAR full-text search: an 8-K, 6-K or 425 naming both parties, filed from 3 days before
 *      to 10 days after the announcement (free; SEC asks for a declared User-Agent, which we send).
 * Candidates go through the same verbatim-evidence extraction as every other primary check, so a
 * wrong candidate costs one extraction and is then discarded; it can never verify a row by itself.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { companyDomainStem } from './deal-verifier';
import { eftsSearch, hitToDocument, type EftsHit } from './edgar-fts';

export const WIRE_WINDOW_DAYS = 4;
/**
 * Dec 24 2026: trade press dates a deal by its article, often days after the issuer's release
 * (Zymeworks/Roche: release Oct 23, row Oct 27; Nxera/AbbVie: release Nov 4, row Nov 10). Both the
 * wire and EDGAR searches now reach LOOKBACK_DAYS before the row's date; the forward edge is unchanged.
 */
export const LOOKBACK_DAYS = 7;
const DEAL_WINDOW_DAYS = 45;
const ISSUER_WIRE_SOURCES = ['prnewswire', 'globenewswire', 'businesswire'];
const PRIMARY_URL_RE = /(sec\.gov|businesswire\.com|prnewswire\.com|prnewswire\.co\.uk|globenewswire\.com|newswire\.ca|accesswire\.com|hkexnews\.hk|sse\.com\.cn|szse\.cn|cninfo\.com\.cn|release\.tdnet\.info|asx\.com\.au|dart\.fss\.or\.kr)/i;

export interface LookupDeal {
  id: string;
  licensor_name: string | null;
  licensee_name: string | null;
  asset_name?: string | null;
  announced_date: string | null;
  deal_type?: string | null;
}

export interface LookupResult {
  urls: string[];
  /** Where each URL came from, same order: 'wire', 'deal_row', 'edgar'. */
  via: string[];
  /** False when a step could not run (database or EDGAR error): the caller must not count it as an attempt. */
  complete: boolean;
}

const LEGAL_SUFFIX_RE = /[,.]?\s+\b(inc|incorporated|corp|corporation|ltd|limited|plc|llc|lp|co|company|ag|sa|se|nv|bv|ab|as|asa|oyj|gmbh|kgaa|s\.?p\.?a|k\.?k|holdings?|group)\b\.?/gi;

/** "Insmed Incorporated" -> "Insmed"; "Merck KGaA" -> "Merck KGaA"; CJK prefix dropped when an English name is given in parentheses. */
export function searchName(name: string | null | undefined): string | null {
  if (!name) return null;
  let n = name.trim();
  // "荣昌生物制药（烟台）股份有限公司 (RemeGen)": prefer the Latin name in parentheses.
  const latinParen = n.match(/[（(]\s*([A-Za-z][A-Za-z0-9 .&'-]{2,60})\s*[)）]/);
  if (/[㐀-鿿가-힯぀-ヿ]/.test(n) && latinParen) n = latinParen[1];
  n = n.split(/\s+\/\s+|\s*\(/)[0].trim();
  // Keep KGaA: "Merck KGaA" is the name that tells it from Merck & Co.
  const keepKgaa = /\bmerck kgaa\b/i.test(n);
  n = n.replace(LEGAL_SUFFIX_RE, '').replace(/[,.]+$/, '').trim();
  if (keepKgaa && !/kgaa/i.test(n)) n = `${n} KGaA`;
  return n.length >= 3 && /[A-Za-z]/.test(n) ? n : null;
}

/** Distinctive lower-case token of a name; short names (F2G, ANI) fall back to the whole name. */
export function partyStem(name: string | null | undefined): string | null {
  const n = searchName(name);
  if (!n) return null;
  const stem = companyDomainStem(n);
  if (stem) return stem;
  const compact = n.toLowerCase().replace(/[^a-z0-9]/g, '');
  return compact.length >= 3 ? compact : null;
}

const dayMs = 86_400_000;
const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10);

/**
 * Dec 24 2026: 390 of the ~700 uncited flagged rows carry a placeholder date on the 1st or 15th
 * (month- or year-precision from early pipelines: Karuna -> BMS sits at 2024-06-15, the deal was
 * announced 2023-12-22). A -3/+10 day EDGAR window can never find their filing. For such dates the
 * search and twin-row windows widen to APPROX_WINDOW_DAYS either side; the extraction still has to
 * confirm same_deal and quote the document, and the corrected date comes from the document.
 */
export const APPROX_WINDOW_DAYS = 400;
export function isApproximateDate(iso: string | null | undefined): boolean {
  return !!iso && /^\d{4}-\d{2}-(01|15)$/.test(iso.slice(0, 10));
}

function mentions(text: string, stem: string | null): boolean {
  if (!stem) return false;
  return new RegExp(`\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(text);
}

/** Score an issuer release for this deal: both parties named is required; headline mentions and the asset rank higher. Pure; unit-tested. */
export function scoreWireRow(row: { headline: string | null; body_text: string | null }, deal: LookupDeal): number {
  const a = partyStem(deal.licensor_name);
  const b = partyStem(deal.licensee_name);
  if (!a || !b || a === b) return 0;
  const head = row.headline ?? '';
  const text = `${head} ${row.body_text ?? ''}`;
  if (!mentions(text, a) || !mentions(text, b)) return 0;
  let score = 1;
  if (mentions(head, a)) score += 1;
  if (mentions(head, b)) score += 1;
  const asset = (deal.asset_name ?? '').split(/[,(/]/)[0].trim();
  if (asset.length >= 4 && text.toLowerCase().includes(asset.toLowerCase())) score += 1;
  return score;
}

/**
 * Prefer the press-release exhibit of a filing over the cover form. With earliestFirst (a placeholder
 * date, so the true date is unknown), filings of the same rank go oldest first: the first filing
 * naming both parties is usually the announcement; later ones are milestone or amendment news.
 * Pure; unit-tested.
 */
export function rankEdgarHits(hits: EftsHit[], opts: { earliestFirst?: boolean } = {}): string[] {
  const docs = hits.map(hitToDocument).filter((d): d is NonNullable<ReturnType<typeof hitToDocument>> => !!d);
  const rank = (t: string) => (/^EX-99/i.test(t) ? 0 : /^(8-K|6-K|425)/i.test(t) ? 1 : 2);
  const order = (x: typeof docs[number], y: typeof docs[number]) =>
    rank(x.fileType) - rank(y.fileType) || (opts.earliestFirst ? (x.filingDate || '9999').localeCompare(y.filingDate || '9999') : 0);
  return [...new Map(docs.sort(order).map(d => [d.url, d])).values()].map(d => d.url);
}

export async function lookupPrimaryCandidates(
  supabase: SupabaseClient,
  deal: LookupDeal,
  opts: { edgar?: boolean; max?: number } = {},
): Promise<LookupResult> {
  const out: LookupResult = { urls: [], via: [], complete: true };
  const max = opts.max ?? 3;
  const push = (url: string | null | undefined, via: string) => {
    if (!url || !PRIMARY_URL_RE.test(url) || out.urls.includes(url) || out.urls.length >= max) return;
    out.urls.push(url);
    out.via.push(via);
  };
  const date = deal.announced_date ? Date.parse(deal.announced_date) : NaN;
  const nameA = searchName(deal.licensor_name);
  const nameB = searchName(deal.licensee_name);
  const stemA = partyStem(deal.licensor_name);
  const stemB = partyStem(deal.licensee_name);
  if (!Number.isFinite(date) || !stemA || !stemB || stemA === stemB) return out;
  const approx = isApproximateDate(deal.announced_date);
  const dealWindow = approx ? APPROX_WINDOW_DAYS : DEAL_WINDOW_DAYS;

  // 1. Issuer newswire release already stored by the feed persister.
  try {
    const { data, error } = await supabase.from('press_releases')
      .select('source_url, headline, body_text, published_at')
      .in('source', ISSUER_WIRE_SOURCES)
      .gte('published_at', isoDay(date - Math.max(WIRE_WINDOW_DAYS, LOOKBACK_DAYS) * dayMs))
      .lte('published_at', isoDay(date + (WIRE_WINDOW_DAYS + 1) * dayMs))
      .or(`headline.ilike.%${stemA}%,body_text.ilike.%${stemA}%,headline.ilike.%${stemB}%`)
      .limit(80);
    if (error) throw new Error(error.message);
    const scored = (data ?? [])
      .map(r => ({ url: r.source_url as string, s: scoreWireRow(r as { headline: string | null; body_text: string | null }, deal) }))
      .filter(r => r.s > 0)
      .sort((x, y) => y.s - x.s);
    for (const r of scored) push(r.url, 'wire');
  } catch {
    out.complete = false;
  }

  // 2. Another row for the same parties that already cites a primary document.
  try {
    const { data, error } = await supabase.from('deals')
      .select('id, licensor_name, licensee_name, announced_date, source_url, press_release_url')
      .neq('id', deal.id)
      .gte('announced_date', isoDay(date - dealWindow * dayMs))
      .lte('announced_date', isoDay(date + dealWindow * dayMs))
      .or(`licensor_name.ilike.%${stemA}%,licensee_name.ilike.%${stemA}%`)
      .limit(50);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) {
      const names = `${r.licensor_name ?? ''} ${r.licensee_name ?? ''}`;
      if (!mentions(names, stemA) || !mentions(names, stemB)) continue;
      push(r.press_release_url as string | null, 'deal_row');
      push(r.source_url as string | null, 'deal_row');
    }
  } catch {
    out.complete = false;
  }

  // 3. SEC full-text search: either party's 8-K / 6-K / 425 naming the other.
  if (opts.edgar !== false && out.urls.length < max && nameA && nameB) {
    try {
      const page = await eftsSearch({
        q: `"${nameA}" "${nameB}"`,
        startdt: isoDay(date - (approx ? APPROX_WINDOW_DAYS : LOOKBACK_DAYS) * dayMs),
        enddt: isoDay(Math.min(Date.now(), date + (approx ? APPROX_WINDOW_DAYS : 10) * dayMs)),
        forms: ['8-K', '6-K', '425'],
        size: 20,
      });
      if (page.parseFailed || (page.status !== 200 && page.status !== 500)) out.complete = false;
      for (const url of rankEdgarHits(page.hits, { earliestFirst: approx })) push(url, 'edgar');
    } catch {
      out.complete = false;
    }
  }
  return out;
}

/** True when a URL is on a host whose documents count as primary. */
export function isPrimaryUrl(url: string | null | undefined): boolean {
  return !!url && PRIMARY_URL_RE.test(url);
}
