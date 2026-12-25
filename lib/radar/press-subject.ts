/**
 * Is a company the SUBJECT of a press item, or only mentioned in passing?
 *
 * press_releases.companies_mentioned lists every company a text names, so a
 * weekly news roundup ("This week in charts: China deals, stock flatlines and
 * Lilly's M&A spree") is attached to a dozen companies, and a keyword anywhere
 * in it ("restructuring") used to become a strategic-review signal for all of
 * them. These helpers keep a signal only when the company is named in the
 * headline and the keyword is about that company.
 *
 * Pure: no I/O.
 */

/** Words that never identify a company on their own. */
const GENERIC = new Set([
  'bio', 'pharma', 'pharmaceutical', 'pharmaceuticals', 'therapeutics', 'therapeutic', 'therapy', 'therapies', 'biotech',
  'biotechnology', 'biosciences', 'bioscience', 'sciences', 'science', 'global', 'health', 'healthcare', 'medical',
  'medicine', 'medicines', 'life', 'group', 'international', 'national', 'american', 'european', 'china', 'chinese',
  'japan', 'korea', 'first', 'new', 'one', 'united', 'states', 'general', 'advanced', 'precision', 'cell', 'cells', 'gene',
  'immune', 'oncology', 'vaccine', 'vaccines', 'molecular', 'clinical', 'research', 'capital', 'partners', 'ventures',
  'holdings', 'holding', 'technologies', 'technology', 'systems', 'solutions', 'labs', 'laboratories', 'the', 'and', 'of',
  'for', 'company', 'inc', 'corp', 'ltd', 'limited', 'genetics', 'genomics', 'diagnostics', 'devices', 'discovery',
  'innovations', 'innovation', 'biologics', 'biopharma', 'biopharmaceutical', 'biopharmaceuticals', 'food', 'drug',
  'administration', 'europe', 'development', 'prior', 'sponsor', 'path', 'lung', 'sponsor', 'longevity', 'medicines',
]);

const LEGAL_SUFFIX_RE =
  /[,\s]+(inc\.?|incorporated|corp\.?|corporation|ltd\.?|limited|plc|llc|lp|co\.?|company|ag|sa|s\.a\.?|nv|n\.v\.?|se|gmbh|a\/s|ab|oy|kk|pty|holdings?)\s*$/i;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalize(s: string): string {
  return (s || '')
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/\s+/g, ' ');
}

/**
 * Text patterns that identify the company: the cleaned full name plus its first
 * distinctive word (>= 4 letters, not generic). "Eli Lilly and Company Limited
 * (UK)" → ["eli lilly and", "lilly"]; "Hutchmed" → ["hutchmed"]; "Cell Therapy
 * Limited" → [] (nothing distinctive, never treated as a subject).
 */
export function companyNamePatterns(name: string): string[] {
  const out = new Set<string>();
  for (const part of (name || '').split('/')) {
    let s = normalize(part).replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s*\(.*$/, '').trim();
    for (let i = 0; i < 3; i++) s = s.replace(LEGAL_SUFFIX_RE, '').trim();
    s = s.replace(/[.,]+$/, '').trim();
    const words = s.split(/[^a-z0-9&']+/).map(w => w.replace(/'s$/, '')).filter(Boolean);
    const distinctive = words.filter(w => !GENERIC.has(w) && /[a-z]/.test(w));
    if (distinctive.length === 0) continue;
    if (s.length >= 4) out.add(s);
    const brand = distinctive.find(w => w.replace(/[^a-z0-9]/g, '').length >= 4);
    if (brand) out.add(brand);
  }
  return [...out];
}

function mentions(text: string, patterns: string[]): boolean {
  const t = normalize(text);
  return patterns.some(p => t.includes(p) && new RegExp(`(^|[^a-z0-9])${escapeRe(p)}([^a-z0-9]|$)`, 'i').test(t));
}

/** Weekly charts, roundups, newsletters: never about one company. */
const ROUNDUP_RE =
  /\b(this week in|week in (?:review|biotech|charts)|in charts|roundup|round-up|round up|briefing|news in brief|digest|newsletter|what we're watching|the week ahead|top \d+|\d+ (?:things|stories|deals) (?:to|we)|recap|daily (?:dose|scan)|endpoints (?:at|weekly))\b/i;

export function isRoundupHeadline(headline: string): boolean {
  return ROUNDUP_RE.test(normalize(headline));
}

export interface PressForSubject {
  headline: string;
  body_text?: string | null;
  /** press_releases.source: 'news' for third-party articles, wire names otherwise. */
  source?: string | null;
}

/** True when the company is named in a (non-roundup) headline. */
export function headlineNamesCompany(headline: string, companyName: string): boolean {
  if (isRoundupHeadline(headline)) return false;
  const patterns = companyNamePatterns(companyName);
  return patterns.length > 0 && mentions(headline, patterns);
}

/**
 * True when the item is about the company: named in a headline that is not a
 * roundup. A lead-paragraph mention is not enough: wire releases about a hire
 * name the hire's former employers there, and articles name competitors.
 */
export function isCompanySubject(pr: PressForSubject, companyName: string): boolean {
  return headlineNamesCompany(pr.headline, companyName);
}

function sentences(text: string): string[] {
  return (text || '').replace(/\s+/g, ' ').split(/(?<=[.!?;])\s+(?=[A-Z"\u201c(])/);
}

/**
 * Keywords (from `keywords`, lower-case) that the item uses ABOUT the company:
 * in the headline, or in a body sentence that names it. In a company-issued
 * wire release that the company is the subject of, "the Company" / "we" / "our"
 * sentences count too. Empty when the company is not the subject.
 */
export function keywordsAboutCompany(pr: PressForSubject, companyName: string, keywords: readonly string[]): string[] {
  if (!isCompanySubject(pr, companyName)) return [];
  const patterns = companyNamePatterns(companyName);
  const isWire = !!pr.source && pr.source.toLowerCase() !== 'news';
  const relevant: string[] = [normalize(pr.headline)];
  for (const s of sentences(pr.body_text ?? '')) {
    if (mentions(s, patterns) || (isWire && /\b(?:the company|we|our)\b/i.test(s))) relevant.push(normalize(s));
  }
  return keywords.filter(kw => relevant.some(r => r.includes(kw)));
}
