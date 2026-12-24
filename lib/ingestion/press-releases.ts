// Multi-Source Deal Intelligence Pipeline
// Ingests deal announcements from press release wires and biotech news RSS feeds
// Uses Claude AI to extract structured deal data (same pattern as SEC EDGAR)

import Anthropic from '@anthropic-ai/sdk';
import { withSpendGuard } from '@/lib/ai/spend-guard';
import { budgetModel, FULL_EXTRACTION_MODEL, LEAN_EXTRACTION_MODEL } from '@/lib/ai/budget';
import { noThinking, replyText } from '@/lib/ai/response-text';
import { prefilterDocument, screenTitle } from './deal-prefilter';
import { alreadyJudged, rememberVerdict, forgetVerdict, flushDocMemories } from './doc-memory';
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ExtractedDeal } from './sec-edgar';
import { ExtractionParseError, firstJsonObject } from './json-object';
import { fetchWithTimeout } from '../fetch-with-timeout';
import { validateExtractedDeal, extractAuditExcerpt, normalizeRoyaltyPct } from './deal-extraction-validator';
import { FunnelCounter } from './funnel';
import { insertCitedDeal } from './insert-deal';
import { readSyncCursor, writeSyncCursor } from '../radar/sync-cursor';

// === RSS Feed Sources ===
// Each source provides deal announcements that we filter and extract from.
//
// Every fetched item is ALSO persisted to `press_releases` (migration 109) so
// the licensing-intent detectors in lib/radar/signal-detection.ts have data.
//
// Backfill support, probed 2026-09-08 by requesting pages 1-3 of each feed:
//   wordpress  `?paged=N` returns older pages — Endpoints_News, Labiotech_EU, STAT_News.
//   (none)     GlobeNewswire (all subject feeds), PR_Newswire_*, Business_Wire,
//              BioSpace_Deals, BioPharma_Dive_Deals, FierceBiotech, FiercePharma (removed Dec 2026),
//              BioWorld_Deals, Reuters_Healthcare return the same page for any
//              ?page= value. GlobeNewswire's search archive
//              (/search/subject/25-Licensing%20Agreements?page=N) is a
//              client-rendered React app with no server-side item HTML, so a
//              24-month GlobeNewswire backfill needs the headless-browser runner
//              planned for the ex-US registries (gap register Phase 2 item 5).

/** Wire family stored in press_releases.source (CHECK constraint, migration 109). */
export type PressSourceFamily = 'globenewswire' | 'businesswire' | 'prnewswire' | 'company' | 'news' | 'other';

interface FeedSource {
  name: string;
  url: string;
  type: 'rss' | 'atom';
  dealKeywords: string[]; // Must contain at least one to be considered a potential deal
  family: PressSourceFamily;
  /** How older items can be fetched; undefined = feed does not page. */
  paging?: 'wordpress';
}

