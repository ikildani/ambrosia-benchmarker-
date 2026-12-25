/**
 * Daily AI spend guard. Every Anthropic client is built with
 * `new Anthropic(withSpendGuard('<source>', opts))`, which swaps in a fetch that
 *
 *   1. checks today's spend (ai_spend_today, migration 168) before the call and
 *      answers with a local 429 (x-should-retry: false, so the SDK does not retry)
 *      once the caller's lane is over its daily cap;
 *   2. reads `usage` from the response and adds the cost to ai_spend_daily.
 *
 * Lanes, so ingestion and Search & Evaluation can never eat the credits the core
 * Solidus product needs (Issa, Oct 28 2026):
 *   interactive  the Solidus product: memos, comparables narration, query, MCP/API. Own pool.
 *   search       Search & Evaluation user requests (typed search, asset narrative). Own small pool.
 *   core         new-deal ingestion and verification.
 *   bulk         backfills, S&E classification/preclinical/intent, enrichment, SEO/content.
 *                Capped at a share of the background pool.
 *
 *   backlog      one-off allowance (Issa, Oct 29 2026: ~45% of the $200 credit) for clearing the
 *                classification backlog, the unread SEC filers and private-company pipeline
 *                pages. Each of those sources draws on its own share until it is spent, at most
 *                AI_BACKLOG_DAILY_USD a day, then falls back to the bulk lane.
 *
 * Inside the background pool (Nov 23 2026), two groups so the exchange scanners cannot
 * starve the US sources and verification again:
 *   reserved     EDGAR 8-K/6-K realtime, newswire press releases, the deal gate and
 *                verification (deal-verifier, primary-verify, flag-fixer). Until they have
 *                spent AI_CORE_RESERVE_USD today, every other background source stops that
 *                much short of the background cap. The reserve is a floor for them, not extra
 *                money: total background spend still never exceeds AI_DAILY_CAP_USD.
 *   exchanges    HKEX (daily + backfill), ASX, DART, CNINFO, TDnet, MFN: capped together at
 *                AI_EXCHANGE_DAILY_USD.
 *   new deals    EDGAR realtime and newswire press releases only (Nov 30 2026). Verification
 *                shared the reserved slice and spent it before US filings landed (~$3.50 of
 *                primary-verify + flag-fixer by 05:30 UTC), so every afternoon 8-K hit the
 *                background cap and no current US deal was extracted for a week. Until these
 *                two have spent AI_NEW_DEAL_RESERVE_USD today, every other background source,
 *                verification included, stops that much short of the cap. Same floor-not-extra
 *                rule as the reserved slice.
 *
 * Caps (USD per UTC day): AI_DAILY_CAP_USD (core + bulk), AI_BULK_SHARE (share of it
 * bulk may use), AI_CORE_RESERVE_USD, AI_EXCHANGE_DAILY_USD, AI_INTERACTIVE_DAILY_CAP_USD,
 * AI_SEARCH_DAILY_CAP_USD. Lean defaults are deliberately low;
 * AI_BUDGET_MODE=full raises them. Ledger errors fail open: a database hiccup must
 * not stop the product, and the per-run caps in each job still apply.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { isLean } from '@/lib/ai/budget';

export type SpendLane = 'interactive' | 'search' | 'core' | 'bulk' | 'backlog';

/** List price, USD per million tokens. Unknown models are charged at the Opus rate (overestimate, never under). */
export const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-sonnet-4-5': { input: 3, output: 15 },
  'claude-sonnet-4': { input: 3, output: 15 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-haiku-4-5': { input: 1, output: 5 },
};
const FALLBACK_PRICING = { input: 5, output: 25 };
const WEB_SEARCH_USD = 0.01;

