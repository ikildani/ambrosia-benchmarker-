/**
 * Deal-term benchmark: the raw deal record (as snapshotted from `deals_verified`) and the normalized features the
 * deal-term model, the benchmark harness and the calculator all share.
 *
 * Pure and deterministic. No DB access.
 */

/** One deal as written to data/backtest/valuation-benchmark-fixture.json by scripts/valuation-benchmark-snapshot.ts. */
export interface ValuationDeal {
  id: string;
  licensor_name: string | null;
  licensee_name: string | null;
  asset_name: string | null;
  target: string | null;
  modality: string | null;
  therapeutic_area: string | null;
  indication_category: string | null;
  indication_specific: string | null;
  phase_at_signing: string | null;
  deal_type: string | null;
  deal_subtype: string | null;
  territory: string | null;
  territories_included: string[] | null;
  /** USD, null when undisclosed. */
  upfront_usd: number | null;
  /** USD ("biobucks": upfront + all milestones), null when undisclosed. */
  total_deal_value_usd: number | null;
  milestones_total_usd: number | null;
  announced_date: string;
  licensor_country: string | null;
  licensor_region: string | null;
  licensee_country: string | null;
  licensee_region: string | null;
  indications_licensed: number | null;
  dedupe_group_id: string | null;
}

export interface ValuationFixture {
  version: number;
  snapshotAt: string;
  source: string;
  deals: ValuationDeal[];
  /** Active benchmark_calibrations rows at snapshot time (the overlay the shipped calculator reads). */
  calibrations: Array<Record<string, unknown>>;
}

export type Stage = 'discovery' | 'preclinical' | 'phase1' | 'phase2' | 'phase3' | 'approved';
export const STAGES: Stage[] = ['discovery', 'preclinical', 'phase1', 'phase2', 'phase3', 'approved'];

/** Deal structure as the model sees it. Acquisitions split into single-asset purchases and company buyouts. */
export type DealTypeKey = 'license' | 'collaboration' | 'option' | 'codevelopment' | 'acquisition_asset' | 'acquisition_company';

export type ModalityKey =
  | 'smallMolecule' | 'antibody' | 'bispecific' | 'adc' | 'cellTherapy' | 'geneTherapy' | 'oligonucleotide'
  | 'peptide' | 'mrna' | 'vaccine' | 'radiopharm' | 'other';

/** Territory granted, bucketed. */
export type TerritoryKey = 'global' | 'china' | 'japan' | 'asia_other' | 'us' | 'ex_us' | 'europe' | 'regional_other' | 'unspecified';

export type LicenseeTier = 'top20' | 'other';

export interface DealFeatures {
  stage: Stage;
  /** Calculator therapeutic-area key, or 'other'. */
  ta: string;
  modality: ModalityKey;
  dealType: DealTypeKey;
  territory: TerritoryKey;
  licenseeTier: LicenseeTier;
  /** Licensor based in Greater China (China out-licensing). */
  chinaLicensor: boolean;
  /** Platform / multi-program deal (several assets or targets in one agreement). */
  multiAsset: boolean;
  /** Fractional year of announcement, e.g. 2024.5. */
  year: number;
}

const STAGE_MAP: Record<string, Stage> = {
  discovery: 'discovery', preclinical: 'preclinical',
  phase_1: 'phase1', phase1: 'phase1', phase_1_2: 'phase1', phase1_2: 'phase1',
  phase_2: 'phase2', phase2: 'phase2', phase_2_3: 'phase2', phase2_3: 'phase2',
  phase_3: 'phase3', phase3: 'phase3', nda_filed: 'phase3', bla_filed: 'phase3',
  approved: 'approved', marketed: 'approved',
};

export const CALCULATOR_TAS = [
  'oncology', 'neurology', 'immunology', 'metabolic', 'cardiovascular', 'infectiousDisease', 'ophthalmology',
  'womensHealth', 'rareDisease', 'hematology', 'dermatology', 'gastroenterology',
] as const;