const FEED_SOURCES: FeedSource[] = [
  // === Tier 1: Dedicated Deals Feeds (highest signal, every item is a deal) ===
  {
    name: 'BioSpace_Deals',
    family: 'news',
    url: 'https://www.biospace.com/deals.rss',
    type: 'rss',
    dealKeywords: ['deal', 'license', 'collaboration', 'partnership', 'acquisition', 'acquire', 'merger', 'agreement', 'rights', 'option', 'milestone', 'royalt', 'upfront', 'billion', 'million'],
  },
  {
    name: 'BioPharma_Dive_Deals',
    family: 'news',
    url: 'https://www.biopharmadive.com/feeds/topic/deals/',
    type: 'rss',
    dealKeywords: ['deal', 'license', 'collaboration', 'partnership', 'acquisition', 'acquire', 'merger', 'agreement', 'rights', 'option', 'milestone', 'royalt', 'upfront', 'billion', 'million'],
  },

  // === Tier 2: Deal-Type Wire Feeds (high volume, filtered by deal category) ===
  {
    name: 'GlobeNewswire_Licensing',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/25-Licensing%20Agreements/feedTitle/GlobeNewswire%20-%20Licensing%20Agreements',
    type: 'rss',
    dealKeywords: ['pharma', 'biotech', 'therapeutic', 'clinical', 'drug', 'oncology', 'antibody', 'gene therapy', 'license', 'collaboration', 'fda', 'pipeline', 'biologic'],
  },
  // === Tier 2b: Company-issued releases by country (Sep 25 2026). These are the
  // issuer's own statement, not press coverage; the pipeline stores the release URL
  // as the citation. Added for ex-US coverage of deals that never touch EDGAR.
  {
    name: 'GlobeNewswire_Japan',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/country/Japan/feedTitle/GlobeNewswire%20-%20Japan',
    type: 'rss',
    dealKeywords: ['pharma', 'biotech', 'therapeutic', 'clinical', 'drug', 'oncology', 'antibody', 'gene therapy', 'license', 'licence', 'collaboration', 'co-development', 'out-licens', 'in-licens', 'exclusive rights', 'milestone', 'upfront', 'royalt', 'biologic', 'cell therapy', 'vaccine'],
  },
  {
    name: 'GlobeNewswire_China',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/country/China/feedTitle/GlobeNewswire%20-%20China',
    type: 'rss',
    dealKeywords: ['pharma', 'biotech', 'therapeutic', 'clinical', 'drug', 'oncology', 'antibody', 'gene therapy', 'license', 'licence', 'collaboration', 'co-development', 'out-licens', 'in-licens', 'exclusive rights', 'milestone', 'upfront', 'royalt', 'biologic', 'cell therapy', 'vaccine'],
  },
  {
    name: 'GlobeNewswire_Korea',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/country/Korea%2C%20Republic%20of/feedTitle/GlobeNewswire%20-%20Korea',
    type: 'rss',
    dealKeywords: ['pharma', 'biotech', 'therapeutic', 'clinical', 'drug', 'oncology', 'antibody', 'gene therapy', 'license', 'licence', 'collaboration', 'co-development', 'out-licens', 'in-licens', 'exclusive rights', 'milestone', 'upfront', 'royalt', 'biologic', 'cell therapy', 'vaccine'],
  },
  {
    name: 'PR_Newswire_APAC',
    family: 'prnewswire',
    url: 'https://www.prnewswire.com/apac/rss/news-releases-list.rss',
    type: 'rss',
    dealKeywords: ['pharma', 'biotech', 'therapeutic', 'clinical', 'drug', 'oncology', 'antibody', 'gene therapy', 'license', 'licence', 'collaboration', 'co-development', 'out-licens', 'in-licens', 'exclusive rights', 'milestone', 'upfront', 'royalt', 'biologic', 'cell therapy', 'vaccine'],
  },
  {
    name: 'GlobeNewswire_MA',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/27-Mergers%20And%20Acquisitions/feedTitle/GlobeNewswire%20-%20Mergers%20And%20Acquisitions',
    type: 'rss',
    dealKeywords: ['pharma', 'biotech', 'therapeutic', 'clinical', 'drug', 'oncology', 'antibody', 'gene therapy', 'pipeline', 'biologic', 'pharmaceutical'],
  },
  {
    name: 'GlobeNewswire_Partnerships',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/29-Partnerships/feedTitle/GlobeNewswire%20-%20Partnerships',
    type: 'rss',
    dealKeywords: ['pharma', 'biotech', 'therapeutic', 'clinical', 'drug', 'oncology', 'antibody', 'gene therapy', 'license', 'collaboration', 'fda', 'pipeline', 'biologic'],
  },
  {
    name: 'PR_Newswire_Biotech',
    family: 'prnewswire',
    url: 'https://www.prnewswire.com/rss/health-latest-news/biotechnology-list.rss',
    type: 'rss',
    dealKeywords: ['license agreement', 'collaboration agreement', 'exclusive license', 'acquisition', 'deal', 'partnership', 'co-develop', 'option agreement', 'milestone', 'royalt'],
  },
  {
    name: 'PR_Newswire_Pharma',
    family: 'prnewswire',
    url: 'https://www.prnewswire.com/rss/health-latest-news/pharmaceuticals-list.rss',
    type: 'rss',
    dealKeywords: ['license agreement', 'collaboration agreement', 'exclusive license', 'acquisition', 'deal', 'partnership', 'co-develop', 'option agreement', 'milestone', 'royalt'],
  },
  // === Tier 2c (Dec 1 2026): GlobeNewswire moved its feeds to rss.globenewswire.com; the old
  // www.globenewswire.com/RssFeed paths have answered 403 since Oct 8-9 2026, so Licensing,
  // Partnerships, M&A, China and Japan stored nothing for seven weeks (URLs above now point at
  // the rss host). Release pages on www still answer 403, so GlobeNewswire items fall back to the
  // RSS description. These PR Newswire subject feeds add the same issuer-release categories as a
  // second wire and answer the research UA directly. All-industry feeds use the pharma keyword set.
  {
    name: 'PR_Newswire_MA',
    family: 'prnewswire',
    url: 'https://www.prnewswire.com/rss/financial-services-latest-news/acquisitions-mergers-and-takeovers-list.rss',
    type: 'rss',
    dealKeywords: ['pharma', 'biotech', 'therapeutic', 'clinical', 'drug', 'oncology', 'antibody', 'gene therapy', 'pipeline', 'biologic', 'pharmaceutical', 'cell therapy', 'vaccine'],
  },
  {
    name: 'PR_Newswire_Contracts',
    family: 'prnewswire',
    url: 'https://www.prnewswire.com/rss/financial-services-latest-news/contracts-list.rss',
    type: 'rss',
    dealKeywords: ['pharma', 'biotech', 'therapeutic', 'clinical', 'drug', 'oncology', 'antibody', 'gene therapy', 'pipeline', 'biologic', 'pharmaceutical', 'cell therapy', 'vaccine'],
  },
  {
    name: 'PR_Newswire_MedicalPharma',
    family: 'prnewswire',
    url: 'https://www.prnewswire.com/rss/health-latest-news/medical-pharmaceuticals-list.rss',
    type: 'rss',
    dealKeywords: ['license agreement', 'collaboration agreement', 'exclusive license', 'acquisition', 'deal', 'partnership', 'co-develop', 'option agreement', 'milestone', 'royalt'],
  },
  {
    name: 'PR_Newswire_Health',
    family: 'prnewswire',
    url: 'https://www.prnewswire.com/rss/health-latest-news/health-latest-news-list.rss',
    type: 'rss',
    dealKeywords: ['license agreement', 'collaboration agreement', 'exclusive license', 'acquisition', 'deal', 'partnership', 'co-develop', 'option agreement', 'milestone', 'royalt'],
  },
  {
    name: 'PR_Newswire_UK',
    family: 'prnewswire',
    url: 'https://www.prnewswire.co.uk/rss/news-releases-list.rss',
    type: 'rss',
    dealKeywords: ['pharma', 'biotech', 'therapeutic', 'clinical', 'drug', 'oncology', 'antibody', 'gene therapy', 'license', 'licence', 'collaboration', 'co-development', 'out-licens', 'in-licens', 'exclusive rights', 'milestone', 'upfront', 'royalt', 'biologic', 'cell therapy', 'vaccine'],
  },

  // === Tier 3: Industry News Feeds (need keyword filtering for deals) ===
  // FierceBiotech (fiercebiotech.com/rss/xml) and Endpoints News (endpoints.news/feed/) answer 403
  // to our declared research User-Agent; until Dec 2 2026 they were read by retrying with a browser
  // User-Agent, which the sourcing rules forbid (a block is a block). Dropped; BioPharma Dive, BioSpace,
  // BioWorld and STAT cover the same deals, and trade press is only a lead for the issuer's release.
  // FiercePharma (fiercepharma.com/rss/xml) has answered a Cloudflare challenge (403) since
  // Sep 17 2026; nothing stored after that. Replaced Dec 1 2026 by BioPharma Dive's full
  // news feed (same pharma-industry beat; the Deals topic feed above is a narrow subset).
  {
    name: 'BioPharma_Dive_News',
    family: 'news',
    url: 'https://www.biopharmadive.com/feeds/news/',
    type: 'rss',
    dealKeywords: ['deal', 'license', 'collaboration', 'partnership', 'acquisition', 'acquire', 'merger', 'agreement', 'rights', 'option', 'milestone', 'royalt', 'upfront', 'co-develop', 'co-promote'],
  },
  {
    name: 'BioWorld_Deals',
    family: 'news',
    url: 'https://www.bioworld.com/rss/14',
    type: 'rss',
    dealKeywords: ['deal', 'license', 'collaboration', 'partnership', 'acquisition', 'merger', 'agreement'],
  },

  // === Tier 4: Additional Industry Publications & Press Wires ===
  {
    name: 'STAT_News',
    family: 'news',
    paging: 'wordpress',
    url: 'https://www.statnews.com/feed/',
    type: 'rss',
    dealKeywords: ['deal', 'license', 'collaboration', 'partnership', 'acquisition', 'acquire', 'merger', 'agreement', 'upfront', 'milestone', 'billion', 'million', 'buyout'],
  },
  // Business Wire: the feed read here until Dec 2 2026 (rss=G1QFDERJXkJeGVtSWg==) was "Consumer: Seniors
  // News", ~2 items a day and no biopharma deals, and feed.businesswire.com/robots.txt disallows /rss/ for
  // every crawler but two named partners (www.businesswire.com answers 403). No compliant Business Wire
  // feed exists, so none is read. Business Wire releases reach us as the issuer's SEC 8-K/6-K exhibit
  // (EDGAR realtime, and lib/ingestion/primary-lookup.ts for trade-press leads).
  {
    name: 'Labiotech_EU',
    family: 'news',
    paging: 'wordpress',
    url: 'https://www.labiotech.eu/feed/',
    type: 'rss',
    dealKeywords: ['deal', 'license', 'collaboration', 'partnership', 'acquisition', 'acquire', 'merger', 'agreement', 'upfront', 'milestone', 'billion', 'million'],
  },
  // Dec 1 2026: trade press that answers the research UA directly (probed with fresh items).
  {
    name: 'PharmaTimes',
    family: 'news',
    url: 'https://www.pharmatimes.com/rss',
    type: 'rss',
    dealKeywords: ['deal', 'license', 'collaboration', 'partnership', 'acquisition', 'acquire', 'merger', 'agreement', 'rights', 'option', 'milestone', 'royalt', 'upfront', 'co-develop', 'co-promote'],
  },
  {
    name: 'GEN_News',
    family: 'news',
    url: 'https://www.genengnews.com/feed/',
    type: 'rss',
    dealKeywords: ['deal', 'license', 'collaboration', 'partnership', 'acquisition', 'acquire', 'merger', 'agreement', 'rights', 'option', 'milestone', 'royalt', 'upfront', 'co-develop', 'co-promote'],
  },
  {
    // English-language Korean biopharma coverage: out-licensing deals by Korean companies
    // (Daewoong, Hanmi, ABL Bio, Alteogen ...) that rarely reach US wires.
    name: 'Korea_Biomedical_Review',
    family: 'news',
    url: 'https://www.koreabiomed.com/rss/allArticle.xml',
    type: 'rss',
    dealKeywords: ['license', 'licensing', 'technology transfer', 'out-licens', 'collaboration', 'partnership', 'acquisition', 'acquire', 'merger', 'agreement', 'milestone', 'upfront', 'royalt', 'rights'],
  },

  // === Tier 5: TA-Specific GlobeNewswire Feeds (diversify away from oncology) ===
  {
    name: 'GlobeNewswire_Cardiology',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/25-Licensing%20Agreements/industry/5001-Cardiology/feedTitle/GlobeNewswire',
    type: 'rss',
    dealKeywords: ['cardiovascular', 'cardiac', 'heart', 'cardiomyopathy', 'hypertension', 'thrombosis', 'license', 'collaboration', 'deal', 'agreement', 'milestone'],
  },
  {
    name: 'GlobeNewswire_Neurology',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/25-Licensing%20Agreements/industry/5006-Neurology/feedTitle/GlobeNewswire',
    type: 'rss',
    dealKeywords: ['neurology', 'cns', 'alzheimer', 'parkinson', 'epilepsy', 'migraine', 'neurodegenerat', 'license', 'collaboration', 'deal', 'agreement', 'milestone'],
  },
  {
    name: 'GlobeNewswire_Immunology',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/25-Licensing%20Agreements/industry/5004-Immunology/feedTitle/GlobeNewswire',
    type: 'rss',
    dealKeywords: ['autoimmune', 'immunology', 'rheumatoid', 'lupus', 'psoriasis', 'inflammatory', 'license', 'collaboration', 'deal', 'agreement', 'milestone'],
  },
  {
    name: 'GlobeNewswire_InfectiousDisease',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/25-Licensing%20Agreements/industry/5005-Infectious%20Disease/feedTitle/GlobeNewswire',
    type: 'rss',
    dealKeywords: ['infectious', 'antibiotic', 'antiviral', 'vaccine', 'hiv', 'hepatitis', 'rsv', 'license', 'collaboration', 'deal', 'agreement', 'milestone'],
  },
  {
    name: 'GlobeNewswire_RareDisease',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/25-Licensing%20Agreements/industry/5009-Rare%20Disease/feedTitle/GlobeNewswire',
    type: 'rss',
    dealKeywords: ['rare disease', 'orphan', 'gene therapy', 'enzyme replacement', 'cystic fibrosis', 'sma', 'muscular dystrophy', 'license', 'collaboration', 'deal', 'agreement'],
  },
  {
    name: 'GlobeNewswire_Metabolic',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/25-Licensing%20Agreements/industry/5003-Endocrinology/feedTitle/GlobeNewswire',
    type: 'rss',
    dealKeywords: ['metabolic', 'diabetes', 'obesity', 'nash', 'mash', 'glp-1', 'insulin', 'dyslipidemia', 'license', 'collaboration', 'deal', 'agreement', 'milestone'],
  },
  {
    name: 'GlobeNewswire_Ophthalmology',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/25-Licensing%20Agreements/industry/5007-Ophthalmology/feedTitle/GlobeNewswire',
    type: 'rss',
    dealKeywords: ['ophthalmology', 'retinal', 'macular', 'glaucoma', 'ocular', 'eye', 'license', 'collaboration', 'deal', 'agreement', 'milestone'],
  },
  {
    name: 'GlobeNewswire_Dermatology',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/25-Licensing%20Agreements/industry/5002-Dermatology/feedTitle/GlobeNewswire',
    type: 'rss',
    dealKeywords: ['dermatology', 'psoriasis', 'eczema', 'acne', 'skin', 'atopic', 'license', 'collaboration', 'deal', 'agreement', 'milestone'],
  },
  {
    name: 'GlobeNewswire_Respiratory',
    family: 'globenewswire',
    url: 'https://rss.globenewswire.com/RssFeed/subjectcode/25-Licensing%20Agreements/industry/5008-Respiratory/feedTitle/GlobeNewswire',
    type: 'rss',
    dealKeywords: ['respiratory', 'asthma', 'copd', 'pulmonary', 'cough', 'ipf', 'license', 'collaboration', 'deal', 'agreement', 'milestone'],
  },
];