// radar-rights-check: admin-only, opt-in per click, one small call (lib/radar/buyside/rights-check.ts).
const SEARCH_SOURCES = new Set(['radar-search', 'radar-narrative', 'radar-rights-check']);
const INTERACTIVE_SOURCES = new Set([
  'query', 'mcp', 'deals-enrich', 'deal-memo', 'playbook',
  'objection', 'comparable-narrator', 'admin-deal-ingest', 'admin-bulk-ingest', 'outreach-generator',
]);
/** Exchange announcement scanners: one spend label each (lib/ingestion/sec-edgar.ts ExtractionSource), capped together. */
export const EXCHANGE_SOURCES: ReadonlySet<string> = new Set(['hkex', 'hkex-backfill', 'asx', 'dart', 'cninfo', 'tdnet', 'mfn']);
/** Highest-yield new-deal sources and verification: they get the reserved slice of the background pool. */
export const RESERVED_SOURCES: ReadonlySet<string> = new Set(['edgar-realtime', 'press-releases', 'deal-gate', 'deal-verifier', 'primary-verify', 'flag-fixer']);
/** Current-deal extractors: a held slice of their own that verification cannot spend (subset of RESERVED_SOURCES). */
// deal-gate screens every EDGAR realtime 8-K before extraction: if it is stopped, the extractor never runs.
export const NEW_DEAL_SOURCES: ReadonlySet<string> = new Set(['edgar-realtime', 'press-releases', 'deal-gate']);
/** Verification of deals already ingested (Opus, early UTC morning): capped together so it cannot take the whole pool. */
export const VERIFY_SOURCES: ReadonlySet<string> = new Set(['deal-verifier', 'primary-verify', 'flag-fixer']);
const CORE_SOURCES = new Set([
  'sec-edgar', 'deal-gate', 'press-releases', 'perplexity-deals', 'deal-verifier', 'ftc-premerger',
  'deal-status', 'flag-fixer', 'qa-health-check',
  'edgar-realtime', 'primary-verify', 're-extract-pending', ...EXCHANGE_SOURCES,
]);

export function laneFor(source: string): SpendLane {
  if (SEARCH_SOURCES.has(source)) return 'search';
  if (INTERACTIVE_SOURCES.has(source)) return 'interactive';
  if (CORE_SOURCES.has(source)) return 'core';
  return 'bulk';
}

function pricingFor(model: string) {
  if (MODEL_PRICING[model]) return MODEL_PRICING[model];
  // Dated ids (claude-sonnet-4-20250514, claude-haiku-4-5-20251001) price as their family.
  const key = Object.keys(MODEL_PRICING).sort((a, b) => b.length - a.length).find((k) => model.startsWith(k));
  return key ? MODEL_PRICING[key] : FALLBACK_PRICING;
}

export interface UsageLike {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number } | null;
}

export function usageCostUsd(model: string, u: UsageLike, discount = 1): number {
  const p = pricingFor(model);
  const m = 1_000_000;
  const tokens =
    ((u.input_tokens ?? 0) * p.input +
      (u.cache_creation_input_tokens ?? 0) * p.input * 1.25 +
      (u.cache_read_input_tokens ?? 0) * p.input * 0.1 +
      (u.output_tokens ?? 0) * p.output) / m;
  return tokens * discount + (u.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD;
}

export interface SpendCaps {
  background: number;
  bulk: number;
  interactive: number;
  search: number;
  /** Part of `background` held for RESERVED_SOURCES until they have spent it. */
  coreReserve: number;
  /** Cap on EXCHANGE_SOURCES together. */
  exchange: number;
  /** Part of `background` held for NEW_DEAL_SOURCES until they have spent it. */
  newDealReserve?: number;
  /** Cap on VERIFY_SOURCES together. */
  verifyCap?: number;
}

/** Today's spend by group, read from the per-source ledger rows. */
export interface GroupTotals {
  reserved: number;
  exchange: number;
  /** NEW_DEAL_SOURCES spend (also counted in `reserved`). Absent = unknown: the new-deal hold is skipped. */
  newDeals?: number;
  /** VERIFY_SOURCES spend (also counted in `reserved`). Absent = unknown: the verification cap is skipped. */
  verify?: number;
}

export function spendCaps(env: NodeJS.ProcessEnv = process.env): SpendCaps {
  const lean = isLean(env);
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : d;
  };
  const background = num(env.AI_DAILY_CAP_USD, lean ? 6 : 150);
  const share = Math.min(1, num(env.AI_BULK_SHARE, lean ? 1 / 3 : 0.5));
  return {
    background,
    bulk: background * share,
    interactive: num(env.AI_INTERACTIVE_DAILY_CAP_USD, lean ? 5 : 50),
    search: num(env.AI_SEARCH_DAILY_CAP_USD, lean ? 1 : 20),
    // Lean $6: $2 held for EDGAR, newswires and verification; exchanges at most $1.50; bulk at most $2.
    coreReserve: Math.min(background, num(env.AI_CORE_RESERVE_USD, lean ? 2 : 30)),
    exchange: Math.min(background, num(env.AI_EXCHANGE_DAILY_USD, lean ? 1.5 : 50)),
    // Lean: $1 of the $2 reserve can only go to EDGAR realtime and newswires (they cost $0.05-0.50 a day).
    newDealReserve: Math.min(background, num(env.AI_NEW_DEAL_RESERVE_USD, lean ? 1 : 15)),
    // Lean: verification averages ~$1.90 a day; on Nov 29-30 it spent $3.20-3.50 by 05:30 UTC.
    verifyCap: Math.min(background, num(env.AI_VERIFY_DAILY_USD, lean ? 2 : 40)),
  };
}

