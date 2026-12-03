/**
 * Exchange listings: listed status of feed companies from official, free exchange lists
 * (Search & Evaluation company signals v2, migration 198 company_listings).
 *
 *   SSE        query.sse.com.cn A-share + STAR lists (full Chinese and English names, listing date)
 *   SZSE       szse.cn A-share list xlsx (full Chinese / English names, listing date, shares, website)
 *   JPX        jpx.co.jp "List of TSE-listed Issues" (English names, sector)
 *   KRX        OpenDART corpCode.xml (FSS; Korean + English names, stock code) when DART_API_KEY is
 *              set, each match confirmed listed by company.json (corp_cls Y/K/N; a confirmation is
 *              reused for 30 days). Without the key KRX is skipped: kind.krx.co.kr answers 403 to
 *              cloud IPs and is not used (migration 210).
 *   TWSE/TPEx  openapi company profiles (Chinese names, listing date, shares, website)
 *   ASX        ASXListedCompanies.csv (names, GICS industry group)
 *   TSX/TSXV   tsx.com company directory JSON
 *   Euronext   live.euronext.com equities CSV (all Euronext venues incl. Oslo)
 *   SIX        six-group.com equity issuers CSV
 *   FWB        (209) Deutsche Börse "Listed Companies Frankfurt Stock Exchange" xlsx (Prime / General
 *              Standard, Scale, Basic Board: ISIN, trading symbol, name, country)
 *   SEC        company_tickers_exchange.json, joined on companies.cik only (name resolution of
 *              US filers is resolveCiks' job in company-financials.ts)
 *
 * Resolution (pure, matchListings): companies.ticker with an exchange suffix confirmed by name
 * agreement (95); CIK (98); exact Chinese full-name key (92); exact English or local-script key
 * (90; a five-character key only when the company's country is the issuer's country, 209); website
 * registrable domain from a trusted website source (85). A key shared by several
 * issuers of one exchange, or one issuer claimed by more than three unrelated company rows, is
 * dropped as ambiguous. Nothing below 85 is written.
 *
 * Network: one request per list (Euronext POST, SSE needs a Referer), generic research UA.
 * Rows of an exchange whose list fetched cleanly and that were not seen in this run are deleted.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { strFromU8, unzipSync } from 'fflate';
import { fetchWithTimeout } from '@/lib/fetch-with-timeout';
import { secGetJson, stripCik } from './company-financials';
import { decodeHtmlEntities } from './company-signals';
import { secNameMatches } from './sec-name-match';
import { ctgovCountryToIso } from './ctgov-sweep';
import {
  SIGNAL_USER_AGENT, TRUSTED_WEBSITE_SOURCES, cjkKey, companyKeys, hasCjk, isDistinctiveCjkKey, isDistinctiveKey,
  loadMatchSubjects, nameAgreement, nameKey, urlDomain, type MatchSubject,
} from './signal-match';

export type ListingExchange =
  | 'SSE' | 'SZSE' | 'BSE_CN' | 'HKEX' | 'JPX' | 'KRX' | 'TWSE' | 'TPEX' | 'ASX' | 'TSX' | 'TSXV'
  | 'EURONEXT' | 'SIX' | 'FWB' | 'NASDAQ' | 'NYSE' | 'NYSE_AMERICAN' | 'CBOE' | 'OTC';

export type ListingMatchMethod = 'cik' | 'ticker' | 'exact_name_en' | 'exact_name_cn' | 'exact_name_local' | 'website_domain';

export interface ListingEntry {
  exchange: ListingExchange;
  market: string | null;
  ticker: string;
  nameEn: string | null;
  /** Chinese / Japanese / Korean legal or short name. */
  nameLocal: string | null;
  listedAt: string | null;
  website: string | null;
  shares: number | null;
  cik: string | null;
  sourceUrl: string;
  /** Source-specific identifiers carried into company_listings.metadata (DART corp_code). */
  extra?: Record<string, unknown>;
  /** Issuer's country (ISO 3166 alpha-2) when the list states it; else the exchange's home country applies. */
  country?: string | null;
}

export const LISTING_SOURCES = {
  SSE: 'https://query.sse.com.cn/sseQuery/commonQuery.do',
  SZSE: 'https://www.szse.cn/api/report/ShowReport?SHOWTYPE=xlsx&CATALOGID=1110&TABKEY=tab1',
  JPX: 'https://www.jpx.co.jp/english/markets/statistics-equities/misc/tvdivq0000001vg2-att/data_e.xlsx',
  KRX: 'https://opendart.fss.or.kr/api/corpCode.xml',
  TWSE: 'https://openapi.twse.com.tw/v1/opendata/t187ap03_L',
  TPEX: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O',
  ASX: 'https://www.asx.com.au/asx/research/ASXListedCompanies.csv',
  TSX: 'https://www.tsx.com/json/company-directory/search/tsx/%5E*',
  TSXV: 'https://www.tsx.com/json/company-directory/search/tsxv/%5E*',
  EURONEXT: 'https://live.euronext.com/en/pd_es/data/stocks/download?mics=dm_all_stock&display_datapoints=dp_stocks&display_filters=df_stocks',
  SIX: 'https://www.six-group.com/sheldon/equity_issuers/v1/equity_issuers.csv',
  FWB: 'https://www.cashmarket.deutsche-boerse.com/resource/blob/67858/c0cedb209ed3143463ce6675b641225b/data/Listed-companies.xlsx',
  SEC: 'https://www.sec.gov/files/company_tickers_exchange.json',
} as const;

/** Lists fetched per run; SEC is keyed separately because its rows are CIK-joined. */
export type ListingSourceKey = keyof typeof LISTING_SOURCES;

// ═══════════════════════════════════════════════════════════════════════
// PARSERS (pure)
// ═══════════════════════════════════════════════════════════════════════

function isoDate(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  let m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$/.exec(s);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return null;
}