export interface RSSItem {
  title: string;
  link: string;
  description: string;
  pubDate: string;
  source: string;
  guid: string;
}

// === RSS Parsing ===

/**
 * Every request carries our declared research User-Agent and nothing else. Dec 2 2026: the browser
 * User-Agent retry on 401/403/406 is gone; a publisher that blocks the declared agent is not read
 * (sourcing rule). Article pages that block us (GlobeNewswire, BioWorld) fall back to the feed's own
 * summary text, which the extractor gates at the higher confidence floor.
 */
export const RESEARCH_UA = 'Ambrosia Ventures Deal Intelligence research@ambrosiaventures.co';

async function fetchDeclared(url: string, accept: string, timeoutMs: number): Promise<Response> {
  return fetchWithTimeout(url, { timeoutMs, retries: 1, headers: { 'User-Agent': RESEARCH_UA, Accept: accept } });
}

export async function fetchRSSFeed(source: FeedSource): Promise<RSSItem[]> {
  try {
    const response = await fetchDeclared(source.url, 'application/rss+xml, application/xml, text/xml', 15_000);
    if (!response.ok) {
      console.warn(`[press-releases] ${source.name}: HTTP ${response.status}`);
      return [];
    }

    const xml = await response.text();
    return parseRSSItems(xml, source.name);
  } catch (error) {
    console.warn(`[press-releases] ${source.name} fetch error:`, error);
    return [];
  }
}

function parseRSSItems(xml: string, sourceName: string): RSSItem[] {
  const items: RSSItem[] = [];

  // Simple XML parser for RSS items
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;

  while ((match = itemRegex.exec(xml)) !== null) {
    const itemXml = match[1];

    const title = extractTag(itemXml, 'title');
    const link = extractTag(itemXml, 'link');
    const description = extractTag(itemXml, 'description');
    const pubDate = extractTag(itemXml, 'pubDate');
    const guid = extractTag(itemXml, 'guid') || link;

    if (title) {
      items.push({
        title: stripHtml(title),
        link: link || '',
        description: stripHtml(description || ''),
        pubDate: pubDate || '',
        source: sourceName,
        guid: guid || '',
      });
    }
  }

  return items;
}

function extractTag(xml: string, tag: string): string {
  // Handle CDATA sections
  const cdataRegex = new RegExp(`<${tag}[^>]*>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tag}>`, 'i');
  const cdataMatch = xml.match(cdataRegex);
  if (cdataMatch) return cdataMatch[1].trim();

  // Handle regular tags
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
  const match = xml.match(regex);
  return match ? match[1].trim() : '';
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// === Press-release classification (keyword classifier) ===

export type PressCategory =
  | 'licensing' | 'm&a' | 'financing' | 'clinical' | 'regulatory'
  | 'executive_hire' | 'conference' | 'layoffs' | 'strategic_review';

export const PRESS_CATEGORIES: readonly PressCategory[] = [
  'licensing', 'm&a', 'financing', 'clinical', 'regulatory', 'executive_hire', 'conference', 'layoffs', 'strategic_review',
];

const CATEGORY_RULES: Record<PressCategory, RegExp> = {
  licensing: /\b(licens(?:e|es|ed|ing)|in-licens\w*|out-licens\w*|collaboration|co-develop\w*|option agreement|exclusive rights|worldwide rights|global rights|commerciali[sz]ation rights|partnership agreement|strategic partnership|partner(?:s|ed)? with|co-promot\w*|royalty agreement)\b/i,
  'm&a': /\b(acqui(?:re|res|red|ring|sition)|merger|merges?|merged|buyout|takeover|to be acquired|tender offer|definitive (?:merger )?agreement to acquire|business combination)\b/i,
  financing: /\b(financing|raises|raised|series [a-e]\b|seed (?:round|financing)|ipo|initial public offering|public offering|private placement|pipe financing|convertible notes?|debt facility|loan agreement|term loan|royalty financing|credit facility|closes (?:its )?(?:oversubscribed )?(?:\$[\d.,]+ ?(?:million|billion|m|b) )?(?:round|offering|financing)|\$[\d.,]+ ?(?:million|billion|m|b) (?:financing|round|offering|investment))\b/i,
  clinical: /\b(phase [1-4](?:[ab/]\w*)?|phase i{1,3}v?\b|topline|top-line|primary endpoint|first patient|last patient|dosed|enrol(?:l|ls|led|ment)|clinical trial|clinical study|interim (?:data|results|analysis)|data readout|clinical data|pivotal|study results|proof[- ]of[- ]concept)\b/i,
  regulatory: /\b(fda|ema|mhra|pmda|nmpa|chmp|approval|approves|approved|breakthrough therapy|fast track|orphan drug|priority review|accelerated approval|rmat|prime designation|nda|bla|maa|ind (?:clearance|application|filing)|ind-enabling|complete response letter|crl|pdufa|marketing authori[sz]ation|regulatory (?:submission|filing|approval))\b/i,
  executive_hire: /\b(appoints|appointed|appointment of|joins .{0,50}\bas\b|hires|hired|promotes|promoted|names .{0,60}\b(?:as|to)\b .{0,20}(?:chief|ceo|cfo|cmo|cso|coo|cbo|president|vp|vice president|head of|board)|chief (?:executive|medical|scientific|business|financial|operating|commercial|development) officer|to (?:its )?board of directors|new (?:ceo|cfo|cmo|cso|coo|cbo))\b/i,
  conference: /\b(conference|congress|symposium|annual meeting|poster(?:s| presentation)?|oral presentation|late-breaking|abstracts?|to present|will present|presents? (?:new |updated |positive )?(?:data|results|at)|fireside chat|investor day|r&d day|asco|aacr|esmo|ash annual|sitc|jpm|j\.p\. morgan|bio international|bio-europe|healthcare conference)\b/i,
  layoffs: /\b(layoffs?|workforce reduction|reduction in (?:its )?(?:workforce|force)|reduc(?:e|es|ed|ing) (?:its )?(?:workforce|headcount)|restructuring|cost[- ]reduction|cost[- ]cutting|wind(?:ing)? down|cease operations|discontinu(?:e|es|ed|ing) (?:its |the )?(?:program|development|clinical))\b/i,
  strategic_review: /\b(strategic alternatives?|strategic review|strategic options?|exploring alternatives|evaluating strategic|special committee|sale process|reverse merger|going concern|maximi[sz]e (?:shareholder|stockholder) value|review of strategic)\b/i,
};

/** Categories (fixed order) whose keyword rule matches the title or summary. */
export function classifyPressRelease(title: string, description: string = ''): PressCategory[] {
  const text = `${title || ''} ${description || ''}`.replace(/\s+/g, ' ');
  return PRESS_CATEGORIES.filter(cat => CATEGORY_RULES[cat].test(text));
}

// === Company mention resolution ===
// companies_mentioned must hold canonical companies.name values because
// lib/radar/signal-detection.ts filters with .overlaps('companies_mentioned', [company.name]).

export interface CompanyMentionEntry {
  /** lower-case text pattern */
  pattern: string;
  regex: RegExp;
  name: string;
  id: string;
}

export interface CompanyMentionIndex {
  entries: CompanyMentionEntry[];
}

const MENTION_LEGAL_SUFFIX_RE =
  /[,\s]+(inc\.?|incorporated|corp\.?|corporation|ltd\.?|limited|plc|llc|lp|co\.?|company|ag|sa|s\.a\.?|nv|n\.v\.?|se|gmbh|a\/s|ab|oy|kk|pty|holdings?)\s*$/i;

/** Words that, on their own, never identify a company. */
const GENERIC_NAME_WORDS = new Set([
  'bio', 'pharma', 'pharmaceutical', 'pharmaceuticals', 'therapeutics', 'therapeutic', 'biotech', 'biotechnology',
  'biosciences', 'bioscience', 'sciences', 'science', 'global', 'health', 'healthcare', 'medical', 'medicine', 'medicines',
  'life', 'group', 'international', 'national', 'american', 'european', 'china', 'chinese', 'japan', 'korea', 'first',
  'new', 'one', 'united', 'general', 'advanced', 'precision', 'cell', 'gene', 'immune', 'oncology', 'vaccine', 'vaccines',
  'molecular', 'clinical', 'research', 'capital', 'partners', 'ventures', 'holdings', 'technologies', 'technology',
  'systems', 'solutions', 'labs', 'laboratories', 'the', 'and', 'of', 'for', 'company', 'inc', 'corp', 'ltd',
  'genetics', 'genomics', 'diagnostics', 'devices', 'discovery', 'innovations', 'innovation', 'biologics', 'biopharma',
]);

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionPattern(raw: string): string | null {
  if (!raw) return null;
  let s = raw.replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) s = s.replace(MENTION_LEGAL_SUFFIX_RE, '');
  s = s.toLowerCase().replace(/[.,]+$/, '').trim();
  if (s.length < 4 || !/[a-z]/.test(s)) return null;
  const words = s.split(/[^a-z0-9&]+/).filter(Boolean);
  if (words.length === 0 || words.every(w => GENERIC_NAME_WORDS.has(w))) return null;
  return s;
}