export type LaneTotals = Record<SpendLane, number>;

export interface BacklogPlan {
  start: string;
  totalUsd: number;
  dailyUsd: number;
  sources: Record<string, number>;
}

/** The one-off backlog allowance. AI_BACKLOG_TOTAL_USD=0 turns it off. */
export function backlogPlan(env: NodeJS.ProcessEnv = process.env): BacklogPlan {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : d;
  };
  // Server-side pipeline pages (lib/ingestion/pipeline-pages-http.ts): off until the owner approves a
  // share; setting AI_BACKLOG_PRECLINICAL_PAGES_USD adds it to the default total.
  const pages = num(env.AI_BACKLOG_PRECLINICAL_PAGES_USD, 0);
  // Corporate-family model adjudication (lib/entities/company-family-run.ts): $10 approved Nov 23 2026
  // to clear the ~850-subject backlog in about a week instead of a month on the lean bulk lane.
  const families = num(env.AI_BACKLOG_COMPANY_FAMILY_USD, 10);
  // Feed classification backlog (migration 197b re-queued ~1,500 wrongly skipped feed programs on top of
  // ~600 unclassified): measured $0.066 per 20-asset request (608 requests, $40.29, Oct 29-31 2026), about
  // $0.0033 per asset, so ~$7 clears it; ~$10 with retries. Off until the owner sets it; it extends the
  // classifier's spent $40 share.
  const classifyFeed = num(env.AI_BACKLOG_CLASSIFY_FEED_USD, 0);
  // One-off EDGAR replay ($5 approved Nov 27 2026): 888 2013Q1–2015Q2 accessions were ledgered as
  // not_a_deal on Sep 29 while the thinking-block bug (fixed in #142/#146) was live. Their ledger rows
  // are removed and the walker re-runs those quarters; the bulk lane ($2/day, full most days) would
  // starve it. Off unless set.
  const edgarReplay = num(env.AI_BACKLOG_EDGAR_REPLAY_USD, 0);
  // Stored newswire catch-up (Dec 2 2026): press_releases rows persisted Oct 10 - Dec 2 while every
  // extraction call was refused (credit outage, then the background cap) were never judged. Measured:
  // ~$0.0097 per extraction (Sonnet, Dec 1-2 2026 ledger); the free screens leave a few hundred rows,
  // so $4 covers them with retries. Only the one-off catch-up run (spendSource 'press-backlog') draws on it.
  const pressCatchUp = num(env.AI_BACKLOG_PRESS_USD, 4);
  return {
    start: env.AI_BACKLOG_START || '2026-10-29',
    // 90 approved Oct 29; +15 for the HKEX pipeline reader approved Nov 3 2026; + families + pages + feed classification + EDGAR replay.
    totalUsd: num(env.AI_BACKLOG_TOTAL_USD, 105 + families + pages + classifyFeed + edgarReplay + pressCatchUp),
    dailyUsd: num(env.AI_BACKLOG_DAILY_USD, 15),
    sources: { 'asset-classify': 40 + classifyFeed, 'preclinical-pipeline': 12, 'pipeline-pages': 35, 'hkex-pipeline': 15, ...(families > 0 ? { 'company-family': families } : {}), ...(pages > 0 ? { 'preclinical-pages': pages } : {}), ...(edgarReplay > 0 ? { 'edgar-fts-backfill': edgarReplay } : {}), ...(pressCatchUp > 0 ? { 'press-backlog': pressCatchUp } : {}) },
  };
}

