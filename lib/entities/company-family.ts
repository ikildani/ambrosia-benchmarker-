/**
 * Corporate families — pure rules (migration 193).
 *
 * One owner sits behind many company rows: its Chinese legal name (齐鲁制药有限公司 next to
 * "Qilu Pharmaceutical"), trial and operating subsidiaries (Genentech under Roche, 上海津曼特
 * under CSPC) and acquired companies (Shire under Takeda). Each row keeps its identity; accepted
 * company_relations join rows into a family (companies.family_id) that programs, ownership,
 * availability and the deal ledger read.
 *
 * Rules, strongest first. Each produces a proposal with the evidence it rests on:
 *
 *   name_parent        the row's own name declares a parent ("Kymab Ltd, A Sanofi Company",
 *                      "Juno Therapeutics, a subsidiary of Celgene", "Baxalta now part of Shire");
 *                      the parent is resolved through lib/entities/resolve.ts.
 *   acquisition_codes  an acquisition deal between two holders of the same development codes,
 *                      when they share two or more codes or the deal names the acquired company
 *                      (a single shared code is usually an asset purchase: Pfizer → Biogen PF-05251749).
 *   email_domain       Chinese-name rows reached from one corporate e-mail domain that carry the
 *                      same brand (四川科伦药业 / 广西科伦制药 / 湖南科伦制药 on kelun.com). A domain
 *                      alone is not enough: it also reaches CROs and the foreign licensors whose
 *                      China trials a licensee runs.
 *   brand_parent       (207) the row's name starts with a house brand that only one listed group
 *                      uses ("Janssen Vaccines & Prevention B.V." -> Johnson & Johnson, "GlaxoSmithKline
 *                      Biologicals" -> GSK, 远大医药（中国） -> Grand Pharma); BRAND_PARENTS is a curated
 *                      table, each parent pinned by its exchange listing, never a fuzzy name.
 *   model              domain clusters and code-sharing pairs the rules cannot settle (Simcere =
 *                      先声, Roche + Chugai), adjudicated with the evidence in the prompt and accepted
 *                      at confidence ≥ MODEL_MIN_CONFIDENCE.
 */

import { createHash } from 'crypto';
import { z } from 'zod';

export type FamilyRelation = 'same_entity' | 'subsidiary';
export type FamilySource = 'name_parent' | 'brand_parent' | 'email_domain' | 'acquisition_codes' | 'model';

export interface FamilyCompany {
  id: string;
  name: string;
  hq_country?: string | null;
  owner_type?: string | null;
  company_type?: string | null;
  website_url?: string | null;
  merged_into?: string | null;
}

export interface RelationProposal {
  company_id: string;
  parent_id: string;
  relation: FamilyRelation;
  source: FamilySource;
  decided_by: 'rule' | 'model';
  confidence: number;
  evidence: Record<string, unknown>;
}

export const MODEL_MIN_CONFIDENCE = 0.85;

// ─── name_parent ────────────────────────────────────────────────────────────

