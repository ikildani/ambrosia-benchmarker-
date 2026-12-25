/**
 * Going-concern language classifier.
 *
 * A full-text hit for "substantial doubt" is not a going-concern finding: nearly
 * every clinical-stage 10-K carries a risk factor that says a failure to raise
 * capital "could raise substantial doubt", and companies whose plans resolve the
 * doubt say it "has been alleviated". Only the auditor's going-concern paragraph
 * or management's present-tense conclusion ("these conditions raise substantial
 * doubt", "substantial doubt exists", "management has concluded that there is
 * substantial doubt") counts.
 *
 * Pure: no I/O. Used by the SEC financials ingest (on the filing text) and by
 * the ranking features (on extracted intent-signal quotes).
 */

export type GoingConcernClass =
  /** Auditor or management concludes substantial doubt exists. */
  | 'conclusive'
  /** Substantial doubt was raised but management's plans alleviate it. */
  | 'alleviated'
  /** Hypothetical / conditional risk-factor phrasing only. */
  | 'hypothetical'
  /** A bare fragment ("substantial doubt about our ability to continue as a going concern") with no verb to judge. */
  | 'unclear'
  /** No substantial-doubt language at all. */
  | 'none';

/**
 * Runway beyond this (months) contradicts a going-concern conclusion: three
 * years of cash on hand cannot support a doubt about the next twelve months,
 * so the flag is stale or the filing text was misread.
 */
export const GOING_CONCERN_MAX_RUNWAY_MONTHS = 36;

const DOUBT_RE = /substantial\s+doubt/i;
const CONTINUE_RE = /going[\s-]+concern|ability\s+to\s+continue/i;

// "there is no / not substantial doubt", "no conditions or events that raise".
const NO_DOUBT_RE =
  /\b(?:no|not)\s+(?:\w+\s+){0,2}substantial\s+doubt|\b(?:do|does|did)\s+not\s+(?:\w+\s+){0,2}raise\s+substantial\s+doubt|\bno\s+(?:such\s+)?conditions?\s+(?:or|and)\s+events?\b|\bnot\s+(?:identified|aware\s+of)\s+(?:any\s+)?conditions/i;

// "plans do not alleviate", "cannot conclude ... will alleviate", "cannot be relied upon to mitigate",
// "while management believes its plans will alleviate ..., these plans are not within its control".
const NEGATED_ALLEVIATE_RE = new RegExp(
  [
    String.raw`\b(?:not|cannot|can\s+not|unable|no\s+assurance|insufficient|without)\b[^.;]{0,140}\b(?:alleviat|mitigat)\w*`,
    String.raw`\b(?:alleviat|mitigat)\w*\b[^.;]{0,200}\b(?:are|is)\s+not\b`,
    String.raw`\bwhile\b[^.;]{0,200}\balleviat\w*`,
  ].join('|'),
  'i',
);

// ASC 205-40 methodology text: describes the test, concludes nothing.
const METHODOLOGY_RE =
  /\bwhen\s+substantial\s+doubt\s+exists\b|\bevaluat\w*\s+whether\b|\b(?:is|are)\s+required\s+to\s+evaluate\b|\bmust\s+provide\b|\bdetermining\s+the\s+extent\b|\bconclude\s+whether\b|\bconsidered\s+whether\b|\bforward-looking\s+statements?\b|\bin\s+accordance\s+with\b[^.]{0,80}\b(?:asu|asc|subtopic)\b/i;

// Completed alleviation: "has been alleviated", "was alleviated by our plans", "plans alleviate the
// substantial doubt", "serve to mitigate the conditions that historically raised".
const ALLEVIATED_RE =
  /\b(?:has|have|had|was|were|is)\s+(?:been\s+)?(?:subsequently\s+)?alleviated\b|\bplans?\s+(?:sufficiently\s+)?alleviates?\s+(?:the\s+)?(?:substantial|conditions)|\bserves?\s+to\s+(?:alleviate|mitigate)\b|\b(?:historically|previously)\s+(?:raised|identified)\b|\bprior\s+substantial\s+doubt\b/i;

// Modal / conditional words that turn the sentence into a hypothetical.
const HYPOTHETICAL_RE =
  /\b(?:could|may|might|would|should|can|if|unless|whether|absent|in the event|were\s+to|to the extent|potential(?:ly)?|possible|possibility|risk\s+that|in the future)\b/i;

// Plans under way ("to alleviate the conditions that raise substantial doubt, we plan to ...")
// presuppose the doubt exists.
const PLANS_UNDER_WAY_RE = /\b(?:to|steps\s+to|plans?\s+to|efforts\s+to|intended\s+to)\s+(?:alleviate|mitigate)\b/i;