/** Null when `source` may draw on the backlog allowance; otherwise why not. */
export function backlogBlocked(source: string, spentBySource: Record<string, number>, spentToday: number, plan: BacklogPlan): string | null {
  const share = plan.sources[source];
  if (!share) return 'not a backlog source';
  const total = Object.values(spentBySource).reduce((a, b) => a + b, 0);
  if (total >= plan.totalUsd) return `backlog $${total.toFixed(2)} of $${plan.totalUsd.toFixed(2)} spent`;
  if ((spentBySource[source] ?? 0) >= share) return `${source} backlog share $${share.toFixed(2)} spent`;
  if (spentToday >= plan.dailyUsd) return `backlog today $${spentToday.toFixed(2)} of $${plan.dailyUsd.toFixed(2)}`;
  return null;
}

/**
 * Null when the lane may spend; otherwise why not. With `ctx` (the calling source and today's
 * group totals) the reserved slice and the exchange cap apply too; with groups null (ledger rows
 * unreadable) only the lane caps do, which fails open like the rest of the guard.
 */
export function overCap(lane: SpendLane, t: LaneTotals, caps: SpendCaps, ctx?: { source: string; groups: GroupTotals | null }): string | null {
  if (lane === 'backlog') return null; // gated by backlogBlocked()
  if (lane === 'search') {
    return t.search >= caps.search ? `search $${t.search.toFixed(2)} of $${caps.search.toFixed(2)}` : null;
  }
  if (lane === 'interactive') {
    return t.interactive >= caps.interactive ? `interactive $${t.interactive.toFixed(2)} of $${caps.interactive.toFixed(2)}` : null;
  }
  const background = t.core + t.bulk;
  if (background >= caps.background) return `background $${background.toFixed(2)} of $${caps.background.toFixed(2)}`;
  const groups = ctx?.groups;
  if (ctx && groups && !RESERVED_SOURCES.has(ctx.source)) {
    const held = Math.max(0, (caps.coreReserve ?? 0) - groups.reserved);
    if (held > 0 && background >= caps.background - held) {
      return `background $${background.toFixed(2)} of $${caps.background.toFixed(2)} ($${held.toFixed(2)} held for EDGAR, newswires and verification)`;
    }
  }
  if (ctx && groups && groups.newDeals !== undefined && !NEW_DEAL_SOURCES.has(ctx.source)) {
    const held = Math.max(0, (caps.newDealReserve ?? 0) - groups.newDeals);
    if (held > 0 && background >= caps.background - held) {
      return `background $${background.toFixed(2)} of $${caps.background.toFixed(2)} ($${held.toFixed(2)} held for EDGAR realtime and newswires)`;
    }
  }
  if (ctx && groups && groups.verify !== undefined && isVerifySource(ctx.source) && groups.verify >= (caps.verifyCap ?? Infinity)) {
    return `verification $${groups.verify.toFixed(2)} of $${(caps.verifyCap ?? 0).toFixed(2)}`;
  }
  if (lane === 'bulk' && t.bulk >= caps.bulk) return `bulk $${t.bulk.toFixed(2)} of $${caps.bulk.toFixed(2)}`;
  if (ctx && groups && EXCHANGE_SOURCES.has(ctx.source) && groups.exchange >= (caps.exchange ?? Infinity)) {
    return `exchanges $${groups.exchange.toFixed(2)} of $${caps.exchange.toFixed(2)}`;
  }
  return null;
}

