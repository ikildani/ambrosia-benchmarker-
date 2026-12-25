# Solidus (ambrosia-benchmarker-): notes for every Claude session

Read this before touching deals, companies, counts or migrations. Update the
"In flight" table when you start or finish work that another session could collide with.

## Deal data quality: the standing rule

No synthetic, duplicate, rejected or flagged deal may reach a user-facing count, list,
alert, email or report.

- **Read product surfaces from the `deals_verified` view** (migrations 147, 150, 156), not `deals`.
  Since 156 it shows `verification_status = 'verified'` rows only (no pending, skipped, flagged or rejected),
  and never rows with `duplicate_of` set. `deal_quality_invariants()` (157) must return all zeros; the daily
  deal-data email prints it.
  It applies `is_synthetic = false AND is_canonical IS NOT FALSE AND
  coalesce(verification_status,'') NOT IN ('rejected','flagged')` in the database, with
  `security_invoker` so RLS still applies.
- Write, ingest, dedupe and admin paths use `deals` (the view is read-only).
- Where a query must stay on `deals`, use `applyDealQualityFilter` (lib/entities/resolve.ts)
  or the same three filters inline (the generic helper can hit TS2589 on typed queries).
- The view's `SELECT *` binds columns at creation: after adding a column to `deals`,
  re-run migration 147's `CREATE OR REPLACE VIEW`.
- Dedupe convention: the loser gets `is_canonical = false`, `duplicate_of`, the shared
  `dedupe_group_id`, and a dated note appended to `verification_notes`
  (`[YYYY-MM-DD manual review: ...]`). Never delete deal rows.
- Headline count (lib/deal-stats.ts) = primary-sourced rows in `deals_verified`
  (1,447 on 2026-09-28). `LIVE_DEAL_COUNT` in lib/config/constants.ts is only the fallback.
- Company stats (`companies.deals_last_12mo` etc.) come from `update_company_deal_stats`,
  which applies the same filter, rolls merged entities up to the survivor, and is kept
  current by the `deal_changed_company_stats` trigger (migration 146). Do not recompute
  them in app code.

## Ingestion: flag it, fix it, report it

**Owner rule (Issa, 2026-09-29): a flag is never a request for review.** Every flagged deal is
resolved automatically, and Slack only shows "flagged because X → what was done". The verification
cron hands the deals it flags to the flag-fixer in the same run; the fixer corrects and cites,
retires as a duplicate, or holds the row out of counts and retries, rejecting it after
`MAX_FIX_ATTEMPTS` (3) attempts with no primary document. Report builder:
lib/ingestion/flag-resolution-report.ts. Never post "for review" / "needs review" about deals.

A flagged deal is not parked for a human. It is fixed, and the owner gets a report of
what was flagged and how it was fixed.

- The flag-fixer (lib/ingestion/flag-fixer.ts) runs hourly inside the `deal-verification` cron's :40 pass
  (on demand: `/api/cron/flag-fixer`). It takes flagged deals and
  finds the primary document: SEC or exchange filing, newswire, or the company's own site.
  It extracts the terms, which must be quoted verbatim from the fetched text, and then either:
  - corrects the row from that document, cites it and sets `verified`; or
  - rejects the row as a duplicate of the verified, cited row that already holds the deal; or
  - leaves it flagged as unresolved when no primary document exists.
- The daily report rides on `api-credit-check` at 12:20 UTC (on demand: `/api/cron/deal-fix-report`,
  `?dry=1` for HTML). It emails `ADMIN_NOTIFICATION_EMAIL` the
  fixes (field before -> after, with the source link), duplicates removed, rejections
  and unresolved deals. The source of truth is `remediation_log` with `cron_source = 'flag_fixer'`.
- Never correct a deal from web-search prose or the verifier's notes alone. The
  correction must come from a primary document the code (or you) actually fetched.
- Doing it by hand: same rules. Back up the rows first, append a dated
  `[YYYY-MM-DD flag-and-fix: ...]` note with before -> after, and log to `remediation_log`.