const CONCLUSIVE_RE = new RegExp(
  [
    // "these conditions raise substantial doubt" / auditor: "...losses that raise substantial doubt"; "casts substantial doubt"
    String.raw`\b(?:raise|raises|raised|cast|casts)\s+substantial\s+doubt`,
    // "substantial doubt exists / persists / remains"
    String.raw`substantial\s+doubt\b[^.]{0,120}?\b(?:exists?|persists?|remains?)\b`,
    // "there is / there was substantial doubt"
    String.raw`\bthere\s+(?:is|was|exists)\s+substantial\s+doubt`,
    // "concluded / determined that (there is) substantial doubt"
    String.raw`\b(?:concluded|determined|identified)\b[^.]{0,60}substantial\s+doubt`,
    // "auditor ... expressed / included ... substantial doubt"
    String.raw`\b(?:expressed|included|contains?)\b[^.]{0,80}substantial\s+doubt`,
  ].join('|'),
  'i',
);

/** Classify one sentence or quote. */
export function classifyGoingConcernSentence(sentence: string): GoingConcernClass {
  const s = (sentence || '').replace(/\s+/g, ' ').replace(/[\u2018\u2019]/g, "'").trim();
  if (!DOUBT_RE.test(s) || !CONTINUE_RE.test(s)) return 'none';
  // A negated alleviation ("plans do not alleviate the substantial doubt") is the
  // strongest going-concern statement there is; test it before "not ... doubt".
  if (NEGATED_ALLEVIATE_RE.test(s)) return 'conclusive';
  if (METHODOLOGY_RE.test(s)) return 'hypothetical';
  if (NO_DOUBT_RE.test(s)) return 'alleviated';
  if (ALLEVIATED_RE.test(s)) return 'alleviated';
  if (PLANS_UNDER_WAY_RE.test(s)) return 'conclusive';
  if (HYPOTHETICAL_RE.test(s)) return 'hypothetical';
  if (CONCLUSIVE_RE.test(s)) return 'conclusive';
  return 'unclear';
}

/** Split text into sentences that mention substantial doubt. */
export function goingConcernSentences(text: string): string[] {
  const flat = (text || '').replace(/\s+/g, ' ');
  // Sentence split on . ; ! ? followed by a space and a capital / quote / bullet.
  const parts = flat.split(/(?<=[.;!?])\s+(?=[A-Z"(\u201c\u2022])/);
  return parts.filter(p => DOUBT_RE.test(p));
}

export interface GoingConcernTextResult {
  classification: GoingConcernClass;
  /** First sentence that drove the classification. */
  evidence: string | null;
  counts: Record<GoingConcernClass, number>;
}

/**
 * Classify a whole filing. A conclusive sentence makes the filing conclusive
 * unless the filing also says the doubt was alleviated (ASC 205-40: doubt raised
 * and then alleviated is not a going-concern finding) and never says the plans
 * fail to alleviate it.
 */
export function classifyGoingConcernText(text: string): GoingConcernTextResult {
  const counts: Record<GoingConcernClass, number> = { conclusive: 0, alleviated: 0, hypothetical: 0, unclear: 0, none: 0 };
  const first: Partial<Record<GoingConcernClass, string>> = {};
  let negatedAlleviation: string | null = null;
  for (const sentence of goingConcernSentences(text)) {
    const c = classifyGoingConcernSentence(sentence);
    counts[c]++;
    if (!first[c]) first[c] = sentence.slice(0, 400);
    if (c === 'conclusive' && !negatedAlleviation && /alleviat|mitigat/i.test(sentence)) negatedAlleviation = sentence.slice(0, 400);
  }
  if (negatedAlleviation) return { classification: 'conclusive', evidence: negatedAlleviation, counts };
  const order: GoingConcernClass[] = ['alleviated', 'conclusive', 'unclear', 'hypothetical'];
  for (const c of order) {
    if (counts[c] > 0) return { classification: c, evidence: first[c] ?? null, counts };
  }
  return { classification: 'none', evidence: null, counts };
}

/**
 * Final going-concern flag: conclusive language that the balance sheet does not
 * contradict. Runway above GOING_CONCERN_MAX_RUNWAY_MONTHS vetoes the flag; an
 * unknown runway (profitable filer, missing XBRL) leaves the text decision.
 */
export function corroborateGoingConcern(flag: boolean | null, runwayMonths: number | null | undefined): boolean | null {
  if (flag !== true) return flag;
  if (runwayMonths !== null && runwayMonths !== undefined && Number.isFinite(Number(runwayMonths)) && Number(runwayMonths) > GOING_CONCERN_MAX_RUNWAY_MONTHS) return false;
  return true;
}

/** Minimal HTML → text for SEC filing documents. */
export function filingHtmlToText(html: string): string {
  return (html || '')
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<ix:header>[\s\S]*?<\/ix:header>/gi, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6]|td)>/gi, '. ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;|&#xa0;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#8217;|&#x2019;|&rsquo;/gi, "'")
    .replace(/&#8220;|&#8221;|&ldquo;|&rdquo;/gi, '"')
    .replace(/&#\d+;|&\w+;/g, ' ')
    .replace(/\s*\.\s*(?:\.\s*)+/g, '. ')
    .replace(/\s+/g, ' ')
    .trim();
}