/** True for EDGAR realtime / newswire ledger labels (batch submits included). */
export function isNewDealSource(source: string): boolean {
  return NEW_DEAL_SOURCES.has(source.replace(/:batch$/, ''));
}

/** True for verification ledger labels (batch submits included). */
export function isVerifySource(source: string): boolean {
  return VERIFY_SOURCES.has(source.replace(/:batch$/, ''));
}

/** Group of a ledger source label (batch submits are booked as '<source>:batch'). */
export function groupOf(source: string): keyof GroupTotals | null {
  const s = source.replace(/:batch$/, '');
  if (RESERVED_SOURCES.has(s)) return 'reserved';
  if (EXCHANGE_SOURCES.has(s)) return 'exchange';
  return null;
}

// ── Ledger (per warm instance: DB totals refreshed every 60 s, plus this instance's own spend since) ──

const REFRESH_MS = 60_000;
let db: SupabaseClient | null = null;

/** Service-role client built here, not via lib/supabase/server, so the guard never pulls in next/headers. */
function ledger(): SupabaseClient {
  if (db) return db;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Missing Supabase environment variables');
  db = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  return db;
}
let cached: { at: number; day: string; totals: LaneTotals } | null = null;
let localSince: LaneTotals = { interactive: 0, search: 0, core: 0, bulk: 0, backlog: 0 };
let groupCache: { at: number; day: string; groups: Required<GroupTotals> } | null = null;
let groupLocal: Required<GroupTotals> = { reserved: 0, exchange: 0, newDeals: 0, verify: 0 };

const utcDay = () => new Date().toISOString().slice(0, 10);

