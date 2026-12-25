/**
 * Search & Evaluation — rights by territory.
 *
 * A regional buyer's first question about any asset is "are rights open in MY
 * territory, who holds the rest, and how do you know?". This module is the
 * TypeScript half of that answer:
 *
 *   1. A canonical territory vocabulary (24 leaf territories) and the composite
 *      names deals use for them ("Greater China", "ex-US", "APAC").
 *   2. A normalizer that turns a deal's territory fields into leaf territories,
 *      or `unknown_scope` when it cannot tell (it never guesses).
 *   3. The ledger derivation: which deal holds which territory of a program.
 *
 * Migration 219 implements the same normalizer and derivation in SQL
 * (radar_territory_* functions and radar_refresh_territory_rights()). The
 * alias table there is generated from TERRITORY_ALIASES below and a test keeps
 * the two in step (__tests__/lib/territory-rights-219.test.ts). Change both or
 * neither.
 */

// ═══════════════════════════════════════════════════════════════════════
// VOCABULARY
// ═══════════════════════════════════════════════════════════════════════

/** Leaf territories, in display order. Every composite expands to a set of these. */
export const TERRITORY_LEAVES = [
  'us', 'canada', 'mexico', 'brazil', 'latam',
  'eu', 'uk', 'switzerland', 'europe_other', 'russia_cis', 'turkey',
  'israel', 'gcc', 'mena', 'africa',
  'japan', 'china', 'hong_kong_macau', 'taiwan', 'south_korea', 'asean', 'india', 'asia_other',
  'australia_nz',
] as const;
export type TerritoryLeaf = (typeof TERRITORY_LEAVES)[number];

export const TERRITORY_LABELS: Record<TerritoryLeaf, { label: string; longLabel: string }> = {
  us: { label: 'US', longLabel: 'United States (incl. Puerto Rico and US territories)' },
  canada: { label: 'Canada', longLabel: 'Canada' },
  mexico: { label: 'Mexico', longLabel: 'Mexico' },
  brazil: { label: 'Brazil', longLabel: 'Brazil' },
  latam: { label: 'Other Latin America', longLabel: 'Latin America and the Caribbean except Mexico and Brazil' },
  eu: { label: 'EU/EEA', longLabel: 'European Union, Norway, Iceland, Liechtenstein and European microstates' },
  uk: { label: 'UK', longLabel: 'United Kingdom' },
  switzerland: { label: 'Switzerland', longLabel: 'Switzerland' },
  europe_other: { label: 'Other Europe', longLabel: 'Non-EU Balkans and Ukraine' },
  russia_cis: { label: 'Russia/CIS', longLabel: 'Russia, the CIS, the Caucasus and Central Asia' },
  turkey: { label: 'Turkey', longLabel: 'Turkey' },
  israel: { label: 'Israel', longLabel: 'Israel' },
  gcc: { label: 'GCC', longLabel: 'Saudi Arabia, UAE, Qatar, Kuwait, Bahrain and Oman' },
  mena: { label: 'Other MENA', longLabel: 'Middle East and North Africa outside the GCC' },
  africa: { label: 'Sub-Saharan Africa', longLabel: 'Africa outside North Africa' },
  japan: { label: 'Japan', longLabel: 'Japan' },
  china: { label: 'Mainland China', longLabel: "Mainland China (People's Republic of China)" },
  hong_kong_macau: { label: 'Hong Kong/Macau', longLabel: 'Hong Kong SAR and Macau SAR' },
  taiwan: { label: 'Taiwan', longLabel: 'Taiwan' },
  south_korea: { label: 'South Korea', longLabel: 'Republic of Korea' },
  asean: { label: 'Southeast Asia', longLabel: 'ASEAN member states and Timor-Leste' },
  india: { label: 'India', longLabel: 'India' },
  asia_other: { label: 'Other Asia', longLabel: 'Pakistan, Bangladesh, Sri Lanka, Nepal, Mongolia and other Asian markets' },
  australia_nz: { label: 'Australia/NZ', longLabel: 'Australia and New Zealand' },
};

export function isTerritoryLeaf(v: string): v is TerritoryLeaf {
  return (TERRITORY_LEAVES as readonly string[]).includes(v);
}

export function territoryLabel(v: string): string {
  return isTerritoryLeaf(v) ? TERRITORY_LABELS[v].label : v;
}

const L = (...leaves: TerritoryLeaf[]): TerritoryLeaf[] => leaves;