function num(raw: unknown): number | null {
  const s = String(raw ?? '').replace(/[,\s]/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function blankToNull(s: unknown): string | null {
  const t = String(s ?? '').trim();
  return t && t !== '-' && t !== '－' ? t : null;
}

/** Minimal RFC 4180 CSV parser (quoted fields, doubled quotes, any delimiter). */
export function parseCsv(text: string, delimiter = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === delimiter) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** First worksheet of an xlsx as rows of strings (shared + inline strings). */
export function readXlsxRows(buf: Uint8Array): string[][] {
  const sheets = readXlsxSheets(buf, 1);
  if (!sheets.length) throw new Error('xlsx: sheet1.xml missing');
  return sheets[0];
}

/** Worksheets sheet1..sheetN of an xlsx (all when max is omitted), each as rows of strings. */
export function readXlsxSheets(buf: Uint8Array, max = 50): string[][][] {
  const files = unzipSync(buf, { filter: f => f.name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(f.name) });
  const shared: string[] = [];
  const ss = files['xl/sharedStrings.xml'];
  if (ss) {
    const xml = strFromU8(ss);
    for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      shared.push(decodeHtmlEntities([...si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(t => t[1]).join('')));
    }
  }
  const sheets: string[][][] = [];
  for (let n = 1; n <= max && files[`xl/worksheets/sheet${n}.xml`]; n++) sheets.push(sheetRows(strFromU8(files[`xl/worksheets/sheet${n}.xml`]), shared));
  return sheets;
}

function sheetRows(xml: string, shared: string[]): string[][] {
  const out: string[][] = [];
  for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /\br="([A-Z]+)\d+"/.exec(c[1])?.[1];
      if (!ref) continue;
      let col = 0;
      for (const ch of ref) col = col * 26 + (ch.charCodeAt(0) - 64);
      const type = /\bt="(\w+)"/.exec(c[1])?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] ?? '')?.[1];
      const inline = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(c[2] ?? '')?.[1];
      let val = '';
      if (type === 's' && v != null) val = shared[Number(v)] ?? '';
      else if (inline != null) val = decodeHtmlEntities(inline);
      else if (v != null) val = decodeHtmlEntities(v);
      cells[col - 1] = val.trim();
    }
    out.push(Array.from(cells, x => x ?? ''));
  }
  return out;
}

interface SseRow { A_STOCK_CODE?: string; FULL_NAME?: string; FULL_NAME_IN_ENGLISH?: string; COMPANY_ABBR?: string; LIST_DATE?: string; DELIST_DATE?: string }

export function parseSseJson(json: unknown, market: string): ListingEntry[] {
  const rows = ((json as { pageHelp?: { data?: SseRow[] } })?.pageHelp?.data ?? []) as SseRow[];
  return rows.filter(r => r.A_STOCK_CODE && r.FULL_NAME && (!r.DELIST_DATE || r.DELIST_DATE === '-')).map(r => ({
    exchange: 'SSE', market, ticker: String(r.A_STOCK_CODE), nameEn: blankToNull(r.FULL_NAME_IN_ENGLISH),
    nameLocal: blankToNull(r.FULL_NAME), listedAt: isoDate(r.LIST_DATE), website: null, shares: null, cik: null,
    sourceUrl: LISTING_SOURCES.SSE,
  }));
}

/** SZSE A-share list: 板块, 公司全称, 英文名称, 注册地址, A股代码, A股简称, A股上市日期, A股总股本, ..., 公司网址 (col 18). */
export function parseSzseRows(rows: string[][]): ListingEntry[] {
  const header = rows[0] ?? [];
  const col = (label: string) => header.findIndex(h => h.replace(/\s/g, '') === label);
  const iFull = col('公司全称'), iEn = col('英文名称'), iCode = col('A股代码'), iDate = col('A股上市日期'), iShares = col('A股总股本'), iWeb = col('公司网址'), iBoard = col('板块');
  if (iFull < 0 || iCode < 0) throw new Error('SZSE list: unexpected header');
  return rows.slice(1).filter(r => /^\d{6}$/.test(r[iCode] ?? '')).map(r => ({
    exchange: 'SZSE', market: blankToNull(r[iBoard]), ticker: r[iCode], nameEn: blankToNull(r[iEn]), nameLocal: blankToNull(r[iFull]),
    listedAt: isoDate(r[iDate]), website: iWeb >= 0 ? blankToNull(r[iWeb]) : null, shares: iShares >= 0 ? num(r[iShares]) : null,
    cik: null, sourceUrl: LISTING_SOURCES.SZSE,
  }));
}

/** JPX: Effective Date, Local Code, Name (English), Section/Products, 33 Sector(Code), 33 Sector(name), ... */
export function parseJpxRows(rows: string[][]): ListingEntry[] {
  const header = rows[0] ?? [];
  const iCode = header.indexOf('Local Code'), iName = header.indexOf('Name (English)'), iSec = header.indexOf('Section/Products');
  if (iCode < 0 || iName < 0) throw new Error('JPX list: unexpected header');
  return rows.slice(1)
    .filter(r => r[iCode] && r[iName] && !/ETF|ETN|REIT|PRO Market|Infrastructure/i.test(r[iSec] ?? ''))
    .map(r => ({
      exchange: 'JPX', market: blankToNull(r[iSec]), ticker: String(r[iCode]).replace(/\.0$/, ''), nameEn: r[iName], nameLocal: null,
      listedAt: null, website: null, shares: null, cik: null, sourceUrl: LISTING_SOURCES.JPX,
    }));
}

/** kind.krx.co.kr corporate list; parser kept for files saved by hand, the URL is not fetched (403 to cloud IPs). */
export const KRX_KIND_URL = 'https://kind.krx.co.kr/corpgeneral/corpList.do?method=download&searchType=13';

/** KRX KIND list (EUC-KR HTML table): 회사명, 시장구분, 종목코드, 업종, 주요제품, 상장일, 결산월, 대표자명, 홈페이지, 지역. */
export function parseKrxHtml(html: string): ListingEntry[] {
  const out: ListingEntry[] = [];
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(m => [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => decodeHtmlEntities(c[1].replace(/<[^>]+>/g, '')).trim()));
  const header = rows.find(r => r.includes('회사명')) ?? [];
  const iName = header.indexOf('회사명'), iMkt = header.indexOf('시장구분'), iCode = header.indexOf('종목코드'), iDate = header.indexOf('상장일'), iWeb = header.indexOf('홈페이지');
  if (iName < 0 || iCode < 0) throw new Error('KRX list: unexpected header');
  for (const r of rows) {
    if (r === header || !/^[0-9A-Z]{6}$/.test(r[iCode] ?? '')) continue;
    out.push({
      exchange: 'KRX', market: blankToNull(r[iMkt]), ticker: r[iCode], nameEn: null, nameLocal: blankToNull(r[iName]),
      listedAt: isoDate(r[iDate]), website: iWeb >= 0 ? blankToNull(r[iWeb]) : null, shares: null, cik: null, sourceUrl: KRX_KIND_URL,
    });
  }
  return out;
}