async function todayTotals(): Promise<LaneTotals | null> {
  const day = utcDay();
  if (cached && cached.day === day && Date.now() - cached.at < REFRESH_MS) {
    return { interactive: cached.totals.interactive + localSince.interactive, search: cached.totals.search + localSince.search, backlog: cached.totals.backlog + localSince.backlog, core: cached.totals.core + localSince.core, bulk: cached.totals.bulk + localSince.bulk };
  }
  try {
    const { data, error } = await ledger().rpc('ai_spend_today');
    if (error) throw new Error(error.message);
    const totals: LaneTotals = { interactive: 0, search: 0, core: 0, bulk: 0, backlog: 0 };
    for (const r of (data ?? []) as { lane: SpendLane; usd: number | string }[]) totals[r.lane] = Number(r.usd) || 0;
    cached = { at: Date.now(), day, totals };
    localSince = { interactive: 0, search: 0, core: 0, bulk: 0, backlog: 0 };
    return totals;
  } catch (err) {
    console.warn('[spend-guard] ledger read failed, allowing call:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** Today's reserved / exchange spend from the per-source ledger rows (core + bulk lanes). Null when unreadable. */
async function todayGroups(): Promise<GroupTotals | null> {
  const day = utcDay();
  if (!groupCache || groupCache.day !== day || Date.now() - groupCache.at >= REFRESH_MS) {
    try {
      const { data, error } = await ledger().from('ai_spend_daily').select('source, usd').eq('day', day).in('lane', ['core', 'bulk']);
      if (error) throw new Error(error.message);
      const groups: Required<GroupTotals> = { reserved: 0, exchange: 0, newDeals: 0, verify: 0 };
      for (const r of (data ?? []) as { source: string; usd: number | string }[]) {
        const g = groupOf(r.source);
        if (g) groups[g] += Number(r.usd) || 0;
        if (isNewDealSource(r.source)) groups.newDeals += Number(r.usd) || 0;
        if (isVerifySource(r.source)) groups.verify += Number(r.usd) || 0;
      }
      groupCache = { at: Date.now(), day, groups };
      groupLocal = { reserved: 0, exchange: 0, newDeals: 0, verify: 0 };
    } catch (err) {
      console.warn('[spend-guard] group ledger read failed, lane caps only:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }
  return {
    reserved: groupCache.groups.reserved + groupLocal.reserved,
    exchange: groupCache.groups.exchange + groupLocal.exchange,
    newDeals: groupCache.groups.newDeals + groupLocal.newDeals,
    verify: groupCache.groups.verify + groupLocal.verify,
  };
}

let backlogCache: { at: number; bySource: Record<string, number> } | null = null;
let backlogLocal: Record<string, number> = {};

async function backlogSpent(start: string): Promise<Record<string, number> | null> {
  if (!backlogCache || Date.now() - backlogCache.at >= REFRESH_MS) {
    try {
      const { data, error } = await ledger().rpc('ai_spend_backlog', { p_since: start });
      if (error) throw new Error(error.message);
      const bySource: Record<string, number> = {};
      for (const r of (data ?? []) as { source: string; usd: number | string }[]) bySource[r.source.replace(/:batch$/, '')] = (bySource[r.source.replace(/:batch$/, '')] ?? 0) + (Number(r.usd) || 0);
      backlogCache = { at: Date.now(), bySource };
      backlogLocal = {};
    } catch (err) {
      console.warn('[spend-guard] backlog ledger read failed, using bulk lane:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }
  const out = { ...backlogCache.bySource };
  for (const [k, v] of Object.entries(backlogLocal)) out[k] = (out[k] ?? 0) + v;
  return out;
}

/** The lane this call is charged to: the backlog allowance while it lasts for this source, else the normal lane. */
async function resolveLane(source: string, totals: LaneTotals | null): Promise<{ lane: SpendLane; backlogReason: string | null }> {
  const plan = backlogPlan();
  if (!plan.sources[source] || plan.totalUsd <= 0 || utcDay() < plan.start) return { lane: laneFor(source), backlogReason: null };
  const spent = await backlogSpent(plan.start);
  if (!spent) return { lane: laneFor(source), backlogReason: 'ledger unavailable' };
  const reason = backlogBlocked(source, spent, totals?.backlog ?? 0, plan);
  return reason ? { lane: laneFor(source), backlogReason: reason } : { lane: 'backlog', backlogReason: null };
}

/** True while `source` still has backlog allowance; jobs use it to run at backlog pace. */
export async function backlogActive(source: string): Promise<boolean> {
  const totals = await todayTotals();
  return (await resolveLane(source, totals)).lane === 'backlog';
}

async function record(lane: SpendLane, source: string, model: string, row: { calls: number; blocked: number; input: number; output: number; usd: number }) {
  localSince[lane] += row.usd;
  const group = lane === 'core' || lane === 'bulk' ? groupOf(source) : null;
  if (group) groupLocal[group] += row.usd;
  if (group && isNewDealSource(source)) groupLocal.newDeals += row.usd;
  if (group && isVerifySource(source)) groupLocal.verify += row.usd;
  if (lane === 'backlog') backlogLocal[source.replace(/:batch$/, '')] = (backlogLocal[source.replace(/:batch$/, '')] ?? 0) + row.usd;
  try {
    const { error } = await ledger().rpc('ai_spend_record', {
      p_lane: lane, p_source: source, p_model: model || 'unknown',
      p_calls: row.calls, p_blocked: row.blocked, p_input: row.input, p_output: row.output, p_usd: Math.round(row.usd * 10_000) / 10_000,
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    console.warn('[spend-guard] ledger write failed:', err instanceof Error ? err.message : String(err));
  }
}

/** True when `source` may spend now. Jobs call this first so a capped run exits instead of looping on refusals. */
export async function aiBudgetAvailable(source: string): Promise<{ ok: boolean; reason: string | null }> {
  const totals = await todayTotals();
  if (!totals) return { ok: true, reason: null };
  const { lane } = await resolveLane(source, totals);
  const groups = lane === 'core' || lane === 'bulk' ? await todayGroups() : null;
  const reason = overCap(lane, totals, spendCaps(), { source, groups });
  return { ok: !reason, reason };
}

export class AiBudgetExceededError extends Error {
  constructor(reason: string) {
    super(`Daily AI budget reached (${reason}); resumes 00:00 UTC`);
    this.name = 'AiBudgetExceededError';
  }
}

function budgetResponse(reason: string): Response {
  const message = new AiBudgetExceededError(reason).message;
  return new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message } }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'x-should-retry': 'false' },
  });
}

/** Estimated batch cost at submit time: chars/4 input, a third of max_tokens output, 50% batch discount. */
function estimateBatch(body: unknown): { model: string; input: number; output: number; usd: number } {
  const reqs = (body as { requests?: { params?: { model?: string; max_tokens?: number } }[] })?.requests ?? [];
  let input = 0, output = 0, usd = 0, model = '';
  for (const r of reqs) {
    const p = r.params ?? {};
    model ||= p.model ?? '';
    const inTok = Math.ceil(JSON.stringify(p).length / 4);
    const outTok = Math.ceil((p.max_tokens ?? 1024) / 3);
    input += inTok;
    output += outTok;
    usd += usageCostUsd(p.model ?? '', { input_tokens: inTok, output_tokens: outTok }, 0.5);
  }
  return { model, input, output, usd };
}

/** A fetch for the Anthropic SDK (or direct calls) that enforces and records the daily budget. */
export function guardedFetch(source: string, inner: typeof fetch = fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
    const isBatchSubmit = method === 'POST' && /\/v1\/messages\/batches\/?(\?|$)/.test(url);
    const isMessage = method === 'POST' && /\/v1\/messages\/?(\?|$)/.test(url);
    if (!isMessage && !isBatchSubmit) return inner(input, init);

    let body: unknown = null;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { /* not JSON; leave unestimated */ }
    }
    const requestedModel = (body as { model?: string } | null)?.model ?? '';

    const totals = await todayTotals();
    const { lane } = await resolveLane(source, totals);
    const groups = totals && (lane === 'core' || lane === 'bulk') ? await todayGroups() : null;
    const reason = totals ? overCap(lane, totals, spendCaps(), { source, groups }) : null;
    if (reason) {
      await record(lane, source, requestedModel, { calls: 0, blocked: 1, input: 0, output: 0, usd: 0 });
      return budgetResponse(reason);
    }

    const res = await inner(input, init);
    if (!res.ok) return res;

    if (isBatchSubmit) {
      const est = estimateBatch(body);
      await record(lane, `${source}:batch`, est.model, { calls: 1, blocked: 0, input: est.input, output: est.output, usd: est.usd });
      return res;
    }
    if (!(res.headers.get('content-type') ?? '').includes('application/json')) {
      // Streaming: charge the worst case from max_tokens so the cap still holds.
      const maxOut = (body as { max_tokens?: number } | null)?.max_tokens ?? 4096;
      const est = { input_tokens: Math.ceil((typeof init?.body === 'string' ? init.body.length : 0) / 4), output_tokens: maxOut };
      await record(lane, source, requestedModel, { calls: 1, blocked: 0, input: est.input_tokens, output: est.output_tokens, usd: usageCostUsd(requestedModel, est) });
      return res;
    }
    try {
      const json = (await res.clone().json()) as { model?: string; usage?: UsageLike };
      const model = json.model ?? requestedModel;
      const u = json.usage ?? {};
      await record(lane, source, model, {
        calls: 1, blocked: 0,
        input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
        output: u.output_tokens ?? 0,
        usd: usageCostUsd(model, u),
      });
    } catch {
      /* unreadable body: the caller still gets the response */
    }
    return res;
  }) as typeof fetch;
}

/** Client options with the guarded fetch: `new Anthropic(withSpendGuard('sec-edgar', { apiKey }))`. */
export function withSpendGuard<T extends object>(source: string, opts?: T): T & { fetch: typeof fetch } {
  return { ...(opts ?? ({} as T)), fetch: guardedFetch(source) };
}

/** Test hook. */
export function __resetSpendGuardCache() {
  cached = null;
  groupCache = null;
  groupLocal = { reserved: 0, exchange: 0, newDeals: 0, verify: 0 };
  backlogCache = null;
  backlogLocal = {};
  localSince = { interactive: 0, search: 0, core: 0, bulk: 0, backlog: 0 };
}