const GREATER_CHINA = L('china', 'hong_kong_macau', 'taiwan');
const ASIA = L('japan', 'china', 'hong_kong_macau', 'taiwan', 'south_korea', 'asean', 'india', 'asia_other');
const EUROPE = L('eu', 'uk', 'switzerland', 'europe_other');
const LATIN_AMERICA = L('mexico', 'brazil', 'latam');
const MIDDLE_EAST = L('gcc', 'mena');

/**
 * Special alias targets:
 *   ALL  worldwide.
 *   ROW  "rest of world": everything the licensor did not keep. Only resolvable
 *        as the base of an exclusion ("rest of world excluding Asia"); on its
 *        own it is unknown scope, because what was kept is not stated.
 */
export type AliasTarget = TerritoryLeaf[] | 'ALL' | 'ROW';

function countries(names: string[], leaf: TerritoryLeaf): Record<string, TerritoryLeaf[]> {
  return Object.fromEntries(names.map(n => [n, [leaf]]));
}

/**
 * Normalized alias -> territories. Keys are in normalized token form (see
 * normalizeToken): lowercase ASCII, no punctuation, filler words removed.
 * The migration's radar_territory_aliases seed is generated from this map.
 */
export const TERRITORY_ALIASES: Record<string, AliasTarget> = {
  // ── Worldwide and remainder ──
  global: 'ALL', worldwide: 'ALL', world: 'ALL', 'world wide': 'ALL', ww: 'ALL', international: 'ALL',
  'rest of world': 'ROW', row: 'ROW', 'rest world': 'ROW', 'remaining': 'ROW',

  // ── Americas ──
  ...countries(['us', 'usa', 'united states', 'united states of america', 'puerto rico', 'district of columbia',
    'us virgin islands', 'virgin islands', 'us possessions', 'possessions', 'guam'], 'us'),
  canada: ['canada'],
  mexico: ['mexico'],
  brazil: ['brazil'],
  ...countries(['argentina', 'chile', 'colombia', 'peru', 'ecuador', 'venezuela', 'uruguay', 'paraguay', 'bolivia',
    'panama', 'costa rica', 'guatemala', 'honduras', 'el salvador', 'nicaragua', 'dominican republic', 'cuba',
    'jamaica', 'belize', 'suriname', 'guyana', 'trinidad', 'tobago', 'haiti', 'bahamas', 'barbados',
    'caribbean', 'central america'], 'latam'),
  'north america': L('us', 'canada'),
  'us canada': L('us', 'canada'),
  americas: L('us', 'canada', ...LATIN_AMERICA),
  'latin america': LATIN_AMERICA, latam: LATIN_AMERICA,
  'south america': L('brazil', 'latam'),

  // ── Europe ──
  ...countries(['eu', 'european union', 'eea', 'european economic area', 'eu27', 'eu28', 'eu countries',
    'austria', 'belgium', 'bulgaria', 'croatia', 'cyprus', 'czech republic', 'czechia', 'denmark', 'estonia',
    'finland', 'france', 'germany', 'greece', 'hungary', 'ireland', 'italy', 'latvia', 'lithuania', 'luxembourg',
    'malta', 'netherlands', 'poland', 'portugal', 'romania', 'slovakia', 'slovenia', 'spain', 'sweden',
    'norway', 'iceland', 'liechtenstein', 'lichtenstein', 'monaco', 'san marino', 'vatican', 'vatican city',
    'vatican republic', 'andorra', 'benelux', 'nordics', 'nordic', 'scandinavia', 'iberia'], 'eu'),
  ...countries(['uk', 'united kingdom', 'great britain', 'britain', 'england', 'scotland', 'wales',
    'northern ireland', 'gb'], 'uk'),
  switzerland: ['switzerland'],
  ...countries(['albania', 'bosnia', 'herzegovina', 'serbia', 'montenegro', 'north macedonia', 'macedonia',
    'kosovo', 'ukraine', 'balkans'], 'europe_other'),
  ...countries(['russia', 'russian federation', 'cis', 'commonwealth of independent states', 'former ussr',
    'eurasia', 'eaeu', 'belarus', 'kazakhstan', 'uzbekistan', 'kyrgyzstan', 'tajikistan', 'turkmenistan',
    'armenia', 'azerbaijan', 'georgia', 'moldova', 'caucasus', 'central asia'], 'russia_cis'),
  ...countries(['turkey', 'turkiye'], 'turkey'),
  europe: EUROPE, european: EUROPE, 'western europe': L('eu', 'uk', 'switzerland'),
  'eastern europe': L('eu', 'europe_other'), eu5: L('eu', 'uk'), dach: L('eu', 'switzerland'),
  'eu uk': L('eu', 'uk'), 'us eu': L('us', 'eu'),
  emea: L(...EUROPE, 'russia_cis', 'turkey', 'israel', ...MIDDLE_EAST, 'africa'),

  // ── Middle East and Africa ──
  israel: ['israel'],
  ...countries(['saudi arabia', 'kingdom of saudi arabia', 'ksa', 'uae', 'united arab emirates', 'qatar',
    'kuwait', 'bahrain', 'oman', 'gcc', 'gulf', 'gulf cooperation council'], 'gcc'),
  ...countries(['egypt', 'jordan', 'lebanon', 'iraq', 'iran', 'syria', 'yemen', 'libya', 'tunisia', 'algeria',
    'morocco', 'palestine', 'palestinian territories', 'gaza', 'gaza strip', 'west bank', 'sudan', 'levant',
    'north africa'], 'mena'),
  'middle east': MIDDLE_EAST, mena: MIDDLE_EAST, 'western asian': MIDDLE_EAST,
  ...countries(['south africa', 'republic of south africa', 'nigeria', 'kenya', 'ghana', 'ethiopia', 'uganda',
    'tanzania', 'angola', 'mozambique', 'namibia', 'botswana', 'zimbabwe', 'zambia', 'malawi', 'senegal',
    'ivory coast', 'cote divoire', 'cameroon', 'benin', 'togo', 'mali', 'niger', 'burkina faso', 'guinea',
    'guinea bissau', 'sierra leone', 'liberia', 'gambia', 'cape verde', 'madagascar', 'mauritius', 'rwanda',
    'eritrea', 'lesotho', 'swaziland', 'eswatini', 'djibouti', 'africa', 'sub saharan africa',
    'southern africa', 'west africa', 'east africa'], 'africa'),

  // ── Asia-Pacific ──
  japan: ['japan'],
  ...countries(['china', 'mainland china', 'china mainland', 'chinese mainland', 'mainland', 'prc',
    'peoples republic of china', 'mainland peoples republic of china'], 'china'),
  ...countries(['hong kong', 'macau', 'macao', 'hong kong macau', 'hk'], 'hong_kong_macau'),
  ...countries(['taiwan', 'republic of china'], 'taiwan'),
  ...countries(['south korea', 'korea', 'republic of korea', 'rok'], 'south_korea'),
  ...countries(['singapore', 'malaysia', 'thailand', 'vietnam', 'viet nam', 'indonesia', 'philippines',
    'myanmar', 'burma', 'cambodia', 'laos', 'brunei', 'brunei darussalam', 'east timor', 'timor leste',
    'asean', 'southeast asia', 'south east asia', 'southeast asian', 'sea'], 'asean'),
  india: ['india'],
  ...countries(['pakistan', 'bangladesh', 'sri lanka', 'nepal', 'bhutan', 'maldives', 'mongolia',
    'afghanistan', 'north korea', 'papua new guinea'], 'asia_other'),
  ...countries(['australia', 'new zealand', 'anz', 'oceania'], 'australia_nz'),
  'greater china': GREATER_CHINA, 'greater china region': GREATER_CHINA, 'china region': GREATER_CHINA,
  asia: ASIA, asian: ASIA, 'east asia': L('japan', 'china', 'hong_kong_macau', 'taiwan', 'south_korea'),
  'south asia': L('india', 'asia_other'),
  'asia pacific': L(...ASIA, 'australia_nz'), apac: L(...ASIA, 'australia_nz'),
  'pacific rim': L(...ASIA, 'australia_nz'), 'asia pac': L(...ASIA, 'australia_nz'),
};