export function parseTwseJson(json: unknown): ListingEntry[] {
  const rows = (Array.isArray(json) ? json : []) as Array<Record<string, string>>;
  return rows.filter(r => r['公司代號'] && r['公司名稱']).map(r => ({
    exchange: 'TWSE', market: null, ticker: r['公司代號'].trim(), nameEn: null, nameLocal: r['公司名稱'].trim(),
    listedAt: isoDate(r['上市日期']), website: blankToNull(r['網址']), shares: num(r['已發行普通股數或TDR原股發行股數']), cik: null,
    sourceUrl: LISTING_SOURCES.TWSE,
  }));
}

export function parseTpexJson(json: unknown): ListingEntry[] {
  const rows = (Array.isArray(json) ? json : []) as Array<Record<string, string>>;
  return rows.filter(r => r.SecuritiesCompanyCode && r.CompanyName).map(r => ({
    exchange: 'TPEX', market: null, ticker: r.SecuritiesCompanyCode.trim(), nameEn: null, nameLocal: r.CompanyName.trim(),
    listedAt: isoDate(r.DateOfListing), website: blankToNull(r.WebAddress), shares: num(r.IssueShares), cik: null,
    sourceUrl: LISTING_SOURCES.TPEX,
  }));
}

export function parseAsxCsv(text: string): ListingEntry[] {
  const rows = parseCsv(text);
  const iHeader = rows.findIndex(r => r[0] === 'Company name');
  if (iHeader < 0) throw new Error('ASX list: header missing');
  return rows.slice(iHeader + 1).filter(r => r[0] && r[1]).map(r => ({
    exchange: 'ASX', market: blankToNull(r[2]), ticker: r[1].trim(), nameEn: r[0].trim(), nameLocal: null,
    listedAt: null, website: null, shares: null, cik: null, sourceUrl: LISTING_SOURCES.ASX,
  }));
}

export function parseTsxJson(json: unknown, exchange: 'TSX' | 'TSXV'): ListingEntry[] {
  const rows = ((json as { results?: Array<{ symbol?: string; name?: string }> })?.results ?? []);
  return rows.filter(r => r.symbol && r.name && !/\b(ETF|Fund|Trust|Split|Notes?)\b/i.test(r.name)).map(r => ({
    exchange, market: null, ticker: String(r.symbol), nameEn: String(r.name), nameLocal: null,
    listedAt: null, website: null, shares: null, cik: null, sourceUrl: LISTING_SOURCES[exchange],
  }));
}

/** Euronext CSV: Name;ISIN;Symbol;Market;Currency;... after three preamble lines. */
export function parseEuronextCsv(text: string): ListingEntry[] {
  const rows = parseCsv(text, ';');
  const iHeader = rows.findIndex(r => r[0] === 'Name' && r[1] === 'ISIN');
  if (iHeader < 0) throw new Error('Euronext list: header missing');
  return rows.slice(iHeader + 1).filter(r => r[0] && r[2] && /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(r[1] ?? '')).map(r => ({
    exchange: 'EURONEXT', market: blankToNull(r[3]), ticker: r[2].trim(), nameEn: r[0].trim(), nameLocal: null,
    listedAt: null, website: null, shares: null, cik: null, sourceUrl: LISTING_SOURCES.EURONEXT,
  }));
}

/** SIX equity issuers CSV: Company;ISIN;Symbol;...;Country;... (primary listings and secondary). */
export function parseSixCsv(text: string): ListingEntry[] {
  const rows = parseCsv(text, ';');
  const header = rows[0] ?? [];
  const iName = header.indexOf('Company'), iSym = header.indexOf('Symbol'), iSeg = header.indexOf('Listing Segment');
  if (iName < 0 || iSym < 0) throw new Error('SIX list: unexpected header');
  return rows.slice(1).filter(r => r[iName] && r[iSym]).map(r => ({
    exchange: 'SIX', market: iSeg >= 0 ? blankToNull(r[iSeg]) : null, ticker: r[iSym].trim(), nameEn: r[iName].trim(), nameLocal: null,
    listedAt: null, website: null, shares: null, cik: null, sourceUrl: LISTING_SOURCES.SIX,
  }));
}

/**
 * Deutsche Börse share names carry the share line: "BAYER AG NA O.N." (registered, no par value),
 * "EVOTEC SE  INH O.N.", "AD PEPPER MEDIA   EO 0,05", "FRESENIUS SE+CO.KGAA O.N.". Strip it.
 */
export function cleanFwbName(raw: string): string {
  let s = raw
    // nominal value: "EO 0,05", "EO -,01", "PROPERT.EO-,10", "INH.SF 1"
    .replace(/[\s.]+(?:EO|EUR|DL|SF|DK|SK|NK|LS|CHF|USD|NOK|SEK)\s*-?[\d,.]+.*$/i, '')
    // share line: "NA O.N.", "INH O.N.", "ST.A.O.N.", "VZO O.N", "O.N."
    .replace(/(?:\s+(?:NA|INH|VZO|ST|VNA|NAM|VZ)\b\.?)*\s*(?:\bST\.?\s?A\.?\s?)?\bO\.\s?N\b\.?.*$/i, '');
  // trailing share-line words: "NA", "INH.", "NA ON", "INH.ON", "VINK.NA."
  for (let prev = ''; prev !== s;) {
    prev = s;
    s = s.replace(/[\s.]+(?:VINK\.?\s?NA|NA|INH|ON|VZO|VNA)\.?$/i, '');
  }
  return s.replace(/\+\s*CO\.?\s*/gi, ' & CO. ').replace(/\s+/g, ' ').trim();
}