export function buildCompanyMentionIndex(
  rows: { id: string; name: string; name_variations?: string[] | null }[],
): CompanyMentionIndex {
  const seen = new Set<string>();
  const entries: CompanyMentionEntry[] = [];
  for (const row of rows) {
    if (!row?.name) continue;
    for (const raw of [row.name, ...(row.name_variations ?? [])]) {
      const pattern = mentionPattern(raw);
      if (!pattern || seen.has(pattern)) continue;
      seen.add(pattern);
      entries.push({
        pattern,
        regex: new RegExp(`(^|[^a-z0-9])${escapeRegExp(pattern)}([^a-z0-9]|$)`, 'i'),
        name: row.name,
        id: row.id,
      });
    }
  }
  // Longest patterns first so 'merck kgaa' is tested before 'merck'
  entries.sort((a, b) => b.pattern.length - a.pattern.length);
  return { entries };
}

/** Canonical company names (+ ids, same order) mentioned in the text. */
export function resolveCompanyMentions(text: string, index: CompanyMentionIndex): { names: string[]; ids: string[] } {
  const lower = (text || '').toLowerCase();
  const names: string[] = [];
  const ids: string[] = [];
  const seenIds = new Set<string>();
  if (!lower) return { names, ids };
  for (const entry of index.entries) {
    if (seenIds.has(entry.id)) continue;
    if (!lower.includes(entry.pattern)) continue;
    if (!entry.regex.test(lower)) continue;
    seenIds.add(entry.id);
    names.push(entry.name);
    ids.push(entry.id);
  }
  return { names, ids };
}

/** One paged query over companies(id, name, name_variations). */
export async function loadCompanyMentionIndex(supabase: SupabaseClient): Promise<CompanyMentionIndex> {
  const rows: { id: string; name: string; name_variations: string[] | null }[] = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('companies')
      .select('id, name, name_variations')
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`companies read failed: ${error.message}`);
    rows.push(...((data ?? []) as typeof rows));
    if (!data || data.length < PAGE) break;
  }
  return buildCompanyMentionIndex(rows);
}

// === Persistence into press_releases ===

export interface PressReleaseRow {
  source: PressSourceFamily;
  feed: string;
  source_url: string;
  source_id: string | null;
  headline: string;
  body_text: string | null;
  published_at: string;
  companies_mentioned: string[];
  company_ids: string[];
  categories: PressCategory[];
  is_deal_announcement: boolean;
  raw: Record<string, unknown>;
  content_hash: string;
}

export function pressContentHash(source: string, title: string, pubDate: string): string {
  return createHash('sha1').update(`${source}|${(title || '').trim().toLowerCase()}|${pubDate || ''}`).digest('hex');
}

function parsePubDate(raw: string, fallback: Date): string {
  if (raw) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return fallback.toISOString();
}

/** Build the press_releases row for one RSS item. Pure. */
export function pressItemToRow(
  item: RSSItem,
  source: Pick<FeedSource, 'name' | 'family'>,
  index: CompanyMentionIndex,
  opts: { page?: number; now?: Date } = {},
): PressReleaseRow {
  const hash = pressContentHash(source.name, item.title, item.pubDate);
  const categories = classifyPressRelease(item.title, item.description);
  const mentions = resolveCompanyMentions(`${item.title} ${item.description}`, index);
  const link = (item.link || '').trim();
  return {
    source: source.family,
    feed: source.name,
    source_url: /^https?:\/\//i.test(link) ? link : `urn:press:${hash}`,
    source_id: item.guid || null,
    headline: (item.title || '').slice(0, 500),
    body_text: item.description ? item.description.slice(0, 8000) : null,
    published_at: parsePubDate(item.pubDate, opts.now ?? new Date()),
    companies_mentioned: mentions.names,
    company_ids: mentions.ids,
    categories,
    is_deal_announcement: categories.includes('licensing') || categories.includes('m&a'),
    raw: { title: item.title, link: item.link, guid: item.guid, pubDate: item.pubDate, feed: source.name, ...(opts.page ? { page: opts.page } : {}) },
    content_hash: hash,
  };
}

const PERSIST_CHUNK = 100;

/**
 * Upsert rows on source_url (unique index, migration 109). Never throws; the
 * deal-extraction path must keep running when persistence fails.
 */
