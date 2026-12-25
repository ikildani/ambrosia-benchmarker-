/**
 * Buyer-facing view model (migration 220): what an asset brief or a shortlist
 * product view may say about a program, with every fact dated and sourced.
 *
 * Types and the pure assembly (assembleBuyerView) live here; the server loader is
 * loadBuyerViews in buyer-view-loader.ts. A fact without a public source is left
 * out, never paraphrased in. Engine inferences (scores, inferred rights) never
 * appear as facts: rights come from a current verification, else they read
 * "to be confirmed with the owner".
 */

import { BUYSIDE_TERRITORIES, territoryName } from './territories';
import { resolveTerritoryRights, rightsLabel, type LedgerEntry, type LinkedDeal } from './rights';
import type { QuickDealReadiness } from './readiness';
import type { EffectiveStatus, EvidenceItem, HeldTerritory } from './verification';

export interface BuyerSource {
  n: number;
  title: string;
  url: string;
  date: string | null;
}

export interface BuyerFact {
  label: string;
  value: string;
  source: number | null;
  date: string | null;
}

export interface BuyerRightsRow {
  territory: string;
  name: string;
  state: 'open' | 'held' | 'unknown';
  label: string;
  verified: boolean;
  source: number | null;
}

export interface BuyerAssetView {
  asset_id: string;
  program_key: string;
  /** Program name, or "Program A" when anonymized. */
  title: string;
  owner_line: string;
  stage: string;
  area: string;
  facts: BuyerFact[];
  rights: BuyerRightsRow[];
  momentum: { text: string; source: number | null; date: string | null }[];
  deals: { text: string; source: number | null; date: string | null }[];
  verification: { status: EffectiveStatus; verified_at: string | null; expires_at: string | null };
  sources: BuyerSource[];
}

export interface BuyerAssetInput {
  asset: Record<string, unknown>;
  company: Record<string, unknown> | null;
  verification: {
    status: EffectiveStatus;
    verified_at: string | null;
    expires_at: string | null;
    owner_confirmed: string | null;
    approval_status: string | null;
    approved_in: string[];
    territories_confirmed_open: string[];
    territories_confirmed_held: HeldTerritory[];
    evidence: EvidenceItem[];
  } | null;
  ledger: LedgerEntry[] | null;
  deals: LinkedDeal[];
  readiness: QuickDealReadiness | null;
}

export interface AssembleOptions {
  buyerTerritory: string;
  /** Extra territories for the rights table (buyer territory always first). */
  territories?: string[];
  anonymize?: boolean;
  /** 0-based position, for "Program A" labels. */
  index?: number;
  asOf: string;
}

const OWNER_TYPE_WORDS: Record<string, string> = {
  large_pharma: 'Large pharmaceutical company', mid_pharma: 'Mid-size pharmaceutical company', specialty: 'Specialty pharmaceutical company',
  large_biotech: 'Large biotech', mid_biotech: 'Biotech', academic: 'Academic institution', government: 'Public research body',
};
const REGION_WORDS: Record<string, string> = {
  north_america: 'North America', europe: 'Europe', china: 'China', japan: 'Japan', south_korea: 'South Korea', asia_pacific: 'Asia-Pacific',
  middle_east: 'Middle East', latin_america: 'Latin America', africa: 'Africa', israel: 'Israel',
};
const PHASE_WORDS: Record<string, string> = {
  preclinical: 'Preclinical', early_phase_1: 'Early Phase 1', phase_1: 'Phase 1', phase_1_2: 'Phase 1/2', phase_2: 'Phase 2',
  phase_2_3: 'Phase 2/3', phase_3: 'Phase 3', phase_4: 'Marketed (Phase 4 studies)',
};

export function phaseWords(p: string | null | undefined): string {
  return (p && PHASE_WORDS[p]) || 'Stage not disclosed';
}

const ACRONYMS = new Set(['adc', 'aml', 'all', 'cll', 'cml', 'sll', 'mds', 'dlbcl', 'nsclc', 'sclc', 'hcc', 'crc', 'rcc', 'gist', 'tnbc', 'itp', 'ibd', 'copd', 'ipf', 'als', 'sle', 'hiv', 'hbv', 'rsv', 'dna', 'rna', 'car', 'nk']);