/** Deutsche Börse listed-companies workbook: per segment sheet, ISIN | Trading Symbol | Company | Sector | Subsector | Country | … */
export function parseFwbSheets(sheets: string[][][]): ListingEntry[] {
  const out: ListingEntry[] = [];
  const seen = new Set<string>();
  for (const rows of sheets) {
    const iHeader = rows.findIndex(r => r[0] === 'ISIN' && r.includes('Company'));
    if (iHeader < 0) continue;
    const h = rows[iHeader];
    const iSym = h.indexOf('Trading Symbol'), iName = h.indexOf('Company'), iCountry = h.indexOf('Country'), iSector = h.indexOf('Sector');
    const segment = (rows.slice(0, iHeader).flat().find(c => /^Companies in /i.test(c)) ?? '').replace(/^Companies in\s*/i, '').trim() || null;
    for (const r of rows.slice(iHeader + 1)) {
      if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(r[0] ?? '') || !r[iSym] || !r[iName]) continue;
      const ticker = r[iSym].trim();
      if (seen.has(ticker)) continue;
      seen.add(ticker);
      out.push({
        exchange: 'FWB', market: segment, ticker, nameEn: cleanFwbName(r[iName]), nameLocal: null,
        listedAt: null, website: null, shares: null, cik: null, sourceUrl: LISTING_SOURCES.FWB,
        country: iCountry >= 0 ? ctgovCountryToIso(r[iCountry]) : null,
        extra: { isin: r[0], sector: iSector >= 0 ? blankToNull(r[iSector]) : null },
      });
    }
  }
  return out;
}

const SEC_EXCHANGES: Record<string, ListingExchange> = { Nasdaq: 'NASDAQ', NYSE: 'NYSE', 'NYSE American': 'NYSE_AMERICAN', NYSEAMERICAN: 'NYSE_AMERICAN', CBOE: 'CBOE', OTC: 'OTC' };

export function parseSecTickersExchange(json: unknown): ListingEntry[] {
  const j = json as { fields?: string[]; data?: unknown[][] };
  const f = j?.fields ?? [];
  const iCik = f.indexOf('cik'), iName = f.indexOf('name'), iTicker = f.indexOf('ticker'), iEx = f.indexOf('exchange');
  if (iCik < 0 || iTicker < 0) throw new Error('SEC tickers: unexpected fields');
  const out: ListingEntry[] = [];
  for (const r of j.data ?? []) {
    const exchange = SEC_EXCHANGES[String(r[iEx] ?? '')];
    if (!exchange || !r[iTicker]) continue;
    out.push({
      exchange, market: String(r[iEx]), ticker: String(r[iTicker]), nameEn: String(r[iName] ?? ''), nameLocal: null,
      listedAt: null, website: null, shares: null, cik: stripCik(String(r[iCik])), sourceUrl: LISTING_SOURCES.SEC,
    });
  }
  return out;
}

/** "002422.SZ" -> SZSE 002422; null for bare (US) or unknown suffixes and for HKEX (189 owns it). */
export function parseTickerSuffix(raw: string | null | undefined): { exchange: ListingExchange; code: string } | null {
  const m = /^\s*([A-Z0-9][A-Z0-9.-]*?)\.([A-Z]{1,3})\s*$/i.exec(raw ?? '');
  if (!m) return null;
  const code = m[1].toUpperCase();
  const map: Record<string, ListingExchange> = {
    SZ: 'SZSE', SS: 'SSE', SH: 'SSE', T: 'JPX', AX: 'ASX', TO: 'TSX', V: 'TSXV', KS: 'KRX', KQ: 'KRX', TW: 'TWSE', TWO: 'TPEX',
    DE: 'FWB', F: 'FWB', PA: 'EURONEXT', AS: 'EURONEXT', BR: 'EURONEXT', LS: 'EURONEXT', OL: 'EURONEXT', MI: 'EURONEXT', IR: 'EURONEXT', SW: 'SIX',
  };
  const exchange = map[m[2].toUpperCase()];
  return exchange ? { exchange, code } : null;
}

export const DART_CORPCODE_URL = 'https://opendart.fss.or.kr/api/corpCode.xml';
export const DART_COMPANY_URL = 'https://opendart.fss.or.kr/api/company.json';

function xmlTag(block: string, name: string): string | null {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  const v = m ? decodeHtmlEntities(m[1]).trim() : '';
  return v || null;
}

/**
 * OpenDART CORPCODE.xml: one <list> per DART filer (corp_code, corp_name, corp_eng_name,
 * stock_code, modify_date). Only rows with a six-character stock code (KOSPI / KOSDAQ / KONEX)
 * are kept; listing is confirmed per match by company.json before anything is written.
 */
export function parseDartCorpCodeXml(xml: string): ListingEntry[] {
  const out: ListingEntry[] = [];
  for (const m of xml.matchAll(/<list>([\s\S]*?)<\/list>/g)) {
    const b = m[1];
    const code = xmlTag(b, 'stock_code');
    const corp = xmlTag(b, 'corp_code');
    if (!code || !/^[0-9A-Z]{6}$/.test(code) || !corp) continue;
    out.push({
      exchange: 'KRX', market: null, ticker: code, nameEn: xmlTag(b, 'corp_eng_name'), nameLocal: xmlTag(b, 'corp_name'),
      listedAt: null, website: null, shares: null, cik: null, sourceUrl: DART_CORPCODE_URL, extra: { dart_corp_code: corp },
    });
  }
  return out;
}

const DART_CORP_CLS: Record<string, string> = { Y: 'KOSPI', K: 'KOSDAQ', N: 'KONEX' };