export async function persistPressItems(
  supabase: SupabaseClient,
  rows: PressReleaseRow[],
): Promise<{ upserted: number; errors: string[] }> {
  const byUrl = new Map<string, PressReleaseRow>();
  for (const r of rows) if (!byUrl.has(r.source_url)) byUrl.set(r.source_url, r);
  const unique = [...byUrl.values()];
  let upserted = 0;
  const errors: string[] = [];
  for (let i = 0; i < unique.length; i += PERSIST_CHUNK) {
    const slice = unique.slice(i, i + PERSIST_CHUNK);
    try {
      const { error } = await supabase
        .from('press_releases')
        .upsert(slice, { onConflict: 'source_url', ignoreDuplicates: false });
      if (error) errors.push(`press_releases upsert failed (${slice[0]?.feed}): ${error.message}`);
      else upserted += slice.length;
    } catch (err) {
      errors.push(`press_releases upsert threw (${slice[0]?.feed}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { upserted, errors };
}

/** Link a persisted press release to the deal extracted from it. Never throws. */
async function linkPressReleaseToDeal(supabase: SupabaseClient, sourceUrl: string, dealId: string): Promise<void> {
  try {
    await supabase
      .from('press_releases')
      .update({ deal_id: dealId, is_deal_announcement: true, processed: true })
      .eq('source_url', sourceUrl);
  } catch { /* additive only */ }
}

// === Deal Filtering ===

function isPotentialDeal(item: RSSItem, keywords: string[]): boolean {
  const text = `${item.title} ${item.description}`.toLowerCase();

  // Must contain at least one deal keyword
  return keywords.some(kw => text.includes(kw.toLowerCase()));
}

// === Full Article Fetching ===

export async function fetchArticleContent(url: string): Promise<string> {
  try {
    const response = await fetchDeclared(url, 'text/html', 15_000);
    if (!response.ok) return '';

    const html = await response.text();

    // Extract text content
    const text = html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
      .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
      .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#\d+;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    // Return first 15000 chars to manage token usage
    return text.substring(0, 15000);
  } catch {
    return '';
  }
}

// === Deal Extraction (reuses SEC EDGAR pattern) ===

/**
 * Newswire extraction model. Nov 23 2026: follows the lean-mode rule the filing extractor
 * has followed since Oct 29 (Opus 4.6 -> Sonnet 5, about a third of the cost per call);
 * every row is still checked against its primary document on Opus before it counts.
 * PRESS_EXTRACTION_MODEL overrides.
 */
export const PRESS_EXTRACTION_MODEL = budgetModel(process.env.PRESS_EXTRACTION_MODEL, FULL_EXTRACTION_MODEL, LEAN_EXTRACTION_MODEL);

export async function extractDealFromArticle(
  title: string,
  content: string,
  source: string,
  anthropicApiKey: string,
  /** Spend label: 'press-releases' (live feeds, reserved core budget) or 'wire-archive' (historical walk, bulk). */
  spendSource: 'press-releases' | 'press-backlog' | 'wire-archive' = 'press-releases',
): Promise<ExtractedDeal | null> {
  const anthropic = new Anthropic(withSpendGuard(spendSource, { apiKey: anthropicApiKey }));

  const systemPrompt = `You are an expert biopharma deal analyst extracting licensing, collaboration and M&A deal information from press releases and news articles. You extract deal terms at the depth a BD professional needs for benchmarking and term sheet structuring.

Your task is to identify and extract structured deal data. Be precise and conservative:
- Only extract information that is explicitly stated
- Use null for fields that are not clearly disclosed
- Financial values should be in USD (convert millions/billions to full numbers)
- Royalty percentages should be decimals (e.g., 0.15 for 15%)
- Be especially careful with party roles: licensor grants rights, licensee receives rights

MODALITY VALUES: small_molecule, antibody, adc, bispecific, car_t, cell_therapy, gene_therapy, mrna, radiopharm, peptide, oligonucleotide, vaccine, other
INDICATION CATEGORIES: solid_tumor, hematological, autoimmune, cns, cardiovascular, infectious, metabolic, rare_disease, respiratory, dermatology, ophthalmology, other
PHASE VALUES: discovery, preclinical, phase_1, phase_2, phase_3, approved, unknown
TERRITORY VALUES: global, us, ex_us, us_eu, us_eu_japan, china, japan, asia_pacific, europe, regional, other
DEAL TYPE VALUES: license, option, collaboration, acquisition, co_development, co_promotion, other
EXCLUSIVITY VALUES: exclusive, co_exclusive, non_exclusive, unknown
REGULATORY DESIGNATIONS: breakthrough, fast_track, orphan, priority_review, rmat, prime, accelerated

MILESTONE EXTRACTION: Extract individual milestones when disclosed. Classify as development (IND, Phase starts), regulatory (filing, approval), commercial (revenue-based), or sales (net sales thresholds).
DEAL STRUCTURE: Look for opt-in/opt-out provisions, profit-sharing vs royalty, cost-sharing ratios, research funding, rights retained by licensor, sublicense rights, contract duration, companion diagnostic rights.`;

  const userPrompt = `Extract the biopharma deal from this article. Return ONLY valid JSON.

A deal is any agreement between two named parties over a drug, biologic, platform or program: a licence, option, collaboration, co-development or co-promotion, an asset purchase, or an acquisition or merger of a biopharma company. Deals whose financial terms are not disclosed still count: return them with null money fields.
For an acquisition or merger: "licensor" is the company or asset being acquired (the target), "licensee" is the acquirer, deal_type is "acquisition", upfront_usd is the consideration payable at closing (cash and stock, the stated equity or transaction value), milestones_total_usd is contingent consideration (CVRs, earn-outs), total_deal_value_usd is upfront plus contingent. Name the target's lead asset(s) in asset_name when stated, else the company name.

If this is NOT a biopharma deal (financing round, earnings, clinical data, personnel, a financial investor buying shares without rights), return: {"is_deal": false, "reason": "brief explanation"}

If it IS a deal, return:
{
  "licensor": "company name granting rights",
  "licensee": "company name receiving rights",
  "asset_name": "drug/compound name or code, or null",
  "asset_description": "brief description, or null",
  "modality": "one of the modality values",
  "indication_category": "one of the indication categories, or null",
  "indication_specific": "specific disease, or null",
  "target": "molecular target, or null",
  "mechanism_of_action": "brief MOA, or null",
  "phase_at_signing": "one of the phase values",
  "territory": "one of the territory values, or null",
  "territories_included": ["array", "of", "territories"],
  "exclusivity": "one of the exclusivity values",
  "deal_type": "one of the deal type values",
  "upfront_usd": number or null,
  "milestones_total_usd": number or null,
  "milestones_development_usd": number or null,
  "milestones_regulatory_usd": number or null,
  "milestones_commercial_usd": number or null,
  "royalty_low_pct": whole percent number or null (e.g., 10 for 10%, never 0.10),
  "royalty_high_pct": whole percent number or null (e.g., 20 for 20%, never 0.20),
  "total_deal_value_usd": number or null,
  "equity_investment_usd": number or null,
  "includes_manufacturing": boolean,
  "includes_co_development": boolean,
  "includes_co_promotion": boolean,
  "option_exercise_fee": number or null,
  "milestone_details": [{"description": "milestone name", "amount_usd": number, "type": "development|regulatory|commercial|sales"}] or null,
  "sales_milestones": [{"threshold_usd": number, "payment_usd": number}] or null,
  "research_funding_usd": number or null,
  "profit_share_pct": decimal or null,
  "cost_share_ratio": decimal or null,
  "opt_in_rights": "opt-in/opt-out provision description, or null",
  "opt_in_stage": "phase for opt-in, or null",
  "regulatory_designations": ["array of designations"],
  "term_years": number or null,
  "sublicense_rights": boolean or null,
  "rights_retained": "what licensor retains, or null",
  "indications_licensed": number or null,
  "includes_diagnostics": boolean,
  "confidence_score": 0-100,
  "extraction_notes": "any caveats"
}

Title: ${title}
Source: ${source}

Article text:
${content}`;

  try {
    const response = await anthropic.messages.create({
      model: PRESS_EXTRACTION_MODEL,
      max_tokens: 4000,
      ...noThinking(PRESS_EXTRACTION_MODEL),
      messages: [{ role: 'user', content: userPrompt }],
      system: systemPrompt,
    });

    // Read the text blocks: a reply that opens with a thinking block is not "not a deal".
    const json = firstJsonObject(replyText(response.content));
    if (!json) throw new ExtractionParseError(`no JSON object in the model reply for "${title}"`);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(json);
    } catch (e) {
      throw new ExtractionParseError(`unparseable JSON for "${title}": ${String(e).slice(0, 120)}`);
    }
    if (parsed.is_deal === false) return null;

    return parsed as unknown as ExtractedDeal;
  } catch (error) {
    // A parse failure or an API error is not a verdict: rethrow so callers retry the item
    // instead of recording it as "not a deal" (Sep 29 2026: the NextCure/Avere merger and
    // Sangamo's $163.55M asset sale were lost that way).
    if (error instanceof ExtractionParseError) throw error;
    console.error(`[press-releases] Extraction error for "${title}":`, error instanceof Error ? error.message : error);
    throw error;
  }
}

// Moved to ./json-object (Nov 24 2026) so the filing extractor shares them; re-exported for existing imports.
export { ExtractionParseError, firstJsonObject };

// === Main Ingestion Function ===

export interface PressReleaseIngestionOptions {
  maxArticlesPerSource?: number;
  /** Run every stage except writes to deals/companies; the funnel is still counted. */
  dryRun?: boolean;
  timeBudgetMs?: number;
  /**
   * Backfill mode: page older items from every feed that supports paging and
   * persist them to press_releases (no Claude deal extraction). Wire from the
   * cron route as `?backfill=true&months=24`.
   */
  backfill?: boolean;
  /** Backfill depth in months (default 24). */
  months?: number;
  /** Backfill: max pages fetched per source per run (default 40). */
  maxPagesPerSource?: number;
  /**
   * Fetch and persist every feed item without Claude deal extraction. Wire
   * from the cron route as `?persist_only=true` for a cheap 2-hourly run.
   */
  persistOnly?: boolean;
}

export interface PressReleaseIngestionResult {
  sources_checked: number;
  articles_found: number;
  potential_deals: number;
  deals_extracted: number;
  deals_inserted: number;
  /** Rows upserted into press_releases (every fetched item, not only deals). */
    press_releases_persisted: number;
  errors: string[];
  /** Per-stage counts of where items were dropped (see FunnelCounter). */
  funnel?: Record<string, unknown>;
}

export async function runPressReleaseIngestion(
  supabase: SupabaseClient,
  anthropicApiKey: string,
  options?: PressReleaseIngestionOptions
): Promise<PressReleaseIngestionResult> {
  if (options?.backfill) {
    const b = await runPressReleaseBackfill(supabase, {
      months: options.months,
      timeBudgetMs: options.timeBudgetMs,
      maxPagesPerSource: options.maxPagesPerSource,
    });
    return {
      sources_checked: b.sources.length,
      articles_found: b.items_fetched,
      potential_deals: 0,
      deals_extracted: 0,
      deals_inserted: 0,
      press_releases_persisted: b.persisted,
      errors: b.errors,
    };
  }

  const maxPerSource = options?.maxArticlesPerSource || 10;
  const timeBudget = options?.timeBudgetMs || 250_000; // 250s default (safe for 300s Vercel limit)
  const startTime = Date.now();
  const errors: string[] = [];
  let articlesFound = 0;
  let potentialDeals = 0;
  let dealsExtracted = 0;
  let dealsInserted = 0;
    let persisted = 0;
  const funnel = new FunnelCounter();
  const dryRun = !!options?.dryRun;
  console.log(`[press-releases] Starting ingestion from ${FEED_SOURCES.length} sources (budget: ${timeBudget}ms${dryRun ? ', DRY RUN' : ''})...`);

  // Company index for companies_mentioned resolution (additive; never blocks deal extraction)
  let mentionIndex: CompanyMentionIndex = { entries: [] };
  try {
    mentionIndex = await loadCompanyMentionIndex(supabase);
  } catch (err) {
    errors.push(`company mention index failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  for (const source of FEED_SOURCES) {
    if (Date.now() - startTime > timeBudget) {
            console.log(`[press-releases] Time budget exceeded after ${FEED_SOURCES.indexOf(source)} sources, stopping`);
      funnel.count('time_budget', 'sources_remaining');
      break;
    }
    try {
      console.log(`[press-releases] Fetching ${source.name}...`);
            const items = await fetchRSSFeed(source);
      articlesFound += items.length;
      for (let i = 0; i < items.length; i++) funnel.count('fetched');

      // Persist EVERY item to press_releases (Phase 3 data source). Failures are logged, never thrown.
      if (items.length > 0) {
        const rows = items.map(item => pressItemToRow(item, source, mentionIndex));
        const persistResult = await persistPressItems(supabase, rows);
        persisted += persistResult.upserted;
        errors.push(...persistResult.errors);
      }

      // Filter for potential deals
      const dealItems = options?.persistOnly
        ? []
        : items
          .filter(item => isPotentialDeal(item, source.dealKeywords))
          .slice(0, maxPerSource);

            potentialDeals += dealItems.length;
      if (!options?.persistOnly) for (let i = 0; i < items.length - dealItems.length; i++) funnel.count('keyword_filtered');
      console.log(`[press-releases] ${source.name}: ${items.length} items, ${dealItems.length} potential deals`);

            for (const item of dealItems) {
        if (Date.now() - startTime > timeBudget) { funnel.count('time_budget', 'items_remaining'); break; }
        try {
          const r = await processPressCandidate(supabase, anthropicApiKey, {
            link: item.link, guid: item.guid || item.link, title: item.title, description: item.description,
            pubDate: item.pubDate, sourceName: source.name, family: source.family,
          }, { funnel, dryRun });
          if (r.extracted) dealsExtracted++;
          if (r.inserted) dealsInserted++;
          if (r.error) errors.push(r.error);
          // Rate limiting (only after a model call)
          if (r.calledModel) await sleep(1500);

        } catch (error) {
          errors.push(`${source.name} item error: ${error}`);
        }
      }

      // Rate limiting between sources
      await sleep(options?.persistOnly ? 500 : 2000);

    } catch (error) {
      errors.push(`${source.name} error: ${error}`);
    }
  }

  // Log ingestion
    console.log(`[press-releases] funnel: ${funnel.summary()}`);
  if (!dryRun) {
    await supabase.from('data_ingestion_log').insert({
      source: 'press_releases',
      run_type: 'scheduled',
      parameters: { sources: FEED_SOURCES.length, maxPerSource, press_releases_persisted: persisted, persist_only: !!options?.persistOnly, funnel: funnel.toJSON() },
      records_fetched: articlesFound,
      records_processed: potentialDeals,
      records_inserted: dealsInserted,
      records_updated: persisted,
      records_failed: errors.length,
      errors: errors.slice(0, 50),
      // Zero fetched from 20+ live feeds is an outage, never a clean run.
      status: articlesFound === 0 || errors.length > 0 ? 'partial' : 'completed',
      notes: articlesFound === 0 ? 'zero-fetch: every feed returned nothing; treat as an outage' : null,
      completed_at: new Date().toISOString(),
    });
  }

  console.log(`[press-releases] Done: ${articlesFound} articles, ${persisted} persisted, ${potentialDeals} potential deals, ${dealsExtracted} extracted, ${dealsInserted} inserted`);

  await flushDocMemories(supabase, { dryRun });
  return {
    sources_checked: FEED_SOURCES.length,
    articles_found: articlesFound,
    potential_deals: potentialDeals,
    deals_extracted: dealsExtracted,
    deals_inserted: dealsInserted,
    press_releases_persisted: persisted,
    errors,
    funnel: funnel.toJSON(),
  };
}

// === One candidate, end to end ===

/** Below this many characters the stored/fetched text is a summary, not a body: no life-science body check. */
export const BODY_SCREEN_MIN_CHARS = 300;
/** Confidence at or above which an extraction needs no review note. */
export const PRESS_INSERT_CONFIDENCE = 75;

/**
 * Confidence gate for a press extraction (Dec 3 2026). Bands:
 *   >= 75                         insert 'pending', no review note
 *   article read:   60-74         insert 'pending' with a review note
 *   summary only:   30-74         insert 'pending' with a review note
 *   below the floor               drop, recorded
 * Summary-only items (article page 403 to our declared agent: GlobeNewswire, BioWorld) score low
 * because the text is short, not because the deal is doubtful: the Dec 3 catch-up discarded Tempest /
 * Senlang, Stipple / Lilly, Arcera / Innogen, PAI / Nexus and Viatris / Pacira at "confidence NN under
 * 75". A pending row is never shown publicly; primary-lookup and the pending verifier re-cite it to
 * the issuer release or filing (then verified) or flag it, and the fixer rejects it after 3 attempts.
 * Pure; unit-tested. (The validator's own floor is passed the same value: its default of 75 had
 * silently voided the 60-74 article band since Sep 2026.)
 */
export function pressConfidenceGate(confidence: number, articleFetched: boolean): { floor: number; insert: boolean; needsReview: boolean } {
  const floor = articleFetched ? 60 : 30;
  return { floor, insert: confidence >= floor, needsReview: confidence < PRESS_INSERT_CONFIDENCE };
}

export interface PressCandidate {
  link: string;
  guid: string;
  title: string;
  description: string;
  pubDate: string;
  sourceName: string;
  family: string;
}

/** What happened to one candidate. `note` is written to press_releases.processing_notes. */
export interface PressCandidateResult {
  note: string;
  /** The outcome is final: the press_releases row is marked processed. False = retry on a later run. */
  terminal: boolean;
  calledModel: boolean;
  extracted: boolean;
  inserted: boolean;
  error?: string;
}

/** Mark a press_releases row as judged. Never throws; additive only. */
async function markPressProcessed(supabase: SupabaseClient, sourceUrl: string, note: string, dealId?: string): Promise<void> {
  try {
    await supabase
      .from('press_releases')
      .update({ processed: true, processing_notes: note.slice(0, 500), ...(dealId ? { deal_id: dealId } : {}) })
      .eq('source_url', sourceUrl);
  } catch { /* additive only */ }
}

/**
 * Screen, fetch, extract, gate, validate and insert one press item. Shared by the live
 * feed pass (runPressReleaseIngestion) and the stored-backlog pass (runPressBacklogExtraction)
 * so both apply identical rules. Dec 2 2026: every final outcome is written back to
 * press_releases (processed + processing_notes); before, only inserts were, so a rejected
 * item and one nobody looked at were indistinguishable.
 * Extraction errors (budget, network, parse) are thrown, never recorded as a verdict.
 */
export async function processPressCandidate(
  supabase: SupabaseClient,
  anthropicApiKey: string,
  c: PressCandidate,
  opts: { funnel: FunnelCounter; dryRun: boolean; spendSource?: PressSpendSource },
): Promise<PressCandidateResult> {
  const { funnel, dryRun } = opts;
  const res = (note: string, extra: Partial<PressCandidateResult> = {}): PressCandidateResult =>
    ({ note, terminal: true, calledModel: false, extracted: false, inserted: false, ...extra });
  const finish = async (r: PressCandidateResult, dealId?: string): Promise<PressCandidateResult> => {
    if (!dryRun && r.terminal && c.link) await markPressProcessed(supabase, c.link, r.note, dealId);
    return r;
  };

  const { data: existing } = await supabase
    .from('deals')
    .select('id')
    .eq('source_url', c.link)
    .limit(1)
    .maybeSingle();
  if (existing) { funnel.count('already_in_table'); return finish(res('deal already on record'), existing.id); }
  // Nov 23 2026: feeds repeat items for days; judge each link once (lib/ingestion/doc-memory.ts),
  // and screen the title for free before fetching the article.
  const memKey = c.link || c.guid;
  if (memKey && await alreadyJudged(supabase, 'press', memKey)) { funnel.count('already_judged'); return finish(res('judged on an earlier run')); }
  const titleScreen = screenTitle(c.title);
  if (!titleScreen.keep) { funnel.count('prefiltered', titleScreen.reason, c.title); return finish(res(`title screen: ${titleScreen.reason}`)); }
  // Fetch full article content for better extraction
  let content = c.description || '';
  let articleFetched = false;
  if (c.link) {
    const fullContent = await fetchArticleContent(c.link);
    articleFetched = fullContent.length > 0;
    if (fullContent.length > content.length) content = fullContent;
  }
  if (!articleFetched) funnel.count('content_unavailable', c.family, c.link);
  if (content.length < 100) { funnel.count('content_too_short', articleFetched ? 'article' : 'rss_only', c.title); return finish(res('content under 100 characters')); }
  // Dec 3 2026: the life-science body check needs a body to judge. A short RSS summary (article page
  // 403, e.g. BioWorld "Zymeworks and Roche sign deal for T-cell engager ZW-209") goes to the model.
  if (content.length >= BODY_SCREEN_MIN_CHARS) {
    const bodyScreen = prefilterDocument({ text: `${c.title}\n${content}` });
    if (!bodyScreen.keep) { funnel.count('prefiltered', bodyScreen.reason, c.title); return finish(res(`body screen: ${bodyScreen.reason}`)); }
  }

  // Extract deal using Claude (throws on budget / network / parse: not a verdict)
  const deal = await extractDealFromArticle(c.title, content, c.sourceName, anthropicApiKey, opts.spendSource ?? 'press-releases');
  if (memKey && !dryRun) await rememberVerdict(supabase, 'press', memKey, deal ? 'extracted' : 'not_a_deal');
  // Confidence gate: see pressConfidenceGate. Every insert is 'pending' (never verified here); the
  // verifier promotes it from a primary document or the fixer rejects it.
  const gate = pressConfidenceGate(deal?.confidence_score ?? 0, articleFetched);
  const gateFloor = gate.floor;
  if (!deal) {
    funnel.count('not_a_deal', articleFetched ? 'article' : 'rss_only', c.title);
    return finish(res('model: not a deal', { calledModel: true }));
  }
  if (deal.confidence_score < gateFloor) {
    funnel.count('confidence_gate', deal.confidence_score >= 60 ? '60-74' : 'below-60', `${deal.licensor} → ${deal.licensee} c=${deal.confidence_score} ${articleFetched ? 'article' : 'rss_only'}`);
    return finish(res(`confidence ${deal.confidence_score} under ${gateFloor}`, { calledModel: true }));
  }
  if (!deal.licensor || !deal.licensee) {
    funnel.count('missing_parties', undefined, c.title);
    return finish(res('missing parties', { calledModel: true }));
  }
  const needsReview = gate.needsReview;
  // Phase 4 (2026-04-14): shared fabrication validator.
  const validation = validateExtractedDeal({
    licensor: deal.licensor,
    licensee: deal.licensee,
    modality: deal.modality,
    asset_name: deal.asset_name,
    indication_specific: deal.indication_specific,
    upfront_usd: deal.upfront_usd,
    total_deal_value_usd: deal.total_deal_value_usd,
    confidence_score: deal.confidence_score,
    source_url: c.link,
    source_filing_id: c.guid,
  }, { minConfidence: gateFloor });
  if (!validation.valid) {
    console.warn(
      `[press-releases] Rejected pre-insert [${validation.rejectCode}]: ` +
      `${deal.licensor} → ${deal.licensee} — ${validation.rejectReason}`
    );
    funnel.count('validator_rejected', validation.rejectCode, `${deal.licensor} → ${deal.licensee}: ${validation.rejectReason}`);
    return finish(res(`validator: ${validation.rejectCode}`, { calledModel: true }));
  }

  const insertResult = await persistExtractedPressDeal(supabase, { deal, content, link: c.link, guid: c.guid, pubDate: c.pubDate, sourceName: c.sourceName, needsReview, dryRun });
  if (insertResult.outcome === 'inserted') {
    funnel.count(dryRun ? 'dry_run_would_insert' : 'inserted', undefined, `${deal.licensor} → ${deal.licensee} ${deal.total_deal_value_usd ?? ''}`);
    console.log(`[press-releases] ${dryRun ? 'Would insert' : 'Extracted'}: ${deal.licensor} → ${deal.licensee} (${deal.modality}) from ${c.sourceName}`);
    if (!dryRun && insertResult.id && c.link) await linkPressReleaseToDeal(supabase, c.link, insertResult.id);
    return res('inserted', { calledModel: true, extracted: true, inserted: true });
  }
  if (insertResult.outcome === 'duplicate') {
    funnel.count('insert_duplicate');
    return finish(res('duplicate of an existing deal', { calledModel: true, extracted: true }));
  }
  funnel.count('insert_error', insertResult.outcome, insertResult.error);
  if (memKey) await forgetVerdict(supabase, 'press', memKey);
  return res('insert error', { terminal: false, calledModel: true, extracted: true, error: `Insert error: ${insertResult.error}` });
}

// === Stored backlog: flagged press releases the live pass never reached ===

export type PressSpendSource = 'press-releases' | 'press-backlog';

export interface StoredReleaseRow {
  source: string;
  feed: string | null;
  source_url: string;
  source_id: string | null;
  headline: string | null;
  body_text: string | null;
  published_at: string;
}

const ISSUER_WIRES: ReadonlySet<string> = new Set(['prnewswire', 'globenewswire', 'businesswire', 'company']);

/**
 * Free screen on the stored text, before any fetch or model call (Dec 2 2026). The live pass only
 * sent items matching the feed's own keyword list; stored rows are flagged by the broader category
 * regex, so without this the catch-up paid to judge hotel partnerships and network licences
 * (Oct 10 - Dec 2: 247 of 665 flagged rows fail the feed keywords, 148 have no life-science word).
 * Pure; unit-tested.
 */
export function storedRowScreen(row: StoredReleaseRow): { keep: true } | { keep: false; reason: string } {
  const title = row.headline ?? '';
  if (!title.trim()) return { keep: false, reason: 'no_title' };
  if (!/^https?:\/\//i.test(row.source_url)) return { keep: false, reason: 'no_link' };
  // Dec 3 2026: no feed-keyword re-screen. Stored rows are already deal-flagged at ingestion
  // (is_deal_announcement), and rows of feeds dropped from FEED_SOURCES fell to the generic list:
  // the first catch-up closed 285 rows as "keyword", real deals among them.
  const t = screenTitle(title);
  if (!t.keep) return { keep: false, reason: t.reason };
  // The life-science check only on a real body; a headline plus a short summary is not enough to reject.
  if ((row.body_text ?? '').length >= BODY_SCREEN_MIN_CHARS) {
    const body = prefilterDocument({ text: `${title}\n${row.body_text ?? ''}` });
    if (!body.keep) return { keep: false, reason: body.reason };
  }
  return { keep: true };
}

/** Issuer releases first (they are the primary source), then trade press; newest first within each. Pure. */
export function rankStoredRows<T extends StoredReleaseRow>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const w = Number(ISSUER_WIRES.has(b.source)) - Number(ISSUER_WIRES.has(a.source));
    return w !== 0 ? w : Date.parse(b.published_at) - Date.parse(a.published_at);
  });
}

/** A refusal that will repeat for every item this run (budget, credit, key): stop now, retry next run. */
export function isRunStoppingError(e: unknown): boolean {
  return /Daily AI budget reached|credit balance is too low|invalid x-api-key|authentication_error/i.test(String(e instanceof Error ? e.message : e));
}

export interface PressBacklogResult {
  candidates: number;
  judged: number;
  extracted: number;
  inserted: number;
  errors: string[];
  stopped: 'done' | 'time_budget' | 'max_items' | 'extraction_errors';
  funnel: ReturnType<FunnelCounter['toJSON']>;
}

/**
 * Dec 2 2026. The live pass extracts only what each feed shows at the moment it runs (once a
 * day), but the 2-hourly persist run stores ~100 items a day from feeds that hold a few hours
 * of news. Measured Dec 2: of 175 deal-flagged press_releases in 14 days, 141 never reached the
 * extractor (Isomorphic Labs / MSD among them). This pass works through stored rows that are
 * flagged (licensing / M&A), unprocessed and recent, newest first, with the same rules as the
 * live pass. Free screens (deal on record, judged before, title) cost nothing; each model call
 * is ~$0.01 on the press-releases new-deal slice. Stops after 3 extraction errors in a row
 * (budget exhausted, API down): those rows stay unprocessed for the next run.
 */
/**
 * Earliest date the catch-up reaches back to. Dec 24 2026: moved from Oct 10 (the forward-test window)
 * to Sep 1. Rows stored Sep 1 - Oct 9 hit the same credit outage and were never judged: 452 deal-flagged
 * wire releases in September and Oct 1-9's share of 211 in October, Alector/Genentech (Oct 5) and
 * Asieris/Theramex (Oct 7) among them. A 40-deal recall sample found both missing for this reason alone.
 */
export const CATCH_UP_FLOOR = '2026-09-01';

export async function runPressBacklogExtraction(
  supabase: SupabaseClient,
  anthropicApiKey: string,
  opts: {
    maxModelCalls?: number; days?: number; timeBudgetMs?: number; dryRun?: boolean;
    /**
     * One-off catch-up (Dec 2 2026): judge every unprocessed flagged row published since this
     * date (e.g. '2026-10-10', the forward-test window) instead of the last `days`. Oct 10 - Nov 25
     * every extraction call was refused (credit outage, then the background cap), so those rows
     * were stored and never judged. Not earlier than CATCH_UP_FLOOR.
     */
    since?: string;
    /** 'press-backlog' charges the one-off catch-up allowance (lib/ai/spend-guard.ts backlogPlan). */
    spendSource?: PressSpendSource;
  } = {},
): Promise<PressBacklogResult> {
  const maxModelCalls = opts.maxModelCalls ?? 15;
  const days = opts.days ?? 14;
  const timeBudget = opts.timeBudgetMs ?? 120_000;
  const dryRun = !!opts.dryRun;
  const startTime = Date.now();
  const funnel = new FunnelCounter();
  const errors: string[] = [];
  const out: PressBacklogResult = { candidates: 0, judged: 0, extracted: 0, inserted: 0, errors, stopped: 'done', funnel: funnel.toJSON() };

  const catchUp = opts.since ? new Date(Math.max(Date.parse(opts.since), Date.parse(CATCH_UP_FLOOR))) : null;
  const since = catchUp && !Number.isNaN(catchUp.getTime())
    ? catchUp.toISOString()
    : new Date(Date.now() - days * 86_400_000).toISOString();
  const { data: stored, error } = await supabase
    .from('press_releases')
    .select('source_url, source_id, headline, body_text, published_at, feed, source')
    .eq('is_deal_announcement', true)
    .eq('processed', false)
    .gte('published_at', since)
    .like('source_url', 'http%')
    .order('published_at', { ascending: false })
    .limit(catchUp ? 3000 : Math.max(50, maxModelCalls * 6));
  if (error) {
    errors.push(`press backlog read failed: ${error.message}`);
    return out;
  }
  // Free screen first (marks the row judged), then issuer releases ahead of trade press.
  const kept: StoredReleaseRow[] = [];
  for (const row of (stored ?? []) as StoredReleaseRow[]) {
    const screen = storedRowScreen(row);
    if (screen.keep) { kept.push(row); continue; }
    funnel.count(screen.reason === 'keyword' ? 'keyword_filtered' : 'prefiltered', screen.reason, row.headline ?? undefined);
    if (!dryRun) await markPressProcessed(supabase, row.source_url, `stored screen: ${screen.reason}`);
  }
  const rows = rankStoredRows(kept);
  out.candidates = rows.length;

  let modelCalls = 0;
  let errorRun = 0;
  for (const row of rows ?? []) {
    if (Date.now() - startTime > timeBudget) { out.stopped = 'time_budget'; break; }
    if (modelCalls >= maxModelCalls) { out.stopped = 'max_items'; break; }
    try {
      const r = await processPressCandidate(supabase, anthropicApiKey, {
        link: row.source_url,
        guid: row.source_id || row.source_url,
        title: row.headline || '',
        description: row.body_text || '',
        pubDate: row.published_at,
        sourceName: row.feed || row.source,
        family: row.source,
      }, { funnel, dryRun, spendSource: opts.spendSource });
      errorRun = 0;
      if (r.terminal) out.judged++;
      if (r.extracted) out.extracted++;
      if (r.inserted) out.inserted++;
      if (r.error) errors.push(r.error);
      if (r.calledModel) { modelCalls++; await sleep(1500); }
    } catch (e) {
      funnel.count('extraction_error', undefined, row.headline || row.source_url);
      errors.push(`press backlog item error: ${String(e).slice(0, 200)}`);
      // A budget / credit / key refusal repeats for every item: stop at once, rows stay unprocessed.
      if (isRunStoppingError(e) || ++errorRun >= 3) { out.stopped = 'extraction_errors'; break; }
    }
  }
  await flushDocMemories(supabase, { dryRun });
  out.funnel = funnel.toJSON();
  console.log(`[press-backlog] ${out.candidates} candidates, ${out.judged} judged, ${modelCalls} model calls, ${out.inserted} inserted (${out.stopped}); funnel: ${funnel.summary()}`);
  return out;
}

// === Backfill (persistence only; no Claude extraction) ===

export interface PressReleaseBackfillResult {
  sources: { name: string; pages_fetched: number; items_fetched: number; persisted: number; done: boolean; oldest: string | null }[];
  /** Feeds that do not page (see the FEED_SOURCES header comment). */
  unsupported: string[];
  items_fetched: number;
  persisted: number;
  errors: string[];
  timed_out: boolean;
}

function pagedUrl(source: FeedSource, page: number): string {
  if (source.paging === 'wordpress') return `${source.url}${source.url.includes('?') ? '&' : '?'}paged=${page}`;
  return source.url;
}

/**
 * Page older items from every feed that supports paging until the items are
 * older than `months`, persisting each page to press_releases. Progress is
 * kept in radar_sync_cursors (`press_backfill:<feed>` -> state.page) so a
 * time-boxed run resumes where the previous one stopped; delete the row to
 * restart a feed.
 */
export async function runPressReleaseBackfill(
  supabase: SupabaseClient,
  options: { months?: number; timeBudgetMs?: number; maxPagesPerSource?: number; now?: Date } = {},
): Promise<PressReleaseBackfillResult> {
  const months = Math.max(1, Math.min(options.months ?? 24, 120));
  const timeBudget = options.timeBudgetMs ?? 250_000;
  const maxPages = Math.max(1, options.maxPagesPerSource ?? 40);
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime());
  cutoff.setMonth(cutoff.getMonth() - months);
  const startTime = Date.now();
  const errors: string[] = [];
  const sources: PressReleaseBackfillResult['sources'] = [];
  const unsupported = FEED_SOURCES.filter(s => !s.paging).map(s => s.name);
  let itemsFetched = 0;
  let persisted = 0;
  let timedOut = false;

  let mentionIndex: CompanyMentionIndex = { entries: [] };
  try {
    mentionIndex = await loadCompanyMentionIndex(supabase);
  } catch (err) {
    errors.push(`company mention index failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  for (const source of FEED_SOURCES.filter(s => s.paging)) {
    if (Date.now() - startTime > timeBudget) { timedOut = true; break; }
    const cursorKey = `press_backfill:${source.name}`;
    const summary = { name: source.name, pages_fetched: 0, items_fetched: 0, persisted: 0, done: false, oldest: null as string | null };
    sources.push(summary);
    try {
      const cursor = await readSyncCursor<{ page?: number; done?: boolean; months?: number }>(supabase, cursorKey);
      let page = Math.max(1, Number(cursor.state.page ?? 1));
      if (cursor.state.done && (cursor.state.months ?? 0) >= months) { summary.done = true; continue; }

      while (summary.pages_fetched < maxPages) {
        if (Date.now() - startTime > timeBudget) { timedOut = true; break; }
        const items = await fetchRSSFeed({ ...source, url: pagedUrl(source, page) });
        summary.pages_fetched++;
        if (items.length === 0) { summary.done = true; break; }
        summary.items_fetched += items.length;
        itemsFetched += items.length;

        const rows = items.map(item => pressItemToRow(item, source, mentionIndex, { page, now }));
        const res = await persistPressItems(supabase, rows);
        summary.persisted += res.upserted;
        persisted += res.upserted;
        errors.push(...res.errors);

        const dates = rows.map(r => r.published_at).sort();
        summary.oldest = dates[0] ?? summary.oldest;
        page++;
        await writeSyncCursor(supabase, cursorKey, String(page), { page, done: false, months });
        if (summary.oldest && new Date(summary.oldest) < cutoff) { summary.done = true; break; }
        await sleep(1000);
      }
      if (summary.done) await writeSyncCursor(supabase, cursorKey, String(page), { page, done: true, months });
    } catch (err) {
      errors.push(`${source.name} backfill error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await supabase.from('data_ingestion_log').insert({
    source: 'press_releases',
    run_type: 'backfill',
    parameters: { months, sources: sources.map(s => s.name), unsupported, timed_out: timedOut },
    records_fetched: itemsFetched,
    records_processed: itemsFetched,
    records_inserted: 0,
    records_updated: persisted,
    records_failed: errors.length,
    errors: errors.slice(0, 50),
    status: errors.length > 0 || timedOut ? 'partial' : 'completed',
    completed_at: new Date().toISOString(),
  });

  return { sources, unsupported, items_fetched: itemsFetched, persisted, errors, timed_out: timedOut };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Map an extracted press-release deal onto the deals table and insert it through the
 * cited-insert door. Shared by the RSS ingestion above and the wire-archive walker
 * (lib/ingestion/wire-archive.ts) so both paths carry identical field handling.
 */
export async function persistExtractedPressDeal(
  supabase: SupabaseClient,
  args: { deal: ExtractedDeal; content: string; link: string; guid: string; pubDate: string; sourceName: string; needsReview: boolean; dryRun: boolean },
): Promise<import('./insert-deal').CitedDealInsertResult> {
  const { deal, content, link, guid, pubDate, sourceName, needsReview, dryRun } = args;
  // Find or create companies
  const { findOrCreateCompany, deriveTherapeuticArea } = await import('./sec-edgar');
  const { classifyAndEnrichDeal, classifyCompanyCountry } = await import('./company-geography');
              const licensorId = dryRun ? null : await findOrCreateCompany(supabase, deal.licensor, false);
  const licenseeId = dryRun ? null : await findOrCreateCompany(supabase, deal.licensee, true);
  const therapeuticArea = deriveTherapeuticArea(deal.indication_category);
  const geo = classifyAndEnrichDeal(deal.licensor, deal.licensee);

  // Update company HQ if not already set
  if (licensorId) {
    const licGeo = classifyCompanyCountry(deal.licensor);
    if (licGeo.confidence !== 'low') {
      await supabase.from('companies').update({
        headquarters_country: licGeo.country, headquarters_region: licGeo.region,
      }).eq('id', licensorId).is('headquarters_country', null);
    }
  }
  if (licenseeId) {
    const licnGeo = classifyCompanyCountry(deal.licensee);
    if (licnGeo.confidence !== 'low') {
      await supabase.from('companies').update({
        headquarters_country: licnGeo.country, headquarters_region: licnGeo.region,
      }).eq('id', licenseeId).is('headquarters_country', null);
    }
  }

  // Parse pub date (fallback to today if RSS item has no date)
  let announcedDate: string = new Date().toISOString().split('T')[0];
  try {
    const d = new Date(pubDate);
    if (!isNaN(d.getTime())) announcedDate = d.toISOString().split('T')[0];
  } catch { /* ignore */ }

              return insertCitedDeal(supabase, {
    sourceType: 'press_release',
    sourceUrl: link,
    sourceFilingId: guid,
    extractionModel: PRESS_EXTRACTION_MODEL,
    row: {
    licensor_name: deal.licensor,
    licensor_id: licensorId,
    licensee_name: deal.licensee,
    licensee_id: licenseeId,
    licensor_country: geo.licensor_country !== 'unknown' ? geo.licensor_country : null,
    licensee_country: geo.licensee_country !== 'unknown' ? geo.licensee_country : null,
    licensor_region: geo.licensor_region !== 'unknown' ? geo.licensor_region : null,
    licensee_region: geo.licensee_region !== 'unknown' ? geo.licensee_region : null,
    cross_border: geo.cross_border,
    deal_corridor: geo.deal_corridor,
    asset_name: deal.asset_name,
    asset_description: deal.asset_description,
    modality: deal.modality,
    indication_category: deal.indication_category,
    indication_specific: deal.indication_specific,
    target: deal.target,
    mechanism_of_action: deal.mechanism_of_action,
    phase_at_signing: deal.phase_at_signing,
    territory: deal.territory,
    territories_included: deal.territories_included || [],
    exclusivity: deal.exclusivity,
    deal_type: deal.deal_type,
    upfront_usd: deal.upfront_usd,
    milestones_total_usd: deal.milestones_total_usd,
    milestones_development_usd: deal.milestones_development_usd,
    milestones_regulatory_usd: deal.milestones_regulatory_usd,
    milestones_commercial_usd: deal.milestones_commercial_usd,
    royalty_low_pct: normalizeRoyaltyPct(deal.royalty_low_pct),
    royalty_high_pct: normalizeRoyaltyPct(deal.royalty_high_pct),
    total_deal_value_usd: deal.total_deal_value_usd,
    equity_investment_usd: deal.equity_investment_usd,
    includes_manufacturing: deal.includes_manufacturing,
    includes_co_development: deal.includes_co_development,
    includes_co_promotion: deal.includes_co_promotion,
    option_exercise_fee: deal.option_exercise_fee,
    // Rich term fields
    milestone_details: deal.milestone_details || [],
    sales_milestones: deal.sales_milestones || [],
    research_funding_usd: deal.research_funding_usd,
    profit_share_pct: deal.profit_share_pct,
    cost_share_ratio: deal.cost_share_ratio,
    opt_in_rights: deal.opt_in_rights,
    opt_in_stage: deal.opt_in_stage,
    regulatory_designations: deal.regulatory_designations || [],
    term_years: deal.term_years,
    sublicense_rights: deal.sublicense_rights,
    rights_retained: deal.rights_retained,
    indications_licensed: deal.indications_licensed,
    includes_diagnostics: deal.includes_diagnostics || false,
    announced_date: announcedDate,
                  terms_disclosed: deal.upfront_usd !== null || deal.milestones_total_usd !== null,
    confidence_score: deal.confidence_score,
    // Never verified at insert: the verifier promotes from a primary document (explicit, not a default).
    verification_status: 'pending',
    verified: false,
    extraction_notes: `Source: ${sourceName}.${needsReview ? ` Confidence ${deal.confidence_score}: needs verifier review.` : ''} ${deal.extraction_notes || ''}`.trim(),
    therapeutic_area: therapeuticArea,
    raw_text_excerpt: extractAuditExcerpt(content, deal.licensee ?? '', 500),
    },
  }, { dryRun });
}