// ═══════════════════════════════════════════════════════════════════════
// NORMALIZER
// ═══════════════════════════════════════════════════════════════════════
//
// Every regular expression below has a twin in migration 219. JavaScript and
// Postgres ARE agree on these patterns because they use no lookaround, no
// lazy quantifiers and only literal alternations; the PGlite parity check
// in the PR description ran both over every linked deal.

/** Words that carry no territory meaning inside a territory token. */
export const FILLER_WORDS = [
  'the', 'certain', 'select', 'selected', 'other', 'all', 'key', 'specified', 'its', 'and', 'in', 'for', 'with',
  'including', 'includes', 'include', 'only', 'exclusive', 'co', 'nonexclusive', 'non', 'rights', 'right',
  'markets', 'market', 'countries', 'country', 'territories', 'territory', 'region', 'regions', 'sar', 'special',
  'administrative', 'member', 'nations', 'royalties', 'royalty', 'profit', 'share', 'additional', 'most', 'parts',
  'part', 'some', 'several', 'related', 'adjacent', 'major', 'emerging', 'licensed', 'jv', 'joint', 'venture',
  'commercialization', 'development', 'commercial', 'states',
  // A second exclusion word inside an exclusion list ("ex-US, excluding Canada and Japan").
  'excluding', 'excludes', 'exclude', 'except', 'outside', 'overseas',
] as const;
// 'states' is a filler ("ASEAN member states") but 'united states' survives
// because aliases are looked up before and after filler removal.