/** company.json -> listed market, or null when the filer is not listed (corp_cls E) or the call failed. */
export function parseDartCompanyJson(j: unknown): { market: string; listedAt: string | null; website: string | null; nameEn: string | null } | null {
  const o = (j ?? {}) as Record<string, unknown>;
  if (o.status !== '000') return null;
  const market = DART_CORP_CLS[String(o.corp_cls ?? '')];
  if (!market || !/^[0-9A-Z]{6}$/.test(String(o.stock_code ?? '').trim())) return null;
  const site = String(o.hm_url ?? '').trim();
  return {
    market,
    listedAt: null,
    website: site ? (/^https?:\/\//i.test(site) ? site : `http://${site}`) : null,
    nameEn: String(o.corp_name_eng ?? '').trim() || null,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// MATCHING (pure)
// ═══════════════════════════════════════════════════════════════════════

export interface ListingMatch {
  companyId: string;
  entry: ListingEntry;
  method: ListingMatchMethod;
  confidence: number;
  evidence: string;
}

const CONFIDENCE: Record<ListingMatchMethod, number> = {
  cik: 98, ticker: 95, exact_name_cn: 92, exact_name_en: 90, exact_name_local: 90, website_domain: 85,
};

function issuerId(e: ListingEntry): string {
  return `${e.exchange}:${e.ticker}`;
}

function entryLabel(e: ListingEntry): string {
  return [e.nameLocal, e.nameEn].filter(Boolean).join(' / ');
}

/** Home country of a single-country exchange (Euronext spans several: none). */
export const EXCHANGE_COUNTRY: Partial<Record<ListingExchange, string>> = {
  SSE: 'CN', SZSE: 'CN', BSE_CN: 'CN', HKEX: 'HK', JPX: 'JP', KRX: 'KR', TWSE: 'TW', TPEX: 'TW', ASX: 'AU', TSX: 'CA', TSXV: 'CA', SIX: 'CH', FWB: 'DE',
};

export function entryCountry(e: ListingEntry): string | null {
  return e.country ?? EXCHANGE_COUNTRY[e.exchange] ?? null;
}

interface Index {
  en: Map<string, ListingEntry[]>;
  /** Five-character English keys ("bayer", "eisai", "anges"): matched only when the countries agree. */
  short: Map<string, ListingEntry[]>;
  cjk: Map<string, ListingEntry[]>;
  domain: Map<string, ListingEntry[]>;
  ticker: Map<string, ListingEntry>;
  cik: Map<string, ListingEntry[]>;
  byExchange: Map<string, ListingEntry[]>;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const a = m.get(k);
  if (a) a.push(v); else m.set(k, [v]);
}

export function buildListingIndex(entries: ListingEntry[]): Index {
  const idx: Index = { en: new Map(), short: new Map(), cjk: new Map(), domain: new Map(), ticker: new Map(), cik: new Map(), byExchange: new Map() };
  for (const e of entries) {
    if (e.cik) { push(idx.cik, e.cik, e); continue; }
    idx.ticker.set(issuerId(e), e);
    push(idx.byExchange, e.exchange, e);
    if (e.nameEn) {
      const k = nameKey(e.nameEn);
      if (isDistinctiveKey(k, 6)) push(idx.en, k, e);
      else if (k.length === 5 && !k.includes(' ') && isDistinctiveKey(k, 5) && entryCountry(e)) push(idx.short, k, e);
    }
    if (e.nameLocal && hasCjk(e.nameLocal)) { const k = cjkKey(e.nameLocal); if (isDistinctiveCjkKey(k)) push(idx.cjk, k, e); }
    const d = urlDomain(e.website);
    if (d) push(idx.domain, d, e);
  }
  return idx;
}

/** Entries for one key, or [] when the key names more than one issuer on the same exchange. */
function unambiguous(list: ListingEntry[] | undefined): ListingEntry[] {
  if (!list?.length) return [];
  const byExchange = new Map<string, Set<string>>();
  for (const e of list) {
    const s = byExchange.get(e.exchange) ?? new Set<string>();
    s.add(e.ticker);
    byExchange.set(e.exchange, s);
  }
  // Same issuer under two tickers of one exchange (share classes) is fine only when the names agree.
  const out: ListingEntry[] = [];
  for (const [ex, tickers] of byExchange) {
    const group = list.filter(e => e.exchange === ex);
    if (tickers.size === 1) { out.push(group[0]); continue; }
    const names = new Set(group.map(e => (e.nameLocal ?? e.nameEn ?? '').toLowerCase()));
    if (names.size === 1) out.push(...group);
  }
  return out;
}

/** SEC listed name agrees with one of the company's names (nameAgreement >= 70 or the SEC filer-name rule). */
export function cikNameAgrees(names: string[], listedName: string | null | undefined): boolean {
  if (!listedName) return false;
  return names.some(n => nameAgreement(n, listedName) >= 70) || secNameMatches(listedName, names);
}

export function matchListings(subjects: MatchSubject[], entries: ListingEntry[]): { matches: ListingMatch[]; ambiguousIssuers: number } {
  const idx = buildListingIndex(entries);
  const raw: ListingMatch[] = [];
  for (const s of subjects) {
    const best = new Map<string, ListingMatch>();
    const offer = (e: ListingEntry, method: ListingMatchMethod, evidence: string) => {
      const id = issuerId(e);
      const cur = best.get(id);
      if (!cur || CONFIDENCE[method] > cur.confidence) best.set(id, { companyId: s.id, entry: e, method, confidence: CONFIDENCE[method], evidence });
    };
    const names = [s.name, ...(s.name_variations ?? [])].filter(Boolean);

    // A stored CIK is trusted only when SEC's name for it agrees with the company: resolveCiks has
    // stored wrong CIKs by substring ("Marcus Borchert" -> Arcus, "Engrail" -> GRAIL, Roche -> Rogers
    // Corp), and a renamed filer whose new name shares nothing with ours is left to the filer index.
    if (s.cik) for (const e of idx.cik.get(stripCik(s.cik)) ?? []) {
      if (!cikNameAgrees(names, e.nameEn)) continue;
      offer(e, 'cik', `SEC company_tickers_exchange: CIK ${stripCik(s.cik)} = ${e.ticker} on ${e.market}`);
    }

    const t = parseTickerSuffix(s.ticker);
    if (t) {
      const e = idx.ticker.get(`${t.exchange}:${t.code}`);
      // A stored ticker is only trusted when the listed name agrees with the company (or the
      // local-script name is one of the company's own names).
      const agrees = e && (
        names.some(n => nameAgreement(n, e.nameEn ?? '') >= 70)
        || (e.nameLocal != null && names.some(n => hasCjk(n) && cjkKey(n) === cjkKey(e.nameLocal))));
      if (e && agrees) offer(e, 'ticker', `${t.exchange} ${t.code} (${entryLabel(e)}) = companies.ticker ${s.ticker}`);
      // The stored ticker names another share line than the list carries (Roche ROG.SW, the
      // non-voting certificate; SIX lists the issuer as RO / ROP): the exchange is still evidence,
      // so take that exchange's issuer whose listed name is fully equal to one of ours.
      if (!e) {
        const sameName = (idx.byExchange.get(t.exchange) ?? []).filter(x => x.nameEn && names.some(n => nameAgreement(n, x.nameEn ?? '') === 100));
        const issuers = new Set(sameName.map(x => (x.nameEn ?? '').toLowerCase()));
        if (sameName.length && issuers.size === 1) {
          for (const x of sameName) offer(x, 'ticker', `${t.exchange} ${x.ticker} (${entryLabel(x)}): companies.ticker ${s.ticker} is a share line of the same issuer; listed name = company name`);
        }
      }
    }

    const keys = companyKeys(s.name, s.name_variations);
    for (const k of keys.cjk) for (const e of unambiguous(idx.cjk.get(k))) {
      offer(e, e.exchange === 'SSE' || e.exchange === 'SZSE' || e.exchange === 'TWSE' || e.exchange === 'TPEX' ? 'exact_name_cn' : 'exact_name_local',
        `${e.exchange} ${e.ticker} listed name "${e.nameLocal}" = company name`);
    }
    for (const k of keys.en) for (const e of unambiguous(idx.en.get(k))) {
      offer(e, 'exact_name_en', `${e.exchange} ${e.ticker} listed name "${e.nameEn}" = company name`);
    }
    // A five-letter name is too common to match on its own: the company's stored country must be the
    // issuer's country, and the key must name one issuer across every list.
    const country = ctgovCountryToIso(s.country);
    if (country) for (const k of keys.en) {
      const list = idx.short.get(k);
      if (!list || new Set(list.map(issuerId)).size !== 1) continue;
      const e = list[0];
      if (entryCountry(e) === country) offer(e, 'exact_name_en', `${e.exchange} ${e.ticker} listed name "${e.nameEn}" = company name (five-letter key; country ${country} agrees)`);
    }
    if (s.website_url && s.website_source && TRUSTED_WEBSITE_SOURCES.has(s.website_source)) {
      const d = urlDomain(s.website_url);
      const list = d ? idx.domain.get(d) : undefined;
      if (d && list && new Set(list.map(issuerId)).size === 1) offer(list[0], 'website_domain', `${list[0].exchange} ${list[0].ticker} (${entryLabel(list[0])}) website ${d} = company website (${s.website_source})`);
    }
    raw.push(...best.values());
  }

  // One issuer claimed by many unrelated company rows is a generic name, not a match. Duplicate
  // rows of one company (same family or same normalized name) are fine.
  const byIssuer = new Map<string, ListingMatch[]>();
  for (const m of raw) push(byIssuer, issuerId(m.entry), m);
  const subjectById = new Map(subjects.map(s => [s.id, s]));
  const matches: ListingMatch[] = [];
  let ambiguousIssuers = 0;
  for (const group of byIssuer.values()) {
    if (group.length <= 1 || group.every(m => m.method === 'cik' || m.method === 'ticker')) { matches.push(...group); continue; }
    const owners = new Set(group.map(m => {
      const s = subjectById.get(m.companyId);
      return s?.family_id ?? nameKey(s?.name ?? m.companyId);
    }));
    if (owners.size > 3) { ambiguousIssuers++; continue; }
    matches.push(...group);
  }
  return { matches, ambiguousIssuers };
}

export interface ListingRow {
  company_id: string;
  exchange: ListingExchange;
  market: string | null;
  ticker: string;
  listed_name: string;
  listing_status: 'listed';
  listed_at: string | null;
  shares_outstanding: number | null;
  match_method: ListingMatchMethod;
  resolution_confidence: number;
  source: 'exchange_list' | 'sec_tickers';
  source_url: string;
  source_id: string;
  evidence: string;
  metadata: Record<string, unknown>;
  last_seen_at: string;
}

export function listingRow(m: ListingMatch, now: Date): ListingRow {
  const e = m.entry;
  return {
    company_id: m.companyId,
    exchange: e.exchange,
    market: e.market,
    ticker: e.ticker,
    listed_name: (e.nameLocal ?? e.nameEn ?? e.ticker).slice(0, 300),
    listing_status: 'listed',
    listed_at: e.listedAt,
    shares_outstanding: e.shares,
    match_method: m.method,
    resolution_confidence: m.confidence,
    source: e.cik ? 'sec_tickers' : 'exchange_list',
    source_url: e.sourceUrl,
    source_id: `${e.exchange}:${e.ticker}`,
    evidence: m.evidence.slice(0, 500),
    metadata: { name_en: e.nameEn, name_local: e.nameLocal, website: e.website, ...(e.extra ?? {}) },
    last_seen_at: now.toISOString(),
  };
}

// ═══════════════════════════════════════════════════════════════════════
// NETWORK
// ═══════════════════════════════════════════════════════════════════════

const HEADERS = { 'User-Agent': SIGNAL_USER_AGENT };

async function getOk(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const res = await fetchWithTimeout(url, { timeoutMs: 60_000, retries: 1, ...init, headers: { ...HEADERS, ...(init.headers ?? {}) } });
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  return res;
}

async function fetchSse(): Promise<ListingEntry[]> {
  const out: ListingEntry[] = [];
  for (const [type, market] of [['1', 'Main Board'], ['8', 'STAR Market']] as const) {
    const params = new URLSearchParams({
      STOCK_TYPE: type, REG_PROVINCE: '', CSRC_CODE: '', STOCK_CODE: '', sqlId: 'COMMON_SSE_CP_GPJCTPZ_GPLB_GP_L',
      COMPANY_STATUS: '2,4,5,7,8', type: 'inParams', isPagination: 'true', 'pageHelp.cacheSize': '1',
      'pageHelp.beginPage': '1', 'pageHelp.pageSize': '5000', 'pageHelp.pageNo': '1',
    });
    const res = await getOk(`${LISTING_SOURCES.SSE}?${params}`, { headers: { Referer: 'https://www.sse.com.cn/' } });
    out.push(...parseSseJson(await res.json(), market));
  }
  return out;
}

async function fetchDartCorpCodes(key: string): Promise<ListingEntry[]> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await (await getOk(`${DART_CORPCODE_URL}?crtfc_key=${encodeURIComponent(key)}`)).arrayBuffer());
  } catch (e) {
    throw new Error((e instanceof Error ? e.message : String(e)).split(key).join('***').split(encodeURIComponent(key)).join('***'));
  }
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes);
  } catch {
    // An error answer (bad key, quota) is a small XML/JSON body, not a zip; never echo the key.
    throw new Error(`DART corpCode: not a zip (${strFromU8(bytes.slice(0, 160)).replace(/\s+/g, ' ')})`);
  }
  const name = Object.keys(files).find(k => /corpcode\.xml$/i.test(k));
  if (!name) throw new Error('DART corpCode: CORPCODE.xml missing');
  return parseDartCorpCodeXml(strFromU8(files[name]));
}