const MODALITY_MAP: Record<string, ModalityKey> = {
  small_molecule: 'smallMolecule', smallMolecule: 'smallMolecule', allosteric_inhibitor: 'smallMolecule',
  s1pModulator: 'smallMolecule', jakInhibitor: 'smallMolecule', btki: 'smallMolecule', protac: 'smallMolecule', molecularGlue: 'smallMolecule',
  antibody: 'antibody', mab: 'antibody', tl1aInhibitor: 'antibody', antiTl1a: 'antibody', fcrnAntagonist: 'antibody',
  bispecific: 'bispecific', tCellEngager: 'bispecific', trispecificAntibody: 'bispecific', bispecificHeme: 'bispecific',
  adc: 'adc', adc_her2: 'adc',
  cell_therapy: 'cellTherapy', cellTherapy: 'cellTherapy', car_t: 'cellTherapy', carT_heme: 'cellTherapy', carT_solid: 'cellTherapy',
  carT_autoimmune: 'cellTherapy', inVivoCarT: 'cellTherapy', carTreg: 'cellTherapy', stemCell: 'cellTherapy',
  gene_therapy: 'geneTherapy', geneTherapy: 'geneTherapy', geneTherapyRare: 'geneTherapy', geneTherapyOcular: 'geneTherapy', geneEditing: 'geneTherapy',
  oligonucleotide: 'oligonucleotide', rnai: 'oligonucleotide', aso: 'oligonucleotide', rnaCardio: 'oligonucleotide',
  peptide: 'peptide', oralPeptide: 'peptide', glp1Agonist: 'peptide', dualIncretin: 'peptide', tripleIncretin: 'peptide', amylinAnalog: 'peptide',
  mrna: 'mrna',
  vaccine: 'vaccine', therapeuticVaccine: 'vaccine', vaccinePreventive: 'vaccine',
  radiopharm: 'radiopharm', radiopharmaceutical: 'radiopharm',
};

/**
 * Top-20 biopharma groups by 2024 prescription-drug revenue (with their main subsidiaries). Matched on the licensee
 * name, case-insensitive, at a word boundary.
 */
const TOP20_PATTERNS: RegExp[] = [
  /\bpfizer\b/, /\bjohnson\s*&\s*johnson\b|\bj&j\b|\bjanssen\b/, /\broche\b|\bgenentech\b|\bchugai\b/,
  /\bmerck\s*&\s*co\b|\bmsd\b|^merck( sharp)?\b(?!.*kgaa)/, /\babbvie\b|\ballergan\b/, /\bastrazeneca\b|\balexion\b/,
  /\bnovartis\b|\bsandoz\b/, /\bbristol[- ]myers|\bbms\b|\bcelgene\b/, /\bsanofi\b|\bgenzyme\b/, /\beli lilly\b|^lilly\b|\blilly and\b/,
  /\bnovo nordisk\b/, /\bgsk\b|\bglaxosmithkline\b|\bviiv\b/, /\bamgen\b/, /\btakeda\b/, /\bgilead\b|\bkite pharma\b/,
  /\bboehringer\b/, /\bbayer\b/, /\bregeneron\b/, /\bvertex\b/, /\bmerck kgaa\b|\bemd serono\b/,
];

export function licenseeTier(name: string | null): LicenseeTier {
  const n = (name ?? '').toLowerCase().trim();
  return n && TOP20_PATTERNS.some((re) => re.test(n)) ? 'top20' : 'other';
}