const PARENT_PATTERNS: readonly RegExp[] = [
  // "…, a wholly owned subsidiary of Eli Lilly and Company", "(a subsidiary of X)"
  /(?:^|[\s,(])(?:an?\s+)?(?:(?:wholly|majority|fully)[- ]owned\s+|indirect\s+|direct\s+)?subsidiary\s+of\s+(?:the\s+)?(.+?)\s*(?:[([]|$)/i,
  // "…, A Sanofi Company", "(a Johnson & Johnson company)", "…, an Ipsen Company"
  /[,(]\s*an?\s+(.+?)\s+(?:group\s+)?company\)?\s*$/i,
  // "…, a member of the Novartis group of companies"
  /member\s+of\s+the\s+(.+?)\s+group\b/i,
  // "Baxalta now part of Shire", "…, a division of SGS Belgium NV", "acquired by X"
  /(?:now\s+(?:a\s+)?part\s+of|division\s+of|acquired\s+by)\s+(?:the\s+)?(.+?)\s*(?:[([,]|$)/i,
];

/** The parent a company name declares, or null. "Kymab Ltd, A Sanofi Company" → "Sanofi". */
export function parentPhrase(name: string | null | undefined): string | null {
  const s = (name ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  for (const re of PARENT_PATTERNS) {
    const m = re.exec(s);
    if (!m) continue;
    const parent = m[1]
      .replace(/\[[^\]]*\]?/g, ' ')
      .replace(/[)\].;:]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    // "a Delaware company", "a limited liability company": a legal form, not a parent.
    if (parent.length < 3 || /^(delaware|limited liability|private|public|joint stock|holding|pharmaceutical|biotech(nology)?|clinical[- ]stage)$/i.test(parent)) {
      continue;
    }
    return parent;
  }
  return null;
}

// ─── brand_parent ───────────────────────────────────────────────────────────

export interface BrandParent {
  /** Human label, carried into evidence. */
  brand: string;
  /** Matched at the start of the name (after an optional "The " or a Chinese place prefix). */
  pattern: RegExp;
  /** The parent's listing in company_listings (status listed); its company row is the parent. */
  exchange: string;
  ticker: string;
}

/**
 * House brands used by exactly one listed group. Only brands that no unrelated company shares are
 * here: "Merck" alone (Merck & Co vs Merck KGaA), "Endo", "Kite", "Fosun" (stakes, not control),
 * private groups (Boehringer, Servier, Menarini) and parents without a listing row are left out.
 */
export const BRAND_PARENTS: readonly BrandParent[] = [
  { brand: 'Janssen', pattern: /^janssen\b/i, exchange: 'NYSE', ticker: 'JNJ' },
  { brand: 'Johnson & Johnson', pattern: /^johnson\s*(&|and)\s*johnson\b/i, exchange: 'NYSE', ticker: 'JNJ' },
  { brand: 'Tibotec', pattern: /^tibotec\b/i, exchange: 'NYSE', ticker: 'JNJ' },
  { brand: 'GlaxoSmithKline', pattern: /^(glaxo\s*smith\s*kline?|glaxosmithklin|glaxo wellcome|gsk\b|viiv healthcare\b)/i, exchange: 'NYSE', ticker: 'GSK' },
  { brand: 'Sanofi', pattern: /^(sanofi\b|sanofi-|genzyme\b)/i, exchange: 'EURONEXT', ticker: 'SAN' },
  // Roche: SIX lists the issuer as RO / ROP (the ROG certificate is not on the issuers list).
  { brand: 'Roche', pattern: /^(roche\b|f\.? ?hoffmann[\s-]*la[\s-]*roche|hoffmann[\s-]*la[\s-]*roche|genentech\b)/i, exchange: 'SIX', ticker: 'RO' },
  { brand: 'Novartis', pattern: /^novartis\b/i, exchange: 'SIX', ticker: 'NOVN' },
  { brand: 'Pfizer', pattern: /^pfizer\b/i, exchange: 'NYSE', ticker: 'PFE' },
  { brand: 'Merck Sharp & Dohme', pattern: /^(merck\s*sharp\s*(&|and)?\s*d[oa]hme?\b|msd\b)/i, exchange: 'NYSE', ticker: 'MRK' },
  { brand: 'UCB', pattern: /^ucb\b/i, exchange: 'EURONEXT', ticker: 'UCB' },
  { brand: 'Teva', pattern: /^teva\b/i, exchange: 'NYSE', ticker: 'TEVA' },
  { brand: 'Takeda', pattern: /^(takeda\b|shire\b)/i, exchange: 'JPX', ticker: '4502' },
  { brand: 'AstraZeneca', pattern: /^(astrazeneca\b|medimmune\b)/i, exchange: 'NYSE', ticker: 'AZN' },
  { brand: 'Abbott', pattern: /^abbott\b/i, exchange: 'NYSE', ticker: 'ABT' },
  { brand: 'Baxter', pattern: /^baxter\b/i, exchange: 'NYSE', ticker: 'BAX' },
  { brand: 'Eli Lilly', pattern: /^(eli\s+lilly\b|lilly\b)/i, exchange: 'NYSE', ticker: 'LLY' },
  { brand: 'Daiichi Sankyo', pattern: /^daiichi[\s-]*(sankyo\b|pharmaceutical)/i, exchange: 'JPX', ticker: '4568' },
  { brand: 'Astellas', pattern: /^astellas\b/i, exchange: 'JPX', ticker: '4503' },
  { brand: 'Otsuka', pattern: /^otsuka\b/i, exchange: 'JPX', ticker: '4578' },
  { brand: 'Shionogi', pattern: /^shionogi\b/i, exchange: 'JPX', ticker: '4507' },
  { brand: 'Eisai', pattern: /^eisai\b/i, exchange: 'JPX', ticker: '4523' },
  { brand: 'Kyowa Kirin', pattern: /^kyowa\s+(hakko\s+)?kirin\b/i, exchange: 'JPX', ticker: '4151' },
  { brand: 'Sumitomo Pharma', pattern: /^sumitomo\s+(dainippon\s+)?pharma/i, exchange: 'JPX', ticker: '4506' },
  { brand: 'Ono Pharmaceutical', pattern: /^ono\s+pharma/i, exchange: 'JPX', ticker: '4528' },
  { brand: 'Bristol-Myers Squibb', pattern: /^(bristol[\s-]*m(yers|\.)\s*squibb|celgene\b)/i, exchange: 'NYSE', ticker: 'BMY' },
  { brand: 'Gilead', pattern: /^gilead\b/i, exchange: 'NASDAQ', ticker: 'GILD' },
  { brand: 'Amgen', pattern: /^amgen\b/i, exchange: 'NASDAQ', ticker: 'AMGN' },
  { brand: 'Biogen', pattern: /^biogen(\s|,|$|\s*idec)/i, exchange: 'NASDAQ', ticker: 'BIIB' },
  { brand: 'Novo Nordisk', pattern: /^novo\s*nordisk\b/i, exchange: 'NYSE', ticker: 'NVO' },
  { brand: 'Viatris', pattern: /^(viatris\b|mylan\b)/i, exchange: 'NASDAQ', ticker: 'VTRS' },
  { brand: 'Regeneron', pattern: /^regeneron\b/i, exchange: 'NASDAQ', ticker: 'REGN' },
  { brand: 'Alcon', pattern: /^alcon\b/i, exchange: 'NYSE', ticker: 'ALC' },
  { brand: 'Sandoz', pattern: /^sandoz\b/i, exchange: 'SIX', ticker: 'SDZ' },
  { brand: 'Galderma', pattern: /^galderma\b/i, exchange: 'SIX', ticker: 'GALD' },
  { brand: 'Moderna', pattern: /^moderna(tx)?\b/i, exchange: 'NASDAQ', ticker: 'MRNA' },
  { brand: 'BioNTech', pattern: /^biontech\b/i, exchange: 'NASDAQ', ticker: 'BNTX' },
  { brand: "Dr. Reddy's", pattern: /^dr\.?\s*reddy/i, exchange: 'NYSE', ticker: 'RDY' },
  { brand: 'Organon', pattern: /^organon\b/i, exchange: 'NYSE', ticker: 'OGN' },
  { brand: 'Ipsen', pattern: /^ipsen\b/i, exchange: 'EURONEXT', ticker: 'IPN' },
  { brand: 'Grifols', pattern: /^grifols\b/i, exchange: 'NASDAQ', ticker: 'GRFS' },
  { brand: 'CSL', pattern: /^(csl\b|seqirus\b)/i, exchange: 'ASX', ticker: 'CSL' },
  { brand: 'AbbVie', pattern: /^(abbvie\b|allergan\b)/i, exchange: 'NYSE', ticker: 'ABBV' },
  { brand: 'Celltrion', pattern: /^celltrion\b/i, exchange: 'KRX', ticker: '068270' },
  { brand: 'Hanmi', pattern: /^hanmi\s+pharm/i, exchange: 'KRX', ticker: '128940' },
  { brand: 'Yuhan', pattern: /^yuhan\b/i, exchange: 'KRX', ticker: '000100' },
  { brand: 'Hengrui', pattern: /^((jiangsu\s+)?hengrui\b|恒瑞医药)/i, exchange: 'SSE', ticker: '600276' },
  { brand: 'Kelun', pattern: /^((sichuan\s+)?kelun\b|科伦)/i, exchange: 'SZSE', ticker: '002422' },
  { brand: 'Tasly', pattern: /^(tasly\b|天士力)/i, exchange: 'SSE', ticker: '600535' },
  { brand: 'Livzon', pattern: /^(livzon\b|丽珠)/i, exchange: 'SZSE', ticker: '000513' },
  { brand: 'CSPC', pattern: /^(cspc\b|石药集团)/i, exchange: 'HKEX', ticker: '01093' },
  { brand: 'Hansoh', pattern: /^(hansoh\b|翰森|豪森药业)/i, exchange: 'HKEX', ticker: '03692' },
  { brand: 'Simcere', pattern: /^(simcere\b|先声)/i, exchange: 'HKEX', ticker: '02096' },
  { brand: 'Grand Pharma', pattern: /^(grand\s*pharma\b|远大(医药|生命科学|赛威信|蜀阳|九和|碑林|医学营养|生物制药))/i, exchange: 'HKEX', ticker: '00512' },
  { brand: 'Innovent', pattern: /^(innovent\s+bio|信达生物)/i, exchange: 'HKEX', ticker: '01801' },
  // Frankfurt (FWB, 209). "Merck" alone stays out (Merck & Co. vs Merck KGaA); only the KGaA's own
  // names. Fresenius SE and Fresenius Medical Care are separate listings, so each brand names one.
  { brand: 'Bayer', pattern: /^bayer\b/i, exchange: 'FWB', ticker: 'BAYN' },
  { brand: 'Merck KGaA', pattern: /^(merck\s+kgaa|merck\s+healthcare\s+kgaa|merck\s+serono|emd\s+serono)\b/i, exchange: 'FWB', ticker: 'MRK' },
  { brand: 'Fresenius', pattern: /^fresenius\s+kabi\b/i, exchange: 'FWB', ticker: 'FRE' },
  { brand: 'Fresenius Medical Care', pattern: /^fresenius\s+medical\s+care\b/i, exchange: 'FWB', ticker: 'FME' },
];

/** "北京远大九和药业" -> "远大九和药业": a leading Chinese province/city prefix is not part of the brand. */
function stripCnPlace(name: string): string {
  for (const p of [...CN_PLACES].sort((a, b) => b.length - a.length)) if (name.startsWith(p)) return name.slice(p.length).replace(/^[市省]/, '');
  return name;
}

/**
 * The house brands a company name starts with, or matches anywhere (for the conflict check). A name
 * that carries two groups' brands ("Sanofi Pasteur MSD", "Sanofi/Regeneron") is a joint venture or
 * a co-sponsor string and gets no brand parent.
 */
export function brandParentFor(name: string | null | undefined): BrandParent | null {
  const raw = (name ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!raw || /[/;]|\bmerged\b|\bjoint venture\b|\bwellcome trust\b|\bgeneric pharmaceutical business\b/i.test(raw)) return null;
  // Co-sponsor strings: "Sichuan Kelun-Biotech Co., Ltd. and Harbour BioMed".
  if (/\b(ltd|limited|inc|corp|co|gmbh|ag|sa|llc|plc|bv|nv)\.?,?\s+(and|&)\s+\S/i.test(raw)) return null;
  const s = raw.replace(/^the\s+/i, '');
  const cn = stripCnPlace(s);
  const lead = BRAND_PARENTS.filter(b => b.pattern.test(s) || b.pattern.test(cn));
  const leadParents = new Set(lead.map(b => `${b.exchange}:${b.ticker}`));
  if (leadParents.size !== 1) return null;
  // Another group's brand anywhere in the name (after a comma, in a parenthesis) -> ambiguous.
  const words = s.split(/[\s,()（）&+]+/).map((_, i, a) => a.slice(i).join(' ')).filter(Boolean);
  for (const b of BRAND_PARENTS) {
    if (leadParents.has(`${b.exchange}:${b.ticker}`)) continue;
    if (words.some(w => b.pattern.test(w))) return null;
  }
  return lead[0];
}

export interface BrandCandidate { id: string; name: string; family_id?: string | null }

/** Proposals for rows whose name starts with a listed group's house brand. parents: "EX:TICKER" -> parent row. */
export function brandParentProposals(
  rows: readonly BrandCandidate[],
  parents: ReadonlyMap<string, { id: string; name: string; family_id?: string | null; listed_name: string }>,
): RelationProposal[] {
  const out: RelationProposal[] = [];
  for (const r of rows) {
    const b = brandParentFor(r.name);
    if (!b) continue;
    const parent = parents.get(`${b.exchange}:${b.ticker}`);
    if (!parent || parent.id === r.id) continue;
    if (r.family_id && parent.family_id && r.family_id === parent.family_id) continue;
    out.push({
      company_id: r.id,
      parent_id: parent.id,
      relation: 'subsidiary',
      source: 'brand_parent',
      decided_by: 'rule',
      confidence: 0.95,
      evidence: { name: r.name, brand: b.brand, parent_listing: `${b.exchange}:${b.ticker}`, parent_listed_name: parent.listed_name, parent_name: parent.name },
    });
  }
  return out;
}

// ─── email_domain: Chinese brand tokens ─────────────────────────────────────

const CJK = /[㐀-鿿]/;

export function hasCjk(name: string | null | undefined): boolean {
  return CJK.test(name ?? '');
}

/** Provinces and the cities that most often prefix a Chinese legal name. */
const CN_PLACES = [
  '内蒙古', '黑龙江', '北京', '上海', '天津', '重庆', '河北', '山西', '辽宁', '吉林', '江苏', '浙江', '安徽', '福建', '江西',
  '山东', '河南', '湖北', '湖南', '广东', '广西', '海南', '四川', '贵州', '云南', '西藏', '陕西', '甘肃', '青海', '宁夏',
  '新疆', '香港', '澳门', '台湾', '深圳', '广州', '杭州', '南京', '苏州', '成都', '武汉', '西安', '长沙', '郑州', '济南',
  '青岛', '厦门', '合肥', '珠海', '无锡', '常州', '宁波', '石家庄', '哈尔滨', '沈阳', '大连', '长春', '昆明', '南昌',
  '福州', '泰州', '烟台', '连云港', '中山', '东莞', '佛山', '绍兴', '台州', '嘉兴', '南通', '扬州', '镇江', '徐州', '宜昌',
  '海口', '兰州', '太原', '南宁', '贵阳', '温州', '金华', '湖州', '淄博', '潍坊', '威海', '临沂', '东营', '泰安', '济宁',
  '保定', '唐山', '廊坊', '沧州', '邯郸', '洛阳', '新乡', '株洲', '绵阳', '德阳', '宜宾', '泸州', '乐山', '中国',
];

/** Descriptor words removed before brand comparison, longest first. */
const CN_DESCRIPTORS = [
  '有限责任公司', '股份有限公司', '生物医药', '生物制药', '生物科技', '生物技术', '生物工程', '生物制品', '医药科技', '医药技术',
  '研究院', '研究所', '分公司', '有限公司', '制药厂', '国际', '集团', '股份', '公司', '药业', '制药', '医药', '生物', '科技',
  '技术', '研究', '开发', '发展', '工业', '中药', '药物', '生技', '医学', '健康', '创新', '药品', '实业', '控股', '投资',
  '贸易', '产业', '工程', '研发', '中心', '总厂', '新药', '化学', '医疗', '器械', '制品', '疫苗', '基因', '细胞', '有限',
  '责任', '省', '市', '区', '县', '厂',
].sort((a, b) => b.length - a.length);

/**
 * The distinctive two-character runs of a Chinese company name once places, descriptors and
 * parenthetical locations are removed. 武汉九珑人福药业有限责任公司 → {九珑, 珑人, 人福}.
 */
export function cjkBrandBigrams(name: string | null | undefined): Set<string> {
  let s = (name ?? '').replace(/[（(][^）)]*[）)]/g, '|');
  for (const p of CN_PLACES) s = s.split(p).join('|');
  for (const d of CN_DESCRIPTORS) s = s.split(d).join('|');
  const out = new Set<string>();
  for (const seg of s.split(/[^㐀-鿿]+/)) {
    const chars = [...seg];
    for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

export interface DomainMember extends FamilyCompany {
  via: string[];
  trials: number;
}

export interface BrandGroup {
  brand: string;
  member_ids: string[];
  anchor_id: string;
}

/**
 * Chinese-name rows of one domain cluster that share the cluster's dominant brand bigram (present
 * in at least two members). Repeats on the remainder, so a domain with two brands yields two groups.
 */
export function brandGroups(members: readonly DomainMember[]): BrandGroup[] {
  // Hospitals, universities and institutes on a licensee's domain are never part of its group.
  const pool = members.filter(m => hasCjk(m.name) && (m.owner_type ?? 'industry') === 'industry');
  const groups: BrandGroup[] = [];
  let rest = pool.map(m => ({ m, grams: cjkBrandBigrams(m.name) }));
  while (rest.length >= 2) {
    const freq = new Map<string, number>();
    for (const r of rest) for (const g of r.grams) freq.set(g, (freq.get(g) ?? 0) + 1);
    const best = [...freq.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    if (!best) break;
    const [brand] = best;
    const groupRows = rest.filter(r => r.grams.has(brand));
    // A row sharing a second brand with two group members joins too: 双鹤药业（海南） next to
    // 华润双鹤药业 and 华润双鹤利民药业 under China Resources (华润).
    const absorbed = rest.filter(r => !r.grams.has(brand)
      && [...r.grams].some(g => groupRows.filter(x => x.grams.has(g)).length >= 2));
    const members = [...groupRows, ...absorbed];
    const inGroup = members.map(r => r.m);
    const anchor = [...inGroup].sort((a, b) => b.trials - a.trials || a.name.length - b.name.length || a.id.localeCompare(b.id))[0];
    groups.push({ brand, member_ids: inGroup.map(m => m.id), anchor_id: anchor.id });
    rest = rest.filter(r => !members.includes(r));
  }
  return groups;
}

/** CRO and site-network domains: they run trials for many sponsors and never mean "same company". */
export const SERVICE_DOMAINS = new Set([
  'iqvia.com', 'iconplc.com', 'parexel.com', 'fortrea.com', 'ppd.com', 'ppdi.com', 'syneoshealth.com', 'medpace.com',
  'tigermedgrp.com', 'tigermed.net', 'wuxiapptec.com', 'pharmaron.com', 'covance.com', 'labcorp.com', 'thermofisher.com',
  'novotech-cro.com', 'premier-research.com', 'worldwide.com', 'psi-cro.com', 'clinipace.com', 'precisionformedicine.com',
  'caidya.com', 'dmed.com.cn', 'hkcro.com', 'tenacia.com', 'pfizer-cro.com', 'linical.com', 'cmic-holdings.com',
]);

// ─── acquisition_codes ──────────────────────────────────────────────────────

export interface CodePair {
  a_id: string;
  b_id: string;
  shared: number;
  codes: string[];
  licensing_deal: boolean;
  acquirer_id: string | null;
  acquired_id: string | null;
  acquisition_deal_id: string | null;
  acquisition_asset: string | null;
}

function nameRoot(name: string): string | null {
  const w = name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).find(t => t.length >= 4);
  return w ?? null;
}

/** Acquired company → acquirer, when the acquisition is of the company and not one asset. */
export function acquisitionProposal(pair: CodePair, companies: ReadonlyMap<string, FamilyCompany>): RelationProposal | null {
  if (!pair.acquisition_deal_id || !pair.acquirer_id || !pair.acquired_id || pair.acquirer_id === pair.acquired_id) return null;
  const acquired = companies.get(pair.acquired_id);
  // Large pharma is not acquired by deal record: "GSK → Novartis, ofatumumab" is an asset purchase.
  if (acquired?.company_type === 'large_pharma') return null;
  const root = acquired ? nameRoot(acquired.name) : null;
  const namesCompany = !!root && (pair.acquisition_asset ?? '').toLowerCase().includes(root);
  if (pair.shared < 2 && !namesCompany) return null;
  return {
    company_id: pair.acquired_id,
    parent_id: pair.acquirer_id,
    relation: 'subsidiary',
    source: 'acquisition_codes',
    decided_by: 'rule',
    confidence: pair.shared >= 2 ? 0.92 : 0.88,
    evidence: { deal_id: pair.acquisition_deal_id, shared_codes: pair.codes.slice(0, 12), names_company: namesCompany },
  };
}

// ─── model adjudication ─────────────────────────────────────────────────────

export interface ReviewSubject {
  /** 'domain:kelun.com' or 'pair:<a>:<b>' */
  subject: string;
  kind: 'domain' | 'pair';
  domain?: string;
  codes?: string[];
  members: DomainMember[];
}

export function membersHash(members: readonly { id: string }[]): string {
  return createHash('sha1').update(members.map(m => m.id).sort().join(',')).digest('hex').slice(0, 16);
}

export const FAMILY_SYSTEM_PROMPT = [
  'You decide which pharmaceutical / biotech company records belong to the same corporate group.',
  'Same group means: the same legal entity under another name or language (a Chinese legal name and its English name,',
  'a former name), or a parent and a subsidiary it controls (majority-owned or acquired).',
  'NOT the same group: a licensor and its licensee, co-development partners, a contract research organisation (CRO) or',
  'site network that runs trials for the sponsor, a hospital, university or academic institute, a distributor.',
  'Sharing an e-mail domain or a development code is a hint, not proof: a Chinese licensee often runs the China trials',
  'of a foreign licensor under its own domain, and licensees keep the licensor\'s code.',
  'Group records only when you are confident from the names (including translation or transliteration between Chinese',
  'and English) and well-established corporate structure. When unsure, leave a record out.',
  'Answer with JSON only: {"groups":[{"members":[<idx>...],"parent":<idx>,"relation":"same_entity"|"subsidiary",',
  '"confidence":<0-1>,"reason":"<one sentence>"}]}. Every group has at least two members and its parent is one of them.',
  'Return {"groups":[]} when no records belong together.',
].join(' ');

export function buildReviewPrompt(s: ReviewSubject): string {
  const lines: string[] = [];
  if (s.kind === 'domain') lines.push(`These company records are all reached from the e-mail / web domain "${s.domain}".`);
  else lines.push(`These two company records hold the same development code(s): ${(s.codes ?? []).slice(0, 12).join(', ')}.`);
  lines.push('');
  s.members.forEach((m, i) => {
    const bits = [m.hq_country ? `HQ ${m.hq_country}` : null, m.owner_type ? `type ${m.owner_type}` : null,
      m.website_url ? `website ${m.website_url}` : null, m.via.length ? `seen via ${m.via.join('+')}` : null,
      m.trials ? `${m.trials} trials` : null].filter(Boolean);
    lines.push(`[${i}] ${m.name}${bits.length ? ` (${bits.join('; ')})` : ''}`);
  });
  lines.push('', 'Which of these records belong to the same corporate group?');
  return lines.join('\n');
}

const ModelGroup = z.object({
  members: z.array(z.number().int().nonnegative()).min(2),
  parent: z.number().int().nonnegative(),
  relation: z.enum(['same_entity', 'subsidiary']).default('subsidiary'),
  confidence: z.number().min(0).max(1),
  reason: z.string().max(400).default(''),
});
export const ModelAnswer = z.object({ groups: z.array(ModelGroup).max(20) });
export type ModelAnswerT = z.infer<typeof ModelAnswer>;

/** JSON schema for output_config.format (structured outputs); ModelAnswer still validates ranges after. */
export const MODEL_ANSWER_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['groups'],
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['members', 'parent', 'relation', 'confidence', 'reason'],
        properties: {
          members: { type: 'array', items: { type: 'integer' } },
          parent: { type: 'integer' },
          relation: { type: 'string', enum: ['same_entity', 'subsidiary'] },
          confidence: { type: 'number' },
          reason: { type: 'string' },
        },
      },
    },
  },
} as const;

/** Turn a validated model answer into proposals; drops out-of-range indexes and low confidence. */
export function proposalsFromAnswer(s: ReviewSubject, answer: ModelAnswerT, model: string): RelationProposal[] {
  const out: RelationProposal[] = [];
  const seen = new Set<string>();
  for (const g of answer.groups) {
    if (g.confidence < MODEL_MIN_CONFIDENCE) continue;
    const parent = s.members[g.parent];
    if (!parent || !g.members.includes(g.parent)) continue;
    for (const idx of g.members) {
      const child = s.members[idx];
      if (!child || child.id === parent.id || seen.has(child.id)) continue;
      seen.add(child.id);
      out.push({
        company_id: child.id,
        parent_id: parent.id,
        relation: g.relation,
        source: 'model',
        decided_by: 'model',
        confidence: Math.round(g.confidence * 100) / 100,
        evidence: { subject: s.subject, domain: s.domain ?? null, codes: s.codes?.slice(0, 12) ?? null, reason: g.reason, model },
      });
    }
  }
  return out;
}