const DART_MIN_INTERVAL_MS = 400;

/**
 * Confirm every DART-sourced KRX match is a listed company (company.json corp_cls Y/K/N) and
 * fill market and website. A filer that is not listed or does not answer is dropped. Returns
 * the kept matches; `checked` counts company.json calls.
 */
export interface DartConfirmOptions {
  max?: number;
  /** corp_code -> a company.json answer stored on a KRX listing seen in the last 30 days: no call needed. */
  prior?: Map<string, { market: string; website: string | null; nameEn: string | null }>;
  /** Epoch ms after which no new company.json call starts; the rest are deferred to the next run. */
  deadline?: number;
  now?: () => number;
}

export async function confirmDartListings(
  matches: ListingMatch[],
  key: string | undefined,
  opts: DartConfirmOptions | number = {},
): Promise<{ kept: ListingMatch[]; dropped: number; checked: number; reused: number; deferred: number; errors: string[] }> {
  const o: DartConfirmOptions = typeof opts === 'number' ? { max: opts } : opts;
  const max = o.max ?? 400;
  const now = o.now ?? Date.now;
  const out = { kept: [] as ListingMatch[], dropped: 0, checked: 0, reused: 0, deferred: 0, errors: [] as string[] };
  const byCorp = new Map<string, ReturnType<typeof parseDartCompanyJson>>();
  for (const m of matches) {
    const corp = m.entry.extra?.dart_corp_code;
    if (typeof corp !== 'string') { out.kept.push(m); continue; }
    if (!key) { out.dropped++; continue; }
    if (!byCorp.has(corp) && o.prior?.has(corp)) {
      // A listing confirmed in the last 30 days: the Nov 30 run spent ~290 s on 123 company.json calls.
      const p = o.prior.get(corp)!;
      byCorp.set(corp, { market: p.market, listedAt: null, website: p.website, nameEn: p.nameEn });
      out.reused++;
    }
    if (!byCorp.has(corp)) {
      if (o.deadline != null && now() >= o.deadline) { out.deferred++; continue; }
      if (out.checked >= max) { out.deferred++; continue; }
      out.checked++;
      await new Promise(r => setTimeout(r, DART_MIN_INTERVAL_MS));
      try {
        const res = await getOk(`${DART_COMPANY_URL}?crtfc_key=${encodeURIComponent(key)}&corp_code=${corp}`, { timeoutMs: 20_000 });
        byCorp.set(corp, parseDartCompanyJson(await res.json()));
      } catch (e) {
        byCorp.set(corp, null);
        if (out.errors.length < 5) out.errors.push(`DART company.json ${corp}: ${e instanceof Error ? e.message.split(key).join('***').split(encodeURIComponent(key)).join('***').slice(0, 120) : String(e)}`);
      }
    }
    const info = byCorp.get(corp);
    if (!info) { out.dropped++; continue; }
    out.kept.push({
      ...m,
      entry: { ...m.entry, market: info.market, website: info.website, nameEn: m.entry.nameEn ?? info.nameEn },
      evidence: `${m.evidence}; DART company.json corp_code ${corp}: ${info.market}`,
    });
  }
  return out;
}