## Duplicates: `is_canonical` is recomputed, so reject the loser

`recompute_deal_dedupe()` runs after every verification pass. It rebuilds `is_canonical`
for every row from party names plus an upfront/total bucket. A duplicate with wrong
money lands in its own group and becomes canonical again, and a manual
`is_canonical = false` does not survive. `duplicate_of` has been set in both directions
in the past, so it cannot be trusted as "this row is the loser".

To retire a duplicate for good, set `duplicate_of = <keeper>` and a note. Since migration 150
(2026-09-28) `deals_verified` excludes any row with `duplicate_of` set and `recompute_deal_dedupe()`
keeps it in the keeper's group and never canonical; `rejected` is no longer required for that.
Unique indexes to watch when correcting a row:
- `idx_deals_dedup` on (licensor, licensee, total) for non-synthetic rows. Rejected rows
  count too, so correct whichever row of the pair will not collide.
- `unique_deal` on (licensor, licensee, asset, date).

## vercel.json is at Vercel's 100-cron cap

A new cron entry fails the deploy. New scheduled work rides on an existing cron: see
`deal-verification` (outcomes, flag-fixer) and `api-credit-check` (inflow check, flag-fix report).

## Migrations

- Check open PRs for the next free number before adding one; two PRs claiming the same
  prefix collide. On 2026-09-28, 144 and 145 were taken by PR #69 (radar); 146 and 147
  by PR #70.
- A migration applied to production ahead of its PR merging must say so in the PR body.

## In flight

