/**
 * Buy-side territory vocabulary (migration 220).
 *
 * Buyers ask for rights by market ("Japan", "Korea", "GCC", "Iberia"), while deals
 * store free text ("Greater China and certain Asian markets", "ex-US") and arrays of
 * country names. This module maps both onto one short list of codes so a shortlist,
 * a verification and the rights table all speak the same language.
 *
 * Pure: no I/O. Used by the shortlist builder, readiness factors, verification and
 * the buyer-facing exports.
 */

export interface TerritoryDef {
  code: string;
  label: string;
  /** Lower-case names that mean this territory in deal text or arrays. */
  aliases: string[];
  /** clinical_assets.rights_available bucket this territory falls in. */
  rightsBucket: 'us' | 'eu' | 'japan' | 'china' | 'row';
  /** clinical_assets.originator_region values that count as "in region". */
  regions: string[];
}

export const BUYSIDE_TERRITORIES: readonly TerritoryDef[] = [
  { code: 'JP', label: 'Japan', aliases: ['japan', 'jp'], rightsBucket: 'japan', regions: ['japan'] },
  { code: 'KR', label: 'South Korea', aliases: ['south korea', 'korea', 'republic of korea', 'kr'], rightsBucket: 'row', regions: ['south_korea'] },
  { code: 'CN', label: 'Greater China', aliases: ['greater china', 'china', 'mainland china', 'prc', 'hong kong', 'macau', 'macao', 'taiwan'], rightsBucket: 'china', regions: ['china'] },
  { code: 'SEA', label: 'Southeast Asia', aliases: ['southeast asia', 'asean', 'singapore', 'malaysia', 'thailand', 'vietnam', 'philippines', 'indonesia'], rightsBucket: 'row', regions: ['asia_pacific'] },
  { code: 'TH', label: 'Thailand', aliases: ['thailand'], rightsBucket: 'row', regions: ['asia_pacific'] },
  { code: 'IN', label: 'India', aliases: ['india', 'indian subcontinent'], rightsBucket: 'row', regions: ['asia_pacific'] },
  { code: 'ANZ', label: 'Australia and New Zealand', aliases: ['australia', 'new zealand', 'anz', 'australasia'], rightsBucket: 'row', regions: ['asia_pacific'] },
  { code: 'MENA', label: 'Middle East and North Africa', aliases: ['middle east', 'mena', 'gcc', 'gulf', 'saudi arabia', 'united arab emirates', 'uae', 'kuwait', 'qatar', 'bahrain', 'oman', 'jordan', 'egypt', 'north africa', 'turkey'], rightsBucket: 'row', regions: ['middle_east', 'africa'] },
  { code: 'LATAM', label: 'Latin America', aliases: ['latin america', 'latam', 'brazil', 'mexico', 'argentina', 'colombia', 'chile', 'peru'], rightsBucket: 'row', regions: ['latin_america'] },
  { code: 'IBERIA', label: 'Spain and Portugal', aliases: ['iberia', 'spain', 'portugal'], rightsBucket: 'eu', regions: ['europe'] },
  { code: 'EU', label: 'Europe', aliases: ['europe', 'european union', 'eu', 'eea', 'united kingdom', 'uk', 'switzerland'], rightsBucket: 'eu', regions: ['europe'] },
  { code: 'US', label: 'United States', aliases: ['united states', 'us', 'usa', 'u.s.'], rightsBucket: 'us', regions: ['north_america'] },
  { code: 'CA', label: 'Canada', aliases: ['canada'], rightsBucket: 'row', regions: ['north_america'] },
] as const;

const BY_CODE = new Map(BUYSIDE_TERRITORIES.map(t => [t.code, t]));

export function territoryDef(code: string | null | undefined): TerritoryDef | null {
  if (!code) return null;
  return BY_CODE.get(code.toUpperCase()) ?? null;
}

export function territoryName(code: string): string {
  return territoryDef(code)?.label ?? code;
}

export function isTerritoryCode(code: unknown): code is string {
  return typeof code === 'string' && BY_CODE.has(code.toUpperCase());
}

const GLOBAL_WORDS = ['global', 'worldwide', 'world-wide', 'all territories', 'rest of world'];

function aliasHit(text: string, alias: string): boolean {
  // Whole-word match so 'us' does not hit 'russia' and 'eu' does not hit 'neuro'.
  const re = new RegExp(`(^|[^a-z])${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`, 'i');
  return re.test(text);
}

export interface DealTerritoryInput {
  territory: string | null;
  territories_included?: string[] | null;
}

/**
 * Does a deal's grant reach this territory?
 *   'yes'     named (alias in text or array), or global/worldwide without an exclusion naming it
 *   'no'      the deal is regional and does not name it, or excludes it ("ex-China", "excluding Korea")
 *   'unknown' no territory recorded
 */
export function dealCoversTerritory(deal: DealTerritoryInput, code: string): 'yes' | 'no' | 'unknown' {
  const def = territoryDef(code);
  if (!def) return 'unknown';
  const text = (deal.territory ?? '').toLowerCase().replace(/_/g, ' ');
  const arr = (deal.territories_included ?? []).map(s => s.toLowerCase());
  // "other" / "regional" alone says the grant is limited, not where: never read it as a no.
  if (['', 'other', 'regional', 'unknown', 'undisclosed'].includes(text.trim()) && arr.length === 0) return 'unknown';

  const named = def.aliases.some(a => aliasHit(text, a)) || arr.some(x => def.aliases.some(a => aliasHit(x, a)));
  // "ex-China", "ex china", "excluding Greater China", "outside Japan"
  const exclusion = /\b(ex|excluding|except|outside|other than)\b[\s-]*([a-z ,]+)/i.exec(text);
  const excludedHere = !!exclusion && def.aliases.some(a => aliasHit(exclusion[2], a));
  if (excludedHere) return 'no';
  if (named) return 'yes';
  const isGlobal = GLOBAL_WORDS.some(w => text.includes(w)) || arr.some(x => GLOBAL_WORDS.includes(x)) || /^ex[\s-]/.test(text.trim());
  if (isGlobal) return 'yes';
  return 'no';
}

/** A deal limited to some markets (not global): evidence the licensor splits rights by region. */
export function isRegionalDeal(deal: DealTerritoryInput): boolean {
  const text = (deal.territory ?? '').toLowerCase().replace(/_/g, ' ').trim();
  const arr = (deal.territories_included ?? []).map(s => s.toLowerCase());
  if (!text && arr.length === 0) return false;
  if (GLOBAL_WORDS.some(w => text === w || (text.startsWith(`${w} `) && !/exclud|except|ex[\s-]/.test(text)))) return false;
  if (arr.length > 0 && arr.every(x => GLOBAL_WORDS.includes(x))) return false;
  return true;
}