export async function fetchListingSource(key: ListingSourceKey): Promise<ListingEntry[]> {
  switch (key) {
    case 'SSE': return fetchSse();
    case 'SZSE': return parseSzseRows(readXlsxRows(new Uint8Array(await (await getOk(LISTING_SOURCES.SZSE)).arrayBuffer())));
    case 'JPX': return parseJpxRows(readXlsxRows(new Uint8Array(await (await getOk(LISTING_SOURCES.JPX)).arrayBuffer())));
    case 'KRX': {
      const key = process.env.DART_API_KEY;
      if (!key) throw new Error('KRX needs DART_API_KEY (kind.krx.co.kr refuses cloud IPs and is not used)');
      return fetchDartCorpCodes(key);
    }
    case 'TWSE': return parseTwseJson(await (await getOk(LISTING_SOURCES.TWSE)).json());
    case 'TPEX': return parseTpexJson(await (await getOk(LISTING_SOURCES.TPEX)).json());
    case 'ASX': return parseAsxCsv(await (await getOk(LISTING_SOURCES.ASX)).text());
    case 'TSX': return parseTsxJson(await (await getOk(LISTING_SOURCES.TSX)).json(), 'TSX');
    case 'TSXV': return parseTsxJson(await (await getOk(LISTING_SOURCES.TSXV)).json(), 'TSXV');
    case 'EURONEXT': return parseEuronextCsv(await (await getOk(LISTING_SOURCES.EURONEXT, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'args%5BinitialLetter%5D=&iDisplayLength=20000&iDisplayStart=0',
    })).text());
    case 'FWB': return parseFwbSheets(readXlsxSheets(new Uint8Array(await (await getOk(LISTING_SOURCES.FWB)).arrayBuffer())));
    case 'SIX': return parseSixCsv(new TextDecoder('windows-1252').decode(await (await getOk(LISTING_SOURCES.SIX)).arrayBuffer()));
    case 'SEC': {
      const json = await secGetJson<unknown>(LISTING_SOURCES.SEC, 60_000);
      if (!json) throw new Error('SEC company_tickers_exchange.json missing');
      return parseSecTickersExchange(json);
    }
  }
}

/** Minimum entries a list must yield before its stale rows may be deleted (guards a half-broken fetch). */
export const MIN_LIST_SIZE: Record<ListingSourceKey, number> = {
  SSE: 1500, SZSE: 2000, JPX: 3000, KRX: 2000, TWSE: 800, TPEX: 600, ASX: 1500, TSX: 1000, TSXV: 1000, EURONEXT: 1000, SIX: 150, FWB: 300, SEC: 5000,
};

// ═══════════════════════════════════════════════════════════════════════
// RUNNER
// ═══════════════════════════════════════════════════════════════════════

