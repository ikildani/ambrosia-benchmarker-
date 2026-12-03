/**
 * Dry run of company signals v4 (migration 209) on prod data: before/after company_signal_coverage
 * with no writes. Read-only Supabase queries plus the public sources each lever fetches (exchange
 * lists, BODACC explore API). No AI calls.
 *
 *   ENV_FILE=~/ambrosia-benchmarker/.env.local npx tsx scripts/dry-run-signal-coverage-v4.ts
 *   ... --bodacc-cache=/path/rows.json   reuse BODACC rows from an earlier run (the BODACC pass takes ~10 min)
 *
 * Stages: today (as prod computes it) -> + PR #169's pending brand_parent links -> + each 209 lever
 * (merged rows, BODACC, press-release rounds, Frankfurt listings and five-letter keys, Frankfurt
 * brand parents). The coverage function is lib/ingestion/signal-coverage.ts, which mirrors SQL.
 */
import * as dotenv from 'dotenv';
dotenv.config({ path: process.env.ENV_FILE ?? '.env.local' });
import { createClient } from '@supabase/supabase-js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { cloneState, coverageStats, isCovered, loadCoverageState, overlaySubsidiaryLinks, type CoverageState } from '../lib/ingestion/signal-coverage';
import { brandProposals } from '../lib/entities/company-family-run';
import { BRAND_PARENTS, brandParentProposals } from '../lib/entities/company-family';
import { runBodacc, type BodaccEventRow } from '../lib/ingestion/bodacc';
import { runPressReleaseFinancing } from '../lib/ingestion/press-release-financing';
import { LISTING_SOURCES, fetchListingSource, matchListings, type ListingEntry, type ListingSourceKey } from '../lib/ingestion/listings';
import { loadMatchSubjects } from '../lib/ingestion/signal-match';

const OUT = process.env.OUT_DIR ?? './tmp/signal-coverage-v4';
const arg = (k: string) => process.argv.find(a => a.startsWith(`--${k}=`))?.split('=').slice(1).join('=');

async function main() {
  mkdirSync(OUT, { recursive: true });
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const s0 = await loadCoverageState(db);
  const report: Record<string, unknown> = {};
  const stage = (label: string, s: CoverageState, merged = false) => {
    const c = coverageStats(s, { mergedRule: merged });
    report[label] = c;
    console.log(`${label.padEnd(44)} ${c.covered} / ${c.feed} = ${c.pct}%`);
    return c;
  };
  stage('today (prod)', s0);

  // PR #169 pending: brand_parent links (non-Frankfurt brands; Frankfurt parents have no listing yet).
  const pending169 = (await brandProposals(db)).filter(p => !String(p.evidence.parent_listing).startsWith('FWB:'));
  const s1 = cloneState(s0);
  overlaySubsidiaryLinks(s1, pending169);
  stage('+ PR #169 brand_parent links', s1);

  // 209.3 merged rows.
  stage('+ merged-row rule (209)', s1, true);
  const s2 = cloneState(s1);
  const gains: Record<string, Set<string>> = {};
  const covered = (s: CoverageState) => new Set([...s.feed].filter(id => isCovered(id, s, { mergedRule: true })));
  let before = covered(s2);
  const track = (label: string) => {
    const now = covered(s2);
    gains[label] = new Set([...now].filter(id => !before.has(id)));
    before = now;
    stage(`+ ${label}`, s2, true);
  };

  // 209.1 BODACC.
  const subjects = await loadMatchSubjects(db);
  let bodacc: BodaccEventRow[];
  const cache = arg('bodacc-cache');
  if (cache && existsSync(cache)) bodacc = JSON.parse(readFileSync(cache, 'utf8'));
  else {
    const r = await runBodacc(db, { dryRun: true, limit: 10_000, timeBudgetMs: 3_600_000, subjects });
    bodacc = r.rows ?? [];
    report.bodacc_run = { subjects: r.subjects, checked: r.checked, matched: r.matched, companiesWithEvents: r.companiesWithEvents, events: r.events, errors: r.errors.slice(0, 5) };
    writeFileSync(`${OUT}/bodacc-rows.json`, JSON.stringify(bodacc));
  }
  for (const row of bodacc) s2.financing.add(row.company_id);
  track('BODACC capital increases');

  // 209.2 press-release rounds.
  const pr = await runPressReleaseFinancing(db, { dryRun: true, subjects });
  for (const row of pr.rows ?? []) s2.financing.add(row.company_id);
  report.press_release_run = { releases: pr.releases, classified: pr.classified, matched: pr.matched, events: pr.events };
  writeFileSync(`${OUT}/press-release-rows.json`, JSON.stringify(pr.rows ?? []));
  track('press-release financing rounds');

  // 209.4 Frankfurt list + five-letter keys (only matches the old matcher could not make).
  const entries: ListingEntry[] = [];
  for (const k of Object.keys(LISTING_SOURCES) as ListingSourceKey[]) {
    if (k === 'SEC' || k === 'KRX') continue; // CIK-joined / DART-confirmed in prod: unchanged by 209
    try { entries.push(...await fetchListingSource(k)); } catch (e) { console.warn(`${k}: ${(e as Error).message}`); }
  }
  const { matches } = matchListings(subjects, entries);
  const fresh = matches.filter(m => m.entry.exchange === 'FWB' || /five-letter key/.test(m.evidence));
  for (const m of fresh) { s2.listingAny.add(m.companyId); s2.listingLive.add(m.companyId); }
  writeFileSync(`${OUT}/new-listings.csv`, ['company_id,company,exchange,ticker,listed_name,method,evidence',
    ...fresh.map(m => [m.companyId, subjects.find(s => s.id === m.companyId)?.name, m.entry.exchange, m.entry.ticker, m.entry.nameEn, m.method, m.evidence].map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))].join('\n'));
  track('Frankfurt listings + five-letter keys');

  // 209.5 Frankfurt brand parents (Bayer, Merck KGaA, Fresenius Kabi, FMC), parents = the rows just listed.
  const parents = new Map<string, { id: string; name: string; family_id: string | null; listed_name: string }>();
  const byId = new Map(subjects.map(s => [s.id, s]));
  for (const b of BRAND_PARENTS.filter(x => x.exchange === 'FWB')) {
    const m = fresh.find(x => x.entry.exchange === 'FWB' && x.entry.ticker === b.ticker);
    const s = m && byId.get(m.companyId);
    if (s) parents.set(`FWB:${b.ticker}`, { id: s.id, name: s.name, family_id: s.family_id, listed_name: m!.entry.nameEn ?? '' });
  }
  const fwbLinks = brandParentProposals(subjects.map(s => ({ id: s.id, name: s.name, family_id: s.family_id })), parents)
    .filter(p => String(p.evidence.parent_listing).startsWith('FWB:'));
  overlaySubsidiaryLinks(s2, fwbLinks);
  writeFileSync(`${OUT}/fwb-brand-parents.csv`, ['child,parent,brand', ...fwbLinks.map(p => [p.evidence.name, p.evidence.parent_name, p.evidence.brand].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','))].join('\n'));
  track('Frankfurt brand parents');

  report.gains = Object.fromEntries(Object.entries(gains).map(([k, v]) => [k, v.size]));
  report.pending169_links = pending169.length;
  report.fwb_links = fwbLinks.length;
  writeFileSync(`${OUT}/report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