| Area | Owner (branch / PR) | Status (2026-09-28) |
|---|---|---|
| S&E one row per program: `duplicate_program` ownership status, rule-ownership trigger, pool view (migration 181); background/placebo rows (182); shared-code company pairs (180) | `fix/duplicate-program-rows` / PR #112 | All applied to production Nov 4 2026; 11,305 arm/dose rows flagged (log step `duplicate_program_20261104`), 260 background/placebo rows (`background_placebo_20261104`), 87 website-text rows `not_a_program` (183, `not_a_program_20261104`); shared-code company merge list `scripts/data/same-company-shared-code-20261104.txt` applied (run `merge-shared-code-20261104`, 415 rows); 43 HKEX clinical programs with a code found nowhere else promoted from `unmatched_clinical` (one-off SQL, evidence `promoted = unmatched_clinical_20261104`; licensed-in and reformulated products held back); merged Nov 5 2026 |
| S&E geography: migration 184 (program country/region filled from the company for every source; `radar_country_region` extended to 126 countries; triggers on clinical_assets and companies), company country from independent evidence (`lib/radar/company-geography.ts`, `scripts/company-geography-fix.ts`), sweep/registry writers stop stamping weak guesses. Partnership recheck queued for 30,098 programs of merge-target companies (log step `partnership_recheck_after_merge_20261106`) | `fix/asset-geography` | Migration 184 written, awaiting apply (confirmation expired twice); geography fix dry run pending; code awaiting merge |
| Deal-terms calculator: calibrated modality multipliers floored at 0.6 (`MODALITY_MULTIPLIER_FLOOR`, lib/benchmarks.ts), thesis job awaits the calibration load, neutral calculator-gap note. #110 (floor + cap + phase-ladder harmonising) was reverted in #114 after late-stage terms ran 2-3x high; theses repriced under #110 re-queued 2026-11-05 (log step `requeue_after_revert_110_20261105`) | PR #115 merged 2026-11-06 | Measured on 340 global licenses: calculator / actual upfront x0.66 before, x0.93 with the floor; theses repriced since the revert re-queued (log step `requeue_after_115_20261105`) |
| Deal-terms calculator, Nov 23 2026: calibrated modality multipliers kept per therapeutic area (`resolveModalityMultiplier`; before, the last area returned overwrote one global map), static per-area override `modalityByTA` (oncology therapeutic vaccine 0.5), monotone phase ladders by weighted isotonic fit (`monotonePhaseLadder`; NDA/approved untouched), Greater China 0.12 → 0.4 with `revenueShare` 0.12 for the peak-sales reference. Backtest: `scripts/terms-backtest.ts` | `fix/engine-phase-segment-calibration` | 253 licenses: within 2x 32% → 36%, MdAE(log) 1.20 → 1.03, China x0.30 → x1.10, Phase 3 x2.6 → x2.2. Europe/Japan multipliers not re-measured; code awaiting merge |
| Deal-terms accuracy gate + live /accuracy: committed fixture of primary-sourced `deals_verified` licenses + active `benchmark_calibrations` (`data/backtest/terms-backtest-fixture.json`, `scripts/terms-backtest-snapshot.ts`), offline backtest over all cleanly mapped territories (`scripts/terms-backtest.ts --fixture`, `lib/backtest/terms-backtest-core.ts`, `setCalibrationRowsForTesting`), CI job `accuracy-gate` vs `data/backtest/terms-backtest-baseline.json` (fails on within-2x -1 pt or MdAE(log) +0.02; refresh with `--write-baseline` in the same PR), /accuracy publishes it (April static corpus archived), monthly refresh PR. Japan 0.09 → 0.14 (`revenueShare` 0.06) | `feat/accuracy-gate` | 252 deals: within 2x 36.9% → 37.3%, MdAE(log) 1.014 unchanged, Japan x0.86 → x1.41 (global x1.30). Europe not measurable (3 deals); us_only looks ~2.5-3x high on 2017+ deals (n=27), unchanged pending owner call; merged 2026-11-25 |
| Calculator results lead with verified comps: "Deals like yours" block at the top of the summary tab (components/results/DealsLikeYours.tsx), `GET /api/deals/verified-comps` reading primary-sourced `deals_verified` rows (lib/comps/verified-comps*.ts: 16-rung ladder by phase / modality / indication / acquisition-vs-license / territory with a plain note when it widens, median and middle half of upfronts), the estimate shown second as "Adjusted for your program" with High / Medium / Low confidence (`computeConfidence`: <3 close comps Low; static or n<10 baseline at most Medium). Free: summary + top 3 deals with sources; Pro/report: full list, CSV, breakdown | `feat/comps-first-results` | PR #137 merged 2026-11-25, no migration. Also: acquisitions ask whole company vs single asset (`acquisitionScope`, `ASSET_PURCHASE_FACTOR` 0.10 of licensing value; 49 asset purchases: company pricing x33, asset pricing pre-approval x1.44 upfront / x0.75 total) |
| Deal quality: competitor alert, Market Pulse, company pages, headline count, `deals_verified` view, company stats | `claude/lsx-email-deliverability-g58r36` / PR #70 | Migrations 146 and 147 applied to production; code awaiting merge |
| Surfaces still reading `deals` with an inline filter: lib/brief/buyer-map.ts, lib/brief/comp-set.ts, lib/outcomes/resolver.ts, lib/ingestion/deal-status.ts, callers of `applyDealQualityFilter` | unowned | Filter is correct; move to `deals_verified` when next touched |
| Flag-and-fix cron + daily report | PR #70 | Code in review; 25-deal manual pilot researched, awaiting owner go-ahead to write |
| rNPV backtest calibration (2/20 within ±35%), red on main | needs owner decision | Thresholds deliberately unchanged. The comparison is risk-adjusted model value vs unrisked headline "up to" totals; see PR #70 notes |
| Backtest corpus (data/comparable-deals-supabase.ts, generated 2026-04-17) | superseded by `feat/accuracy-gate` | Only 78 of its 541 DB rows pass today's quality filter; /accuracy now leads with the live-deal backtest and shows this corpus only as a collapsed archive |
| Radar sections, migrations 144–145 | `feat/radar-credibility` / PR #69 | Open |
| Coverage program 2024→2011: newswire archive walker (lib/ingestion/wire-archive.ts), data-quality worker script, `persistExtractedPressDeal()` refactor; migrations 148 (coverage panel on `deals_verified`), 149 (value-less rows join valued twin's group), 150 (`duplicate_of` rows excluded from `deals_verified`, never canonical) | `feat/coverage-2024-2026` / PR #75 | Migrations 148–150 applied to production 2026-09-28; worker is dispatched by hand (commands in PR #75); three reviewed passes logged in `remediation_log` under `dedupe_review_2026_09_28`, `note_audit_2026_09_28`, `flag_review_2026_09_28` |
| Search & Evaluation UI: mandate composer (typed brief → criteria), grouped facet rail, landscape strip, table type scale, rights filter, peer-rank filter; migrations 154 (rights_available, mandates rights/owner_types, industry default) and 155 (probability sort, percentiles by probability, phase-less rows hidden) | `feat/radar-ui-worldclass` | Migrations 154–155 applied to production 2026-09-29; code awaiting merge. Note: `146_pipeline_pages.sql` / `147_asset_designations.sql` (PR #74) share prefixes with PR #70's 146/147; both applied under distinct ledger names, next free is 156 |
| Daily AI spend guard: every Anthropic call goes through `withSpendGuard`/`guardedFetch` (lib/ai/spend-guard.ts). Lanes per UTC day: interactive (Solidus product, $5 reserved), search (S&E user requests, $1), core + bulk ($6, bulk ≤ $2), plus a one-off backlog allowance ($90 from 2026-10-29, $15/day max: asset-classify $40, preclinical-pipeline $12, pipeline-pages $35). Ledger `ai_spend_daily` (migrations 168–170). Lean throttles: EDGAR backfill drain only, deal-verification :20 slot skipped, classifier 10 req/run (40 + whole industry queue on backlog), preclinical every 6 h (every run on backlog), management intent every 8 h | PRs #90, #91 merged; backlog on `feat/radar-worldclass-backlog` | Migrations 168–170 applied to production. New Anthropic clients must use `withSpendGuard('<source>', opts)` |
| Radar predicted terms: licensing-terms comp pool (`findEnrichedComparableDeals(..., { licensingTermsOnly: true })`: `deals_verified`, no M&A, no partial-territory licenses, phase-anchored strict rung), snake_case TA → deals TA mapping, one headline upfront (lib/radar/terms-headline.ts), QA migration 172 | PR #95 merged 2026-10-29 | Migration 172 applied; all theses marked due 2026-10-29 and rebuilt by the 2-hourly deal-thesis cron |
| Radar drug identity: trusted-key gate on drug links (lib/radar/drug-identity.ts), NCIt lookups (lib/radar/ncit.ts), drug-resolve stops alias snowballing, `marketed_shared` ownership rule, duplicate QA counts unexplained groups only; repair script scripts/radar-drug-identity-fix.ts (dry run by default, `--stage` uploads a plan, applied by `radar_drug_identity_apply(run, limit)`, reverted by `radar_drug_identity_revert(run)`) | PR #96 merged 2026-10-30 | Migration 173 (ledger 173a–e) applied 2026-10-28/29; repair run `drugid_202610291947` applied 2026-10-29 (revert: `radar_drug_identity_revert('drugid_202610291947')`) |
| Company SEC IDs: PHARMA_CIKS regenerated from SEC company_tickers.json (53 corrected, 35 dropped), filer-name check (lib/ingestion/sec-name-match.ts) before sec-xbrl writes revenue or a CIK and before company-financials stores cash/burn; production data fixed under runs `cik_fix_20261030` and `merck_fix_20261030` (log: `company_id_fix_log`, migration 174) | `fix/sec-cik-verify` | Data fix and migration 174 applied to production 2026-10-30; code awaiting merge |
| Program buckets: `isPlaceholderProgramName` (lib/ingestion/preclinical-pipeline.ts) keeps chart groups, pipelines, bare platforms and year-led plans ("Other CNS Discovery Programs", "2026 ADHD program") out of `clinical_assets`; `persistPrograms` records them as skipped disclosures. One-off 2026-11-02: 80 such assets deleted, full rows in `radar_trust_fix_log` (step `placeholder_program_removed_20261102`) | `fix/pipeline-placeholder-programs` | Data fix applied 2026-11-02; code awaiting merge |
| Radar thesis retirement: theses of assets that left `radar_thesis_eligible_assets` are moved to `radar_deal_theses_retired` and deleted by `radar_retire_ineligible_theses()`, called by the `deal-thesis` cron every run (migration 176). One-off 2026-11-02: 10,265 retired (5,735 still priced off acquisition comps) | `fix/radar-thesis-retire` | Migration 176 applied and run on production 2026-11-02; code awaiting merge |
| CT.gov re-check: open trials quiet on CT.gov for a year are re-asked by id about monthly (lib/ingestion/ctgov-recheck.ts) at the end of the `ctgov-sweep` cron once the sweep has caught up; `company_trials.status_checked_at` (migration 175). One-off refresh 2026-10-30: 2,276 trials and 12,771 asset trial-status rows corrected, logged in `company_id_fix_log` (runs `trial_refresh_20261030`, `asset_trial_recalc_20261030`) | `fix/ctgov-recheck` | Migration 175 applied to production 2026-10-30; code awaiting merge |
| Company duplicates: exact-name merge (`scripts/merge-duplicate-companies.ts`, 394 groups / 426 rows) and same-company merge (`scripts/merge-same-company-rows.ts --exclude scripts/data/same-company-exclude-20261102.txt`, 592 plans / 666 rows incl. national affiliates); referencing-column list now includes asset_designations / asset_disclosures | `fix/company-duplicates` | Applied 2026-11-02: runs `merge-exact-20261102` (430 rows) and `merge-same-20261102` (306 rows). Review groups hand-checked 2026-11-03 into `scripts/data/same-company-extra-20261103.txt` (140 plans / 160 rows; run `merge-extra-20261103`, owner applies) |
| SEC revenue: `runXBRLRevenueUpdate` pages companies (was capped at 1,000 rows, so 2 of 180 filers matched), picks the latest full-year fact across revenue tags by period end (`latestAnnualRevenue`), logs instead of skipping >10x jumps; 33 more wrong PHARMA_CIKS dropped, 17 replaced from SEC's ticker list. Data run `cik_fix_20261102` in `company_id_fix_log` (32 companies, their wrong-filer financials and cursor keys) | `fix/sec-revenue-paging` | Data fix and revenue refresh (85 companies) applied 2026-11-02; code awaiting merge |
| Company stats age-out: `refresh_aged_company_deal_stats(p_days)` recomputes companies whose verified deal left the 12-month window (plus any count that no longer matches `deals_verified`); pg_cron job `company-stats-age-out` daily 04:10 UTC (migration 177). First run 2026-11-03 refreshed 63 companies; invariants all zero | `fix/company-stats-age-out` | Migration 177 applied to production 2026-11-03; PR awaiting merge |
| HKEX pipeline reader: latest English annual report of 77 hand-mapped Hong Kong biotechs (`scripts/data/hkex-biotech-map-20261103.json`) through the SEC reader's extraction and persistence (`lib/ingestion/hkex-pipeline.ts`); assets tagged `data_sources = ['hkex_filing']`, form `hkex_annual_report`; manual workflow `hkex-pipeline.yml`; backlog share 'hkex-pipeline' $15 (total $105, owner-approved Nov 3 2026). China CDE is not scraped past its WAF and WHO ICTRP bars commercial reuse | `feat/hkex-pipeline` | Code awaiting merge; first run after merge |
| Pipeline crawler by region: `--regions` / `PIPELINE_CRAWL_REGIONS` limits discovery and crawl to companies whose assets come from those regions (`pipeline_region_targets`, migration 178); scheduled runs target Asia, Middle East, Israel and Latin America with web-search discovery while the pipeline-pages backlog lasts; a fruitless paid search stamps `website_source = 'web_search_none'` | `feat/pipeline-crawl-regions` | Migration 178 applied 2026-11-03; code awaiting merge |
| Generic comparators: `fda_ingredients` (Drugs@FDA) + `radar_generic_comparator_candidates()` (migration 179). One-off 2026-11-03: 552 old-generic assets (e.g. Abbott / Zidovudine) set to `comparator_or_background` and out of the pool; old values in `radar_trust_fix_log` step `generic_comparator_20261103`. Assets whose first trial predates approval or has no date were left alone (originators, licensees). Loader for Drugs@FDA not yet in the repo | `fix/generic-comparators` | Migration 179 (ledger 179–179d) applied 2026-11-03 |
| S&E free company signals: HKEX listing match + announcement-title rules (lib/ingestion/hkex-signals.ts), SEC Form D + 10-K filer search for US companies without a CIK (lib/ingestion/form-d.ts), `company_financing_events`, candidate features in features.ts (not trained). Rides on the `company-financials` cron (every 2 h, mode by UTC hour; `?mode=` / `?dry_run=1`) | `feat/se-company-signals` | Migration 189 written, not applied; backfill modes need owner go-ahead |
| Deal ingestion funnel, Nov 23 2026: extractor replies read from their text blocks (`replyText`, lib/ai/response-text.ts) with thinking off on claude-sonnet-5 (`noThinking`): since Oct 29 a leading thinking block made 4,606 paid extractions read as "not a deal" (2 rows inserted). Per-source spend labels (`ExtractionSource`: edgar-realtime, hkex, hkex-backfill, asx, dart, cninfo, tdnet, mfn, re-extract-pending); inside the $6 background pool $2 is held for `RESERVED_SOURCES` (EDGAR realtime, press releases, deal gate, verification) and exchanges are capped at $1.50 together (`AI_CORE_RESERVE_USD`, `AI_EXCHANGE_DAILY_USD`). Document memory (lib/ingestion/doc-memory.ts, `radar_sync_cursors` rows `docmem:<scope>`, 45-day TTL) so a filing is judged once; free pre-filter (lib/ingestion/deal-prefilter.ts). Verification from the cited primary document first (`verifyPendingFromPrimary` in flag-fixer.ts, `remediation_log.cron_source = 'primary_verify'`, PDFs read with unpdf); Perplexity marked down 12 h after a 401/402/403 (`perplexity_health` cursor) and skipped meanwhile; without it the fixer only attempts primary-cited flagged rows and spends no attempt on the rest. Press releases extract on the lean model (`PRESS_EXTRACTION_MODEL`) | `fix/deal-ingestion-funnel` | No migration; code awaiting merge |
| Revenue-path monitor (lib/monitoring): 11 synthetic checks (auth config, password reset end to end on a `+monitor` account, Stripe prices, checkout session create/expire, webhook delivery vs `processed_webhook_events`, calibrations via anon key + canary calculation, deal/verified freshness, Anthropic/Perplexity key validity without generation, public pages + anonymous /admin gate, DB latency, SendGrid stats). Rides on `api-credit-check` (hourly checks every run; daily checks + Slack digest from 14:20 UTC); Slack only on entering/leaving `fail`; state in `system_config` key `revenue_monitor_state`; on demand `/api/cron/revenue-monitor` | `feat/revenue-path-monitoring` | Code awaiting merge; no migration. Owner: create the monitor account, optionally set `SUPABASE_ACCESS_TOKEN` |
| Buy-side ready: client-ready verification of owner / approval / territory rights with cited evidence (`radar_asset_verifications`, DB CHECK refuses an uncited 'verified'; stale after 90 days or a newly linked deal), buyer shortlists with a tracked pipeline (`radar_buyer_shortlists` / `_items`), quick-deal readiness factors (lib/radar/buyside/readiness.ts, extends `deal_readiness_score`), opt-in AI rights-check draft on the `radar-rights-check` search-lane source, buyer-facing program brief and shortlist PDFs (house style; verified-only by default). Admin-only UI at /radar/buyside and on the asset page. Reads `radar_program_territory_rights` (219) when present | `feat/buyside-ready` | Migration 220 written, not applied; code awaiting merge |
| Older deal-integrity work | `feat/deal-data-integrity` / PR #7 | Open since 2026-09-17; overlaps the rule above, rebase before merging |