const CHINA_RE = /^(china|mainland china|prc|people's republic of china|hong kong|cn|hk|taiwan|tw)$/i;

/**
 * Greater China biopharma licensors recognized by name (dtm-1.2). Two thirds of deal rows carry no licensor country,
 * so the country fields alone found 139 of the China-originated deals in the 2026-11-30 snapshot. Two kinds of
 * pattern, both written from domain knowledge rather than from the deals' prices:
 *  - a Chinese city or province at the start of the legal name ("Jiangsu Hengrui", "Shanghai Henlius", "Suzhou ...");
 *  - established Chinese out-licensors listed by name (the companies behind most China out-licensing deals since 2017).
 */
const CHINA_PLACE_PREFIX = /^(beijing|shanghai|tianjin|chongqing|jiangsu|zhejiang|guangdong|guangzhou|shenzhen|suzhou|hangzhou|nanjing|wuhan|chengdu|sichuan|hubei|hunan|shandong|fujian|xiamen|hainan|anhui|hefei|jilin|changchun|harbin|shenyang|liaoning|qingdao|yantai|taizhou|shijiazhuang|hebei|henan|zhengzhou|jiangxi|yunnan|guangxi|shaanxi|xi'?an|zhuhai|wuxi|changzhou|ningbo|dongguan|hong kong|taipei|taiwan)\b/i;
const CHINA_COMPANIES = /\b(hengrui|hansoh|kelun|akeso|innovent|hutchmed|hutchison medi?pharma|zai lab|beigene|junshi|henlius|cspc|sino biopharm|chia tai tianqing|simcere|dualitybio|duality biologics|systimmune|biokin|mabwell|keymed|innocare|harbour biomed|lanova|biotheus|leads biolabs|sciwind|evopoint|haisco|qilu|fosun pharma|luye|ascletis|everest medicines|allist|hrain|remegen|kintor|alphamab|genor|transthera|minghui|jacobio|abbisko|d3 bio|genfleet|avistone|laekna|ribo life|argo biopharm|adlai nortye|brii bio|antengene|i-mab|cstone|grand pharma|hasten|wuxi biologics|wuxi apptec|lepu|kangfang|hualan|zelgen|hisun|jemincare|baili|sichuan biokin|shanghai pharma|china resources|cttq|bioray|boan biotech|luzhu|ankebio|gan & lee|gan and lee|cansino|walvax|zhifei|livzon|kexing|tasly|yiling|biocytogen|chime biologics|medilink|gensci|genscience|tuojie|xuanzhu|ascentage|vigonvita|insilico medicine|xtalpi|china medical system|bio-thera|juventas cell)\b/i;

/**
 * Licensor based in Greater China: the deal's licensor country or region, else its name. (The `companies`
 * headquarters field was tried as a third source and dropped: of the 7 licensors only it would add, 4 were wrong,
 * e.g. Selecta Biosciences and Kyorin stored as Chinese.)
 */
export function isChinaLicensor(d: Pick<ValuationDeal, 'licensor_region' | 'licensor_country' | 'licensor_name'>): boolean {
  if (d.licensor_region === 'china' || CHINA_RE.test(String(d.licensor_country ?? '').trim())) return true;
  const name = String(d.licensor_name ?? '').trim();
  return CHINA_PLACE_PREFIX.test(name) || CHINA_COMPANIES.test(name);
}

/** The dtm-1.1 rule (deal-level country or region only), kept to report the China segment on both definitions. */
export function isChinaLicensorLegacy(d: Pick<ValuationDeal, 'licensor_region' | 'licensor_country'>): boolean {
  return d.licensor_region === 'china' || /^(china|mainland china|prc|people's republic of china|hong kong|cn|hk|taiwan)$/i.test(String(d.licensor_country ?? '').trim());
}

const MULTI_ASSET_RE = /\b(platforms?|programs|multiple|multi-?target|multi-?program|up to \d+|several|portfolio|targets|pipeline|follow-on)\b|\s\+\s|\band\b/i;

const norm = (s: string) => s.toLowerCase().replace(/[_]+/g, ' ').replace(/[-]+/g, ' ').replace(/\s+/g, ' ').trim();

const CHINA_T = /^(mainland china|china mainland|china|greater china|prc|hong kong|hong kong sar|macau|macao|taiwan|china \(mainland china, hong kong, macau\))$/;
const JAPAN_T = /^japan$/;
const ASIA_T = /^(south korea|korea|republic of korea|asia pacific|asia|southeast asia|singapore|india|australia|new zealand|australia and new zealand|vietnam|thailand|malaysia|indonesia|philippines)$/;
const US_T = /^(the )?(us|u\.s\.|usa|united states( of america)?|us only|north america|canada|mexico|us\|canada)$/;
const EU_T = /^(europe|european union|eu|eea|uk|united kingdom|germany|france|italy|spain|switzerland|nordics|ireland|netherlands|belgium|austria|portugal|poland)$/;

/** Bucket a deal's territory text (plus its included-country list). Carve-outs ("global ex-China") count as global. */
export function territoryKey(territory: string | null, included: string[] | null): TerritoryKey {
  const t = norm(String(territory ?? ''));
  if (/^(global|worldwide)\b/.test(t) || /^(ex china|ex greater china|global ex|worldwide ex)/.test(t) || /excluding/.test(t) && /global|worldwide|rest of world/.test(t)) return 'global';
  if (t === 'ex us' || t.startsWith('ex us')) return 'ex_us';
  if (CHINA_T.test(t) || t === 'greater china' || /^china\b/.test(t)) return 'china';
  if (JAPAN_T.test(t) || /^japan\b/.test(t)) return 'japan';
  if (ASIA_T.test(t)) return 'asia_other';
  if (t === 'us' || US_T.test(t)) return 'us';
  if (EU_T.test(t) || /^europe\b/.test(t)) return 'europe';
  if (t === 'us eu' || /^us and (certain )?europe/.test(t)) return 'regional_other';
  const list = (included ?? []).map(norm).filter(Boolean);
  if (t === '' || t === 'null' || t === 'regional' || t === 'other') {
    if (list.length === 0) return 'unspecified';
    if (list.length === 1 && /^(global|worldwide)$/.test(list[0])) return 'global';
    if (list.every((x) => CHINA_T.test(x))) return 'china';
    if (list.every((x) => JAPAN_T.test(x))) return 'japan';
    if (list.every((x) => ASIA_T.test(x) || CHINA_T.test(x) || JAPAN_T.test(x))) return 'asia_other';
    if (list.every((x) => US_T.test(x))) return 'us';
    if (list.every((x) => EU_T.test(x))) return 'europe';
    return 'regional_other';
  }
  return 'regional_other';
}

export function dealTypeKey(dealType: string | null, subtype: string | null): DealTypeKey | null {
  switch (dealType) {
    case 'license': case 'licensing': return 'license';
    case 'collaboration': return 'collaboration';
    case 'option': return 'option';
    case 'co_development': return 'codevelopment';
    case 'acquisition': return subtype === 'asset_purchase' ? 'acquisition_asset' : 'acquisition_company';
    default: return null;
  }
}

export function stageKey(phase: string | null): Stage | null {
  return STAGE_MAP[String(phase ?? '')] ?? null;
}

export function modalityKey(m: string | null): ModalityKey {
  return MODALITY_MAP[String(m ?? '')] ?? 'other';
}

export function taKey(ta: string | null): string {
  return (CALCULATOR_TAS as readonly string[]).includes(String(ta)) ? String(ta) : 'other';
}

/**
 * Calculator area for a deal whose `therapeutic_area` is missing or 'other', read from its indication fields
 * (dtm-1.2). About 190 primary-sourced rows carry no area; a few dozen of them name an indication that plainly
 * belongs to one of the calculator's areas (menopause, contraception, constipation, fungal infections, ...).
 * Deliberately narrow: only unambiguous terms, and never veterinary products, devices or diagnostics. Pain, renal and
 * urology indications stay 'other' (the calculator has no such area).
 */
const NON_DRUG_RE = /\b(veterinar|canine|feline|equine|dogs?|cats?|pets?|diagnostic|test kits?|screening test|device|surgery|surgical robot|nutraceutical|consumer)/i;
const INDICATION_TA: Array<[RegExp, string]> = [
  [/^oncology$/i, 'oncology'],
  [/^(immune and inflammatory diseases|immunology and inflammation|immune_and_inflammatory_diseases|immunology_and_inflammation)$/i, 'immunology'],
  [/\b(fungal infections?|bacterial infections?|viral infections?)\b/i, 'infectiousDisease'],
  [/\b(menopaus\w*|contracepti\w*|endometriosis|uterine fibroids?|vulvar|vaginal atrophy|preterm (labor|birth)|hypoactive sexual desire|hsdd|oestrogen deficiency|estrogen deficiency|women'?s health)\b/i, 'womensHealth'],
  [/\b(gastrointestinal|gastro-intestinal|constipation|ibs-c|irritable bowel|esophagitis|diarrh\w*)\b/i, 'gastroenterology'],
];

export function taFromIndication(category: string | null, specific: string | null): string {
  const text = [category, specific].filter((s) => s && s !== 'other').join(' | ');
  if (!text || NON_DRUG_RE.test(text)) return 'other';
  for (const [re, ta] of INDICATION_TA) if (re.test(category ?? '') || re.test(specific ?? '')) return ta;
  return 'other';
}

/** Calculator area of a deal record: its therapeutic area, else (when that is missing or 'other') its indication. */
export function dealTaKey(d: Pick<ValuationDeal, 'therapeutic_area' | 'indication_category' | 'indication_specific'>): string {
  const ta = taKey(d.therapeutic_area);
  return ta !== 'other' ? ta : taFromIndication(d.indication_category, d.indication_specific);
}

function fractionalYear(date: string): number {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  const y = d.getUTCFullYear();
  const start = Date.UTC(y, 0, 1);
  return y + (d.getTime() - start) / (Date.UTC(y + 1, 0, 1) - start);
}

/** Features for one deal, or null when its stage or deal type cannot be placed. */
export function dealFeatures(d: ValuationDeal): DealFeatures | null {
  const stage = stageKey(d.phase_at_signing);
  const dealType = dealTypeKey(d.deal_type, d.deal_subtype);
  if (!stage || !dealType) return null;
  const chinaLicensor = isChinaLicensor(d);
  const multiAsset = d.deal_subtype === 'discovery_platform' || MULTI_ASSET_RE.test(String(d.asset_name ?? ''));
  return {
    stage,
    ta: dealTaKey(d),
    modality: modalityKey(d.modality),
    dealType,
    territory: territoryKey(d.territory, d.territories_included),
    licenseeTier: licenseeTier(d.licensee_name),
    chinaLicensor,
    multiAsset,
    year: fractionalYear(d.announced_date),
  };
}

// ---------------------------------------------------------------------------
// Grouping: deals about the same asset (or the same counterparties in the same year) share a group, so grouped
// cross-validation never trains on one row of an asset and tests on another.
// ---------------------------------------------------------------------------

const SUFFIX = /\b(inc|corp|corporation|ltd|limited|plc|llc|lp|co|company|pharmaceuticals?|pharma|therapeutics?|biosciences?|biotech|biotechnology|sciences?|ag|sa|nv|ab|kk|gmbh|holdings?|group|medicines?|bio|biopharma)\b/g;
export function nameStem(name: string | null): string {
  const cleaned = (name ?? '').toLowerCase().replace(/[.,()&/'"]/g, ' ').replace(SUFFIX, ' ');
  const token = cleaned.split(/\s+/).map((t) => t.replace(/[^a-z0-9]/g, '')).find((t) => t.length >= 3);
  return token || cleaned.replace(/[^a-z0-9]/g, '') || '?';
}

function assetStem(name: string | null): string | null {
  const a = (name ?? '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
  if (!a || a.length < 3 || /^(undisclosed|unnamed|unknown|platform|multiple|n a|na|none)\b/.test(a)) return null;
  return a.split(' ').slice(0, 2).join(' ');
}

/**
 * Group id per deal (index-aligned with `deals`). Union-find over three keys: the dedupe group, licensor + asset,
 * and licensor + licensee + year.
 */
export function groupIds(deals: ValuationDeal[]): string[] {
  const parent = deals.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a: number, b: number) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb); };
  const seen = new Map<string, number>();
  deals.forEach((d, i) => {
    const keys: string[] = [];
    if (d.dedupe_group_id) keys.push(`g:${d.dedupe_group_id}`);
    const a = assetStem(d.asset_name);
    if (a) keys.push(`a:${nameStem(d.licensor_name)}|${a}`);
    keys.push(`p:${nameStem(d.licensor_name)}|${nameStem(d.licensee_name)}|${d.announced_date.slice(0, 4)}`);
    for (const k of keys) {
      const j = seen.get(k);
      if (j === undefined) seen.set(k, i); else union(i, j);
    }
  });
  return deals.map((_, i) => deals[find(i)].id);
}