export interface ListingsRunResult {
  sources: Record<string, { entries: number; matched: number; error?: string; skipped?: string }>;
  subjects: number;
  matches: number;
  companies: number;
  byMethod: Record<string, number>;
  ambiguousIssuers: number;
  written: number;
  deleted: number;
  errors: string[];
  sample: Array<{ company: string; exchange: string; ticker: string; listed: string; method: string }>;
  /** DART company.json confirmations of KRX matches (calls made, matches dropped as not listed). */
  dart?: { checked: number; dropped: number; reused: number; deferred: number };
}

/** company.json answers stored on KRX listings seen in the last `days` days, by DART corp_code. */
export async function loadDartConfirmations(supabase: SupabaseClient, now: Date, days = 30): Promise<Map<string, { market: string; website: string | null; nameEn: string | null }>> {
  const out = new Map<string, { market: string; website: string | null; nameEn: string | null }>();
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const { data, error } = await supabase.from('company_listings')
    .select('market, metadata').eq('exchange', 'KRX').in('market', Object.values(DART_CORP_CLS)).gte('last_seen_at', since).limit(5000);
  if (error) return out;
  for (const r of (data ?? []) as Array<{ market: string; metadata: Record<string, unknown> | null }>) {
    const corp = r.metadata?.dart_corp_code;
    if (typeof corp !== 'string' || !r.market) continue;
    const website = typeof r.metadata?.website === 'string' ? r.metadata.website : null;
    const nameEn = typeof r.metadata?.name_en === 'string' ? r.metadata.name_en : null;
    out.set(corp, { market: r.market, website, nameEn });
  }
  return out;
}

export async function runListings(supabase: SupabaseClient, opts: { dryRun?: boolean; only?: ListingSourceKey[]; now?: Date; timeBudgetMs?: number } = {}): Promise<ListingsRunResult> {
  const now = opts.now ?? new Date();
  const startedAt = Date.now();
  const r: ListingsRunResult = { sources: {}, subjects: 0, matches: 0, companies: 0, byMethod: {}, ambiguousIssuers: 0, written: 0, deleted: 0, errors: [], sample: [] };
  const keys = (opts.only?.length ? opts.only : (Object.keys(LISTING_SOURCES) as ListingSourceKey[]));
  const entries: ListingEntry[] = [];
  const healthy = new Set<ListingExchange>();
  for (const key of keys) {
    if (key === 'KRX' && !process.env.DART_API_KEY) {
      r.sources[key] = { entries: 0, matched: 0, skipped: 'DART_API_KEY not set; kind.krx.co.kr refuses cloud IPs and is not used' };
      continue;
    }
    try {
      const list = await fetchListingSource(key);
      entries.push(...list);
      r.sources[key] = { entries: list.length, matched: 0 };
      if (list.length >= MIN_LIST_SIZE[key]) for (const e of list) healthy.add(e.exchange);
      else r.errors.push(`${key}: only ${list.length} entries; stale rows kept`);
    } catch (e) {
      const msg = e instanceof Error ? e.message.slice(0, 200) : String(e);
      r.sources[key] = { entries: 0, matched: 0, error: msg };
      r.errors.push(`${key}: ${msg}`);
    }
  }

  const subjects = await loadMatchSubjects(supabase);
  r.subjects = subjects.length;
  const matched = matchListings(subjects, entries);
  const ambiguousIssuers = matched.ambiguousIssuers;
  const dartKey = process.env.DART_API_KEY;
  const needsDart = dartKey && matched.matches.some(m => typeof m.entry.extra?.dart_corp_code === 'string');
  const dart = await confirmDartListings(matched.matches, dartKey, {
    prior: needsDart ? await loadDartConfirmations(supabase, now) : undefined,
    deadline: opts.timeBudgetMs != null ? startedAt + opts.timeBudgetMs : undefined,
  });
  const matches = dart.kept;
  if (dart.checked || dart.dropped || dart.reused || dart.deferred) r.dart = { checked: dart.checked, dropped: dart.dropped, reused: dart.reused, deferred: dart.deferred };
  // Matches left unconfirmed for the next run must not cost the KRX rows they would have refreshed.
  if (dart.deferred > 0) {
    healthy.delete('KRX');
    r.errors.push(`KRX: ${dart.deferred} DART confirmations deferred to the next run (time budget); stale rows kept`);
  }
  r.errors.push(...dart.errors);
  r.matches = matches.length;
  r.ambiguousIssuers = ambiguousIssuers;
  r.companies = new Set(matches.map(m => m.companyId)).size;
  const byId = new Map(subjects.map(s => [s.id, s]));
  for (const m of matches) {
    r.byMethod[m.method] = (r.byMethod[m.method] ?? 0) + 1;
    const src = m.entry.cik ? 'SEC' : (Object.keys(LISTING_SOURCES) as ListingSourceKey[]).find(k => LISTING_SOURCES[k] === m.entry.sourceUrl) ?? m.entry.exchange;
    if (r.sources[src]) r.sources[src].matched++;
    if (r.sample.length < 40) r.sample.push({ company: byId.get(m.companyId)?.name ?? m.companyId, exchange: m.entry.exchange, ticker: m.entry.ticker, listed: entryLabel(m.entry), method: m.method });
  }
  if (opts.dryRun) return r;

  // A list without listing dates must not blank a date filled from another primary record
  // (listing-dates.ts, 207): rows without a date are upserted without the listed_at column.
  const all = matches.map(m => listingRow(m, now));
  const dated = all.filter(x => x.listed_at);
  const undated = all.filter(x => !x.listed_at).map(({ listed_at: _omit, ...rest }) => rest);
  for (const rows of [dated, undated] as Array<Array<Partial<ListingRow>>>) {
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await supabase.from('company_listings').upsert(rows.slice(i, i + 500), { onConflict: 'company_id,exchange,ticker' });
      if (error) { r.errors.push(`upsert: ${error.message}`); return r; }
      r.written += Math.min(500, rows.length - i);
    }
  }
  for (const ex of healthy) {
    const { count, error } = await supabase.from('company_listings').delete({ count: 'exact' })
      .in('source', ['exchange_list', 'sec_tickers']).eq('exchange', ex).lt('last_seen_at', now.toISOString());
    if (error) r.errors.push(`stale ${ex}: ${error.message}`);
    else r.deleted += count ?? 0;
  }
  return r;
}