const FILLER_RE = new RegExp(`\\b(${FILLER_WORDS.join('|')})\\b`, 'g');
const SKIP_RE = /\b(retain|retains|retained|rofr|first refusal|first negotiation|potentially|pending|option for)\b/;
const EXCLUSION_RE = /\b(excluding|excludes|exclude|except|other than|outside of|outside|ex)\b/;
const GLOBAL_WORD_RE = /\b(global|worldwide|international)\b/;

/**
 * lowercase ASCII; drops punctuation except list separators; a parenthetical
 * that says "including" becomes its own clause (it adds territories, even after
 * an exclusion); other ( ) become commas; & becomes "and".
 */
export function cleanTerritoryText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9 ,;/|()&.'_-]/g, ' ')
    .replace(/[.']/g, '')
    .replace(/[_-]/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/\(([^()]*\b(including|includes)\b[^()]*)\)/g, ' ; $1 ; ')
    .replace(/[()]/g, ' , ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Strips filler words and digits from one list token. */
export function normalizeToken(token: string): string {
  return token
    .replace(/\b[0-9]+\b/g, ' ')
    .replace(FILLER_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

type TokenResult = { kind: 'leaves'; leaves: TerritoryLeaf[] } | { kind: 'all' } | { kind: 'row' } | { kind: 'none' };

/** wordFallback: a token that is not an alias but says "global" / "worldwide" means everywhere. */
function lookup(token: string, wordFallback = true): TokenResult {
  const t = token.replace(/\s+/g, ' ').trim();
  if (!t) return { kind: 'none' };
  const direct = TERRITORY_ALIASES[t];
  const hit = direct ?? TERRITORY_ALIASES[normalizeToken(t)];
  if (hit === 'ALL') return { kind: 'all' };
  if (hit === 'ROW') return { kind: 'row' };
  if (hit) return { kind: 'leaves', leaves: [...hit] };
  if (wordFallback && GLOBAL_WORD_RE.test(t)) return { kind: 'all' };
  return { kind: 'none' };
}

/** Splits a list part into tokens on , / + and the word "and". */
export function splitTokens(part: string): string[] {
  return part.split(/,|\/|\+|\band\b/).map(s => s.trim()).filter(Boolean);
}

interface ListResult {
  leaves: Set<TerritoryLeaf>;
  all: boolean;
  row: boolean;
  recognized: number;
  unrecognized: number;
}

function parseList(part: string): ListResult {
  const out: ListResult = { leaves: new Set(), all: false, row: false, recognized: 0, unrecognized: 0 };
  const whole = lookup(part, false);
  const tokens = whole.kind === 'none' ? splitTokens(part) : [part];
  for (const tok of tokens) {
    const r = whole.kind !== 'none' ? whole : lookup(tok);
    if (r.kind === 'none') {
      if (normalizeToken(tok)) out.unrecognized++;
      continue;
    }
    out.recognized++;
    if (r.kind === 'all') out.all = true;
    else if (r.kind === 'row') out.row = true;
    else r.leaves.forEach(l => out.leaves.add(l));
  }
  return out;
}

/** Result of parsing one clause ("global excluding Greater China"). */
export interface ClauseScope {
  /** null = the clause says nothing usable about territory. */
  leaves: TerritoryLeaf[] | null;
  skipped: boolean;
}

/**
 * One clause: an optional base list, an optional exclusion list.
 *   "global excluding Greater China"  -> ALL minus china, hong_kong_macau, taiwan
 *   "ex-US"                           -> ALL minus us
 *   "Mainland China (excluding HK...)"-> china
 *   "rest of world excluding Asia"    -> ALL minus Asia
 *   "rest of world"                   -> null (what was kept is not stated)
 *   "New Zealand (ROFR)"              -> skipped (a right of first refusal is not a grant)
 */
export function parseTerritoryClause(rawClause: string): ClauseScope {
  const clause = rawClause.trim();
  if (!clause) return { leaves: null, skipped: false };
  if (SKIP_RE.test(clause)) return { leaves: null, skipped: true };

  const m = EXCLUSION_RE.exec(clause);
  if (!m) {
    const r = parseList(clause);
    if (r.all) return { leaves: [...TERRITORY_LEAVES], skipped: false };
    if (r.leaves.size === 0) return { leaves: null, skipped: false };
    return { leaves: TERRITORY_LEAVES.filter(t => r.leaves.has(t)), skipped: false };
  }

  const basePart = clause.slice(0, m.index);
  const exclPart = clause.slice(m.index + m[0].length);
  const excl = parseList(exclPart);
  if (excl.leaves.size === 0) {
    // "global excluding <an indication>" is still a worldwide grant; anything else is unreadable.
    const base = parseList(basePart);
    if (base.all) return { leaves: [...TERRITORY_LEAVES], skipped: false };
    if (base.leaves.size > 0) return { leaves: TERRITORY_LEAVES.filter(t => base.leaves.has(t)), skipped: false };
    return { leaves: null, skipped: false };
  }
  const base = parseList(basePart);
  let baseLeaves: Set<TerritoryLeaf>;
  if (base.all || base.row) baseLeaves = new Set(TERRITORY_LEAVES);
  else if (base.leaves.size > 0) baseLeaves = base.leaves;
  else if (base.unrecognized === 0) baseLeaves = new Set(TERRITORY_LEAVES); // "ex-US", "outside Greater China"
  else return { leaves: null, skipped: false };
  const leaves = TERRITORY_LEAVES.filter(t => baseLeaves.has(t) && !excl.leaves.has(t));
  return { leaves: leaves.length ? leaves : null, skipped: false };
}

/** A label may hold several clauses: "US co-exclusive; ex-US exclusive", "us|canada". */
export function parseTerritoryLabel(raw: string | null | undefined): TerritoryLeaf[] | null {
  if (!raw) return null;
  const cleaned = cleanTerritoryText(raw);
  if (!cleaned) return null;
  const set = new Set<TerritoryLeaf>();
  let any = false;
  for (const clause of cleaned.split(/[;|]/)) {
    const r = parseTerritoryClause(clause);
    if (r.leaves) { any = true; r.leaves.forEach(l => set.add(l)); }
  }
  return any ? TERRITORY_LEAVES.filter(t => set.has(t)) : null;
}

// ── Free-text fallbacks ──────────────────────────────────────────────────

/** Words that end a territory list inside a sentence ("rights in Japan to develop ..."). */
const LIST_STOP_RE = /\b(to|for|which|that|under|by|from|on|at|as|until|upon|while|will|would|has|have|is|are|was|were|where|whereas|subject|pursuant|following|after|before|through|via|its|their|his|her|in exchange)\b/;

/** All tokens must resolve: free text is only trusted when the whole list is a territory list. */
function strictList(raw: string): Set<TerritoryLeaf> | null {
  const cut = raw.split(LIST_STOP_RE)[0];
  const tokens = splitTokens(cut);
  if (tokens.length === 0 || tokens.length > 8) return null;
  const set = new Set<TerritoryLeaf>();
  for (const tok of tokens) {
    const r = lookup(tok);
    if (r.kind === 'leaves') r.leaves.forEach(l => set.add(l));
    else if (r.kind === 'all') TERRITORY_LEAVES.forEach(l => set.add(l));
    else return null;
  }
  return set.size ? set : null;
}

function sentences(raw: string): string[] {
  return raw.split(/[.;:\n]/).map(cleanTerritoryText).filter(Boolean);
}

const RETAINS_OUTSIDE_RE = /\bretains? ([a-z ]* )?(outside|excluding|except) (of )?(the )?([a-z ,]{2,120})/;
const RETAINS_IN_RE = /\bretains? ([a-z ]* )?rights? (in|to|for|within) (the )?([a-z ,]{2,120})/;

/**
 * rights_retained describes what the licensor kept:
 *   "Zenas retains rights outside Greater China"  -> the deal covers Greater China
 *   "Immutep retains all rights in North America, Europe, Japan" -> the deal covers the rest
 */
export function parseRightsRetained(raw: string | null | undefined): TerritoryLeaf[] | null {
  if (!raw) return null;
  for (const s of sentences(raw)) {
    const outside = RETAINS_OUTSIDE_RE.exec(s);
    if (outside) {
      const set = strictList(outside[5]);
      if (set) return TERRITORY_LEAVES.filter(t => set.has(t));
    }
    const inside = RETAINS_IN_RE.exec(s);
    if (inside) {
      const set = strictList(inside[4]);
      if (set) {
        const rest = TERRITORY_LEAVES.filter(t => !set.has(t));
        if (rest.length) return rest;
      }
    }
  }
  return null;
}

const TEXT_GRANT_RE = /\b(rights|license|licence|territory|territories) (outside of|outside|in|for|within|throughout|of) (the )?([a-z ,]{2,120})/;

/** Deal summary text: "exclusive rights in Japan and South Korea", "license outside Greater China". */
export function parseDealText(raw: string | null | undefined): TerritoryLeaf[] | null {
  if (!raw) return null;
  for (const s of sentences(raw)) {
    const m = TEXT_GRANT_RE.exec(s);
    if (!m) continue;
    const set = strictList(m[4]);
    if (!set) continue;
    if (m[2] === 'outside' || m[2] === 'outside of') {
      const rest = TERRITORY_LEAVES.filter(t => !set.has(t));
      if (rest.length) return rest;
      continue;
    }
    return TERRITORY_LEAVES.filter(t => set.has(t));
  }
  return null;
}

export type ScopeSource = 'territories_included' | 'territory' | 'rights_retained' | 'deal_text';

export interface DealTerritoryInput {
  territory: string | null;
  territories_included: string[] | null;
  rights_retained?: string | null;
  asset_description?: string | null;
  raw_text_excerpt?: string | null;
}

export type DealScope =
  | { scope: 'resolved'; leaves: TerritoryLeaf[]; source: ScopeSource }
  | { scope: 'unknown_scope' };

/**
 * Territories one deal grants. territories_included (the itemized list) wins
 * over the coarse territory code; rights_retained and the deal's own text are
 * fallbacks for 'regional' / 'other' / missing; anything else is unknown_scope.
 */
export function dealTerritoryScope(deal: DealTerritoryInput): DealScope {
  const included = new Set<TerritoryLeaf>();
  let includedAny = false;
  for (const label of deal.territories_included ?? []) {
    const r = parseTerritoryLabel(label);
    if (r) { includedAny = true; r.forEach(l => included.add(l)); }
  }
  if (includedAny) return { scope: 'resolved', leaves: TERRITORY_LEAVES.filter(t => included.has(t)), source: 'territories_included' };
  const t = parseTerritoryLabel(deal.territory);
  if (t) return { scope: 'resolved', leaves: t, source: 'territory' };
  const rr = parseRightsRetained(deal.rights_retained);
  if (rr) return { scope: 'resolved', leaves: rr, source: 'rights_retained' };
  const txt = parseDealText(deal.asset_description) ?? parseDealText(deal.raw_text_excerpt);
  if (txt) return { scope: 'resolved', leaves: txt, source: 'deal_text' };
  return { scope: 'unknown_scope' };
}

// ═══════════════════════════════════════════════════════════════════════
// LEDGER DERIVATION
// ═══════════════════════════════════════════════════════════════════════

export const RIGHTS_STATUSES = [
  'licensed_out', 'optioned', 'co_development', 'acquired', 'non_exclusive', 'retained_by_owner', 'unknown',
] as const;
export type RightsStatus = (typeof RIGHTS_STATUSES)[number];

/** Statuses that take a territory off the table for a new partner. */
export const CLOSED_STATUSES: readonly RightsStatus[] = ['licensed_out', 'optioned', 'co_development', 'acquired'];

export type RightsConfidence = 'deal_evidence' | 'no_deal_found' | 'unknown_scope';

/** Pseudo-territory for a deal whose territory cannot be read. */
export const UNKNOWN_SCOPE = 'unknown_scope';

export interface LedgerDeal extends DealTerritoryInput {
  id: string;
  deal_type: string | null;
  exclusivity?: string | null;
  includes_co_development?: boolean | null;
  verification_status: string | null;
  deal_status?: string | null;
  announced_date: string | null;
  licensee_id: string | null;
  licensee_name: string | null;
  source_url?: string | null;
  press_release_url?: string | null;
  /** 'deal_link' | 'deal_ids' | 'company_acquisition' */
  method: string;
}

export interface LedgerRow {
  territory: TerritoryLeaf | typeof UNKNOWN_SCOPE;
  status: RightsStatus;
  holder_company_id: string | null;
  holder_name: string | null;
  deal_id: string;
  deal_type: string | null;
  announced_date: string | null;
  verification_status: string | null;
  source_url: string | null;
  scope_source: ScopeSource | 'acquisition' | null;
  method: string;
}

const INACTIVE = new Set(['terminated', 'expired']);

/** Deal -> rights status. null = the deal type says nothing about rights ('other'). */
export function dealRightsStatus(deal: Pick<LedgerDeal, 'deal_type' | 'exclusivity' | 'includes_co_development'>): RightsStatus | null {
  const type = (deal.deal_type || '').toLowerCase();
  let status: RightsStatus | null;
  switch (type) {
    case 'license': status = 'licensed_out'; break;
    case 'option': status = 'optioned'; break;
    case 'collaboration': status = deal.includes_co_development ? 'co_development' : 'licensed_out'; break;
    case 'co_development':
    case 'co_promotion': status = 'co_development'; break;
    case 'acquisition': return 'acquired';
    default: return null;
  }
  if ((deal.exclusivity || '').toLowerCase() === 'non_exclusive') return 'non_exclusive';
  return status;
}

/** Ordering of candidate holders for one territory; lower sorts first. */
function rank(row: LedgerRow): [number, number, number, number, string] {
  const closed = CLOSED_STATUSES.includes(row.status) ? 0 : row.status === 'non_exclusive' ? 1 : 2;
  const verified = (row.verification_status || '').toLowerCase() === 'verified' ? 0 : 1;
  // A prior regional license survives the owner's acquisition: the licensee keeps the territory.
  const kind = row.status === 'acquired' ? 1 : 0;
  const date = row.announced_date ? -Date.parse(row.announced_date) : Number.POSITIVE_INFINITY;
  return [closed, verified, kind, date, row.deal_id];
}

function compareRank(a: LedgerRow, b: LedgerRow): number {
  const ra = rank(a), rb = rank(b);
  for (let i = 0; i < ra.length; i++) {
    if (ra[i] < rb[i]) return -1;
    if (ra[i] > rb[i]) return 1;
  }
  return 0;
}

/**
 * Ledger rows for one program from its eligible deals (canonical, not
 * synthetic, not rejected / flagged; the caller filters those). Deals where
 * the program's owner is the licensee are skipped (isSelfHeld). One row per
 * territory: closed statuses beat non-exclusive grants; verified deals beat
 * pending ones; a license beats the owner's later acquisition; then the most
 * recent deal wins. Terminated / expired deals give the territory back to the
 * owner ('retained_by_owner') unless another deal holds it.
 */
export function deriveTerritoryLedger(
  deals: LedgerDeal[],
  owner: { company_id: string | null; company_name: string | null } = { company_id: null, company_name: null },
): LedgerRow[] {
  const candidates = new Map<string, LedgerRow[]>();
  const push = (row: LedgerRow) => {
    const list = candidates.get(row.territory) ?? [];
    list.push(row);
    candidates.set(row.territory, list);
  };
  for (const deal of deals) {
    let status = dealRightsStatus(deal);
    if (!status) continue;
    if (isSelfHeld(deal, owner)) continue;
    const inactive = INACTIVE.has((deal.deal_status || '').toLowerCase());
    if (inactive) status = 'retained_by_owner';
    const scope = dealTerritoryScope(deal);
    const isAcq = (deal.deal_type || '').toLowerCase() === 'acquisition';
    let leaves: (TerritoryLeaf | typeof UNKNOWN_SCOPE)[];
    let source: LedgerRow['scope_source'];
    if (scope.scope === 'resolved') { leaves = scope.leaves; source = scope.source; }
    else if (isAcq) { leaves = [...TERRITORY_LEAVES]; source = 'acquisition'; }
    else if (inactive) continue;
    else { leaves = [UNKNOWN_SCOPE]; source = null; }
    for (const territory of leaves) {
      push({
        territory,
        status,
        holder_company_id: status === 'retained_by_owner' ? null : deal.licensee_id,
        holder_name: status === 'retained_by_owner' ? null : deal.licensee_name,
        deal_id: deal.id,
        deal_type: deal.deal_type,
        announced_date: deal.announced_date,
        verification_status: deal.verification_status,
        source_url: deal.source_url || deal.press_release_url || null,
        scope_source: source,
        method: deal.method,
      });
    }
  }
  const out: LedgerRow[] = [];
  for (const territory of [...TERRITORY_LEAVES, UNKNOWN_SCOPE]) {
    const list = candidates.get(territory);
    if (!list) continue;
    out.push([...list].sort(compareRank)[0]);
  }
  return out;
}

export interface ProgramRightsSummary {
  open_territories: TerritoryLeaf[];
  blocked_territories: TerritoryLeaf[];
  held_territories: Partial<Record<TerritoryLeaf, { status: RightsStatus; holder_name: string | null }>>;
  rights_confidence: RightsConfidence;
}

/**
 * open = not held by a licensee / optionee / co-developer / acquirer. A deal
 * whose territory cannot be read blocks every territory (we cannot say which
 * one it took), and the confidence says so.
 */
export function summarizeLedger(rows: LedgerRow[]): ProgramRightsSummary {
  if (rows.length === 0) {
    return { open_territories: [...TERRITORY_LEAVES], blocked_territories: [], held_territories: {}, rights_confidence: 'no_deal_found' };
  }
  const held: ProgramRightsSummary['held_territories'] = {};
  let unknown = false;
  for (const r of rows) {
    if (!CLOSED_STATUSES.includes(r.status)) continue;
    if (r.territory === UNKNOWN_SCOPE) { unknown = true; continue; }
    held[r.territory] = { status: r.status, holder_name: r.holder_name };
  }
  const blocked = unknown ? [...TERRITORY_LEAVES] : TERRITORY_LEAVES.filter(t => held[t]);
  return {
    open_territories: TERRITORY_LEAVES.filter(t => !blocked.includes(t)),
    blocked_territories: blocked,
    held_territories: held,
    rights_confidence: unknown ? 'unknown_scope' : 'deal_evidence',
  };
}

// ═══════════════════════════════════════════════════════════════════════
// COMPANY ACQUISITIONS AND MANDATES
// ═══════════════════════════════════════════════════════════════════════

/** First word of a company name, lowercase alphanumeric ("Rhythm Pharmaceuticals Inc." -> "rhythm"). */
export function companyFirstWord(s: string | null | undefined): string {
  return (s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim().split(/\s+/)[0] ?? '';
}

/**
 * The program's own company is the licensee: an in-license (or a deal inside one
 * company family). The owner holding its own program says nothing about who
 * else holds a territory, so such deals are left out of the ledger.
 */
export function isSelfHeld(
  deal: { licensee_id: string | null; licensee_name: string | null },
  owner: { company_id: string | null; company_name: string | null },
): boolean {
  if (deal.licensee_id && owner.company_id && deal.licensee_id === owner.company_id) return true;
  const a = companyFirstWord(deal.licensee_name);
  return a.length >= 4 && a === companyFirstWord(owner.company_name);
}

/**
 * An acquisition row whose asset is the licensor itself ("Rhythm
 * Pharmaceuticals" acquired by AstraZeneca) transfers every program of that
 * company. Reverse mergers and SPAC combinations do not: the programs stay
 * with the combined company. The company row behind licensor_id must still be
 * the target: once the target is folded into the acquirer's family
 * (licensor_id = the acquirer, e.g. Celgene -> Bristol-Myers Squibb) its
 * programs are the acquirer's own and nothing transfers.
 */
export function isCompanyAcquisition(
  deal: { deal_type: string | null; asset_name: string | null; licensor_name: string | null; licensee_name: string | null; licensor_id?: string | null; licensee_id?: string | null },
  licensorCompanyName?: string | null,
): boolean {
  if ((deal.deal_type || '').toLowerCase() !== 'acquisition') return false;
  if (!deal.asset_name || !deal.licensor_name) return false;
  if (deal.licensor_id && deal.licensee_id && deal.licensor_id === deal.licensee_id) return false;
  if (/reverse merger|\bspac\b/i.test(deal.asset_name) || /acquisition corp/i.test(deal.licensee_name || '')) return false;
  const a = companyFirstWord(deal.asset_name);
  if (a.length < 4 || a !== companyFirstWord(deal.licensor_name)) return false;
  return licensorCompanyName === undefined || companyFirstWord(licensorCompanyName) === a;
}

/** Legacy mandate rights atoms (migration 154) that name a territory. */
const LEGACY_RIGHTS_TO_LEAVES: Record<string, TerritoryLeaf[]> = {
  us: ['us'],
  eu: ['eu'],
  japan: ['japan'],
  china: ['china'],
};

/** Territories a mandate needs open: rights_open_in plus the legacy rights atoms that name one. */
export function mandateTerritories(m: { rights_open_in?: string[] | null; rights_available?: string[] | null }): TerritoryLeaf[] {
  const set = new Set<TerritoryLeaf>();
  for (const v of m.rights_open_in ?? []) if (isTerritoryLeaf(v)) set.add(v);
  for (const v of m.rights_available ?? []) for (const l of LEGACY_RIGHTS_TO_LEAVES[v] ?? []) set.add(l);
  return TERRITORY_LEAVES.filter(t => set.has(t));
}

/**
 * Which of the wanted territories are open for a program. A program with no
 * ledger evidence (blocked === null) is open everywhere as far as we know;
 * the caller labels it "no deal found", never "confirmed available".
 */
export function openWanted(wanted: readonly TerritoryLeaf[], blocked: readonly string[] | null | undefined): TerritoryLeaf[] {
  if (!blocked || blocked.length === 0) return [...wanted];
  return wanted.filter(t => !blocked.includes(t));
}