function title(s: string | null | undefined): string {
  const raw = (s ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim();
  const single = !/\s/.test(raw);
  return raw.replace(/\b[A-Za-z]+\b/g, w => {
    const l = w.toLowerCase();
    // "all" is leukemia only when it stands alone.
    if (ACRONYMS.has(l) && (l !== 'all' || single)) return l.toUpperCase();
    if (l === 'mrna' || l === 'sirna' || l === 'mirna') return `${l.slice(0, -3)}RNA`;
    return w.charAt(0).toUpperCase() + w.slice(1);
  });
}

/** Program names arrive in mixed case ("luveltamab TAZEVIBULIN"); codes such as HMPL-523 stay as they are. */
export function programName(s: string): string {
  const words = s.split(' ').map(w => (/^[A-Z]{6,}$/.test(w) ? w.toLowerCase() : w));
  const first = words[0] ?? '';
  words[0] = /^[a-z]{5,}$/.test(first) ? first.charAt(0).toUpperCase() + first.slice(1) : first;
  return words.join(' ');
}

/** Today in New York, YYYY-MM-DD: a document made on December 24 is not dated December 25. */
export function documentDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/**
 * The only readiness factors a buyer document may print: facts a cited source states
 * outright. Cash runway, financing pressure and partnering intent are our own inferences
 * about a named company; they rank programs internally and never leave the platform.
 */
export const BUYER_FACTORS: ReadonlySet<string> = new Set(['regional', 'timing']);

/** US date: "December 24, 2026". */
export function usDate(d: string | null | undefined): string {
  if (!d) return '';
  const dt = new Date(d.length === 10 ? `${d}T12:00:00Z` : d);
  if (!Number.isFinite(dt.getTime())) return '';
  return dt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
export function usMonth(d: string | null | undefined): string {
  if (!d) return '';
  const dt = new Date(d.length === 10 ? `${d}T12:00:00Z` : d);
  if (!Number.isFinite(dt.getTime())) return '';
  return dt.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function programLetter(i: number): string {
  let s = '';
  let n = i;
  do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return `Program ${s}`;
}

const isUrl = (u: unknown): u is string => typeof u === 'string' && /^https?:\/\//i.test(u);

/** Strip dash punctuation from text bound for a buyer (house rule: no em or en dashes as dashes). */
export function noDashes(s: string): string {
  return s.replace(/\s*[—–]\s*/g, ', ').replace(/,\s*,/g, ',');
}

export function assembleBuyerView(input: BuyerAssetInput, opts: AssembleOptions): BuyerAssetView {
  const a = input.asset;
  const c = input.company ?? {};
  const sources: BuyerSource[] = [];
  const cite = (t: string, url: unknown, date: string | null | undefined): number | null => {
    if (!isUrl(url)) return null;
    const hit = sources.find(s => s.url === url);
    if (hit) return hit.n;
    const n = sources.length + 1;
    sources.push({ n, title: noDashes(t), url, date: date ?? null });
    return n;
  };
  const anonymize = !!opts.anonymize;
  const ownerName = input.verification?.status === 'verified' && input.verification.owner_confirmed
    ? input.verification.owner_confirmed
    : String(c.name ?? a.company_name ?? 'Owner not confirmed');
  const ownerType = OWNER_TYPE_WORDS[String(c.company_type ?? '')] ?? (a.owner_type === 'industry' ? 'Biopharmaceutical company' : title(String(a.owner_type ?? 'Owner')));
  const region = REGION_WORDS[String(a.originator_region ?? c.headquarters_region ?? '')] ?? '';
  const owner_line = anonymize
    ? `${ownerType}${region ? `, ${region}` : ''}`
    : `${ownerName}${region ? ` (${region})` : ''}`;
  const name = programName(String(a.display_name ?? a.program_name ?? a.asset_name ?? 'Program'));
  const programTitle = anonymize ? programLetter(opts.index ?? 0) : name;

  // Registry record for the lead trial: the dated source for stage and indication.
  const lead = typeof a.lead_nct_id === 'string' && /^NCT\d{8}$/.test(a.lead_nct_id) ? a.lead_nct_id : null;
  const regUrl = lead ? `https://clinicaltrials.gov/study/${lead}` : null;
  const regDate = (a.last_update_date as string) ?? null;
  const regN = cite(anonymize ? 'ClinicalTrials.gov record' : `ClinicalTrials.gov record ${lead ?? ''}`.trim(), regUrl, regDate);
  const discN = cite(`${anonymize ? 'Owner' : ownerName} disclosure`, a.disclosure_url, (a.disclosure_date as string) ?? null);
  const baseN = regN ?? discN;
  const baseDate = regN ? regDate : (a.disclosure_date as string) ?? null;

  const facts: BuyerFact[] = [];
  const addFact = (label: string, value: unknown, source: number | null, date: string | null) => {
    const v = typeof value === 'string' ? value.trim() : '';
    if (!v || source == null) return;
    facts.push({ label, value: noDashes(v), source, date });
  };
  const v = input.verification;
  if (v?.status === 'verified' && v.approval_status) {
    const ev = v.evidence.find(e => e.supports.includes('approval'));
    const n = ev ? cite(ev.title ?? 'Approval status source', ev.url, ev.accessed_at) : null;
    const approved = v.approval_status === 'pipeline' ? 'In development; not approved in any market' :
      `Approved in ${v.approved_in.map(territoryName).join(', ')}`;
    addFact('Approval status', approved, n, ev?.accessed_at ?? null);
  }
  addFact('Stage', phaseWords(a.phase as string), baseN, baseDate);
  addFact('Indication', title((a.indication_specific as string) ?? (a.indication_category as string) ?? ''), baseN, baseDate);
  addFact('Modality', title(a.modality as string), baseN, baseDate);
  addFact('Mechanism', (a.moa_short as string) ?? (a.mechanism as string) ?? (a.target ? `Targets ${a.target}` : ''), baseN, baseDate);
  if (typeof a.trial_count === 'number' && a.trial_count > 0) addFact('Registered trials', String(a.trial_count), regN, regDate);
  if (!anonymize && v?.status === 'verified' && v.owner_confirmed) {
    const ev = v.evidence.find(e => e.supports.includes('owner'));
    addFact('Rights holder', v.owner_confirmed, ev ? cite(ev.title ?? 'Ownership source', ev.url, ev.accessed_at) : null, ev?.accessed_at ?? null);
  }

  const codes = [opts.buyerTerritory, ...(opts.territories ?? ['JP', 'KR', 'CN', 'EU', 'US'])]
    .map(t => t.toUpperCase())
    .filter((t, i, arr) => arr.indexOf(t) === i && BUYSIDE_TERRITORIES.some(d => d.code === t))
    .slice(0, 7);
  const rights: BuyerRightsRow[] = codes.map(code => {
    const r = resolveTerritoryRights({
      territory: code,
      verification: v ? { status: v.status, territories_confirmed_open: v.territories_confirmed_open, territories_confirmed_held: v.territories_confirmed_held, evidence: v.evidence } : null,
      ledger: input.ledger,
      deals: input.deals,
      engine_rights: (a.rights_available as string[]) ?? null,
    });
    const verified = r.source === 'verified';
    // Buyer copy states only what a public source shows: verified answers and recorded deals.
    const showHeld = r.state === 'held' && (verified || r.source === 'deal' || r.source === 'ledger');
    const state: BuyerRightsRow['state'] = verified ? r.state : showHeld ? 'held' : 'unknown';
    const ev = verified ? v?.evidence.find(e => e.supports.includes(`territory:${code}`)) : null;
    const src = ev ? cite(ev.title ?? `${territoryName(code)} rights source`, ev.url, ev.accessed_at)
      : showHeld ? cite(`Deal record: ${r.detail ?? 'license'}`, r.url, null) : null;
    const label = noDashes(rightsLabel({ ...r, state, detail: anonymize ? null : r.detail }, true));
    return { territory: code, name: territoryName(code), state, label, verified, source: src };
  });

  const momentum: BuyerAssetView['momentum'] = [];
  for (const f of input.readiness?.factors ?? []) {
    if (f.points <= 0 || !BUYER_FACTORS.has(f.key)) continue;
    const s = f.sources.find(x => isUrl(x.url));
    if (!s) continue;
    const n = cite(s.label, s.url, s.date);
    momentum.push({ text: noDashes(`${f.label}: ${f.detail}`), source: n, date: s.date });
  }

  const deals: BuyerAssetView['deals'] = input.deals
    .filter(d => isUrl(d.source_url))
    .sort((x, y) => (y.announced_date ?? '').localeCompare(x.announced_date ?? ''))
    .slice(0, 4)
    .map(d => {
      const who = anonymize ? 'Owner' : (d.licensor_name ?? 'Owner');
      const partner = anonymize ? 'a partner' : (d.licensee_name ?? 'a partner');
      const text = noDashes(`${title(d.deal_type ?? 'deal')}: ${who} with ${partner}, ${d.territory ? title(d.territory) : 'territory not stated'}`);
      return { text, source: cite(`${title(d.deal_type ?? 'Deal')} announcement`, d.source_url, d.announced_date), date: d.announced_date };
    });

  return {
    asset_id: String(a.id),
    program_key: String(a.program_key ?? `a:${a.id}`),
    title: noDashes(programTitle),
    owner_line: noDashes(owner_line),
    stage: phaseWords(a.phase as string),
    area: title((a.therapeutic_area as string) ?? ''),
    facts,
    rights,
    momentum: momentum.slice(0, 4),
    deals,
    verification: { status: v?.status ?? 'unverified', verified_at: v?.verified_at ?? null, expires_at: v?.expires_at ?? null },
    sources,
  };
}
