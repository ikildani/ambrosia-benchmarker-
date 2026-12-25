# Deal-term benchmark: model and out-of-sample validation

Two different numbers, measured separately:

| | What it estimates | Where it is measured |
|---|---|---|
| **Deal-term benchmark** (calculator headline upfront / total, P10-P90 range) | What a licensee or acquirer pays, given comparable deals | `scripts/valuation-benchmark.ts`, out of sample (this doc) |
| **Asset rNPV** (`lib/financial/rnpv-engine.ts`) | What the asset is worth on risk-adjusted cash flows | `scripts/run-deal-backtest.ts`, hand-curated corpus, largely in sample (calibration rounds were tuned on it) |

## Data

`data/backtest/valuation-benchmark-fixture.json`, written by `scripts/valuation-benchmark-snapshot.ts` (read-only):
every `deals_verified` row announced 2017-01-01 or later that is primary-sourced (`source_filing_id` or
`press_release_url`), is a license, collaboration, option, co-development or acquisition, and discloses an upfront
or a total value. Rows with an unknown stage are dropped. The fixture also stores the active `benchmark_calibrations`
rows, so the previous calculator is scored with the same overlay production loaded.

## Model (`lib/valuation/deal-term-model.ts`)

Separate fits for ln(upfront, $M) and ln(total deal value, $M):

    mu + stage + deal type + stage x deal type + area + stage x area + modality + territory
       + licensee tier (top-20 pharma or not) + stage x licensee tier [dtm-1.2] + China-based licensor
       + platform / multi-asset
       + deal-family (licensing vs acquisition) versions of stage, area, territory and licensee tier
       + (linear year trend + per-stage trend deviation) x year          [dtm-1.1]

Every effect is a partially pooled (ridge / Gaussian random-effect) estimate fitted by backfitting: a level with n
recency-weighted deals moves n / (n + lambda) of the way to its own mean residual. Hyperparameters (lambda for main
effects and interactions, recency half-life, trend on/off) are chosen on the training data only, by grouped 5-fold
CV plus a forward split. The trend is extrapolated at most one year past the last training deal.

dtm-1.1 (Dec 2026) adds a **per-stage trend deviation** for every stage except discovery, ridge-shrunk toward the
common trend (lambda pseudo-deals of average leverage, `stageTrendLambda`; `stageTrendGroups:
'clinicalAndPreclinical'`). Grouped CV cannot judge a trend (it interpolates between years), so lambda is chosen from
{off, 3, 10, 30} on one-year-ahead forecasts of the last three years *inside* the training window (`forwardScore` in
`lib/valuation/fit.ts`). On the 2017-2024 window it picks 30; on all data it picks 10, with log-slopes (upfront) of
-0.6%/yr common, +19%/yr extra for preclinical, +3-8%/yr for Phase 1-3. That matches what BD teams saw: preclinical
licensing upfronts of $100-350M from top-20 licensees (Gubra -> AbbVie, LEO -> Gilead, Sino Bio -> AstraZeneca,
SanegeneBio -> Genentech) that the flat trend priced at $15-30M.

dtm-1.2 (Dec 24 2026) adds three things, each chosen inside the training window:

- **Stage x licensee tier** (`Hyper.stageTier`, `stage:licenseeTier`, shrunk like the other interactions): the top-20
  premium differs by stage. It is kept only when it lowers the training window's tuning score (grouped CV plus forward
  split); it did in all seven scorecard windows and on all data.
- **Marginal model for unanswered context** (`Hyper.marginalModel`, `TargetFit.marginal`): a second fit without the
  deal-context factors (counterparty tier, licensor origin, platform scope), used when none of those questions is
  answered. Averaging the full model's context effects over the deal mix assumes the context is independent of stage,
  area and deal type; it is not (top-20 licensees buy a different mix of deals). Kept per target when in-window grouped
  CV of no-context predictions prefers it; it did for both targets in every window.
- **Cleaner features**: Chinese licensors are also recognized by name (a Chinese city or province leading the legal
  name, or an established out-licensor such as Hengrui, Hansoh, Kelun or Akeso), since two thirds of deal rows carry
  no licensor country (`isChinaLicensor`); and a deal stored with no therapeutic area takes one from its indication
  when the indication is unambiguous (menopause, contraception, constipation, fungal infections and the like; never
  veterinary products, devices or diagnostics; pain stays out) (`dealTaKey`). That adds 23 deals to calculator scope.

Discovery follows the common trend. A first version gave discovery its own slope too; that slope came out negative
(-9%/yr on 2017-2024), and it made discovery worse both out of sample (2025-26 discovery upfronts x1.81 -> x2.29) and
in the terms-backtest CI gate (median calc/actual x0.49 -> x0.36). This grouping was chosen after seeing that, so it is
informed by the test window. Two points support it: discovery deals are mostly research collaborations whose upfront
is FTE funding rather than an asset price, and the in-window criterion on all data (which includes 2025-26) prefers
the grouping too. With it, 2025-26 discovery upfronts miss by x2.02 (dtm-1.0 x1.81).

**Phase monotonicity** (`calculateDealTerms`): for otherwise identical inputs the headline upfront (every deal type)
and the acquisition total never fall from one phase to the next along discovery -> preclinical -> Phase 1 -> 1/2 -> 2
-> 2/3 -> 3 -> NDA filed. Each quantile is the running maximum over the earlier phases' adjusted headlines. That also
absorbs the rounding wobble of the asset adjustment between phases (the November user-reported bug). Approved assets
are left off the ladder: their deals include regional commercialization licenses and product buyouts that genuinely
pay less than a global Phase 3 deal. License totals are left off for the reason above. The model applies the same
running maximum to Phase 1 -> 2 -> 3.

Ranges: P10 / P25 / P50 / P75 / P90 come from out-of-fold residuals of the training data, scaled per stage and deal
type (shrunk toward the overall scale), so the band is calibrated on deals the fit did not see. Since dtm-1.1 the
standardized quantiles are **weighted split-conformal**: each out-of-fold residual is weighted by its age with a
2-year half-life (`calibrationHalfLife`), the standard fix when exchangeability fails under drift (Barber, Candes,
Ramdas & Tibshirani 2023, "Conformal prediction beyond exchangeability"). The scales stay unweighted. A second
calibration is stored for predictions made without the counterparty answer, which miss by more.

Upfronts (and acquisition totals) are constrained to be non-decreasing from Phase 1 to Phase 3 for the same profile.
License totals are not: in the data, total "biobucks" fall with stage.

Coefficients: `data/deal-term-model.json` (`scripts/fit-deal-term-model.ts`, deterministic). No DB calls at runtime.

## How the calculator uses it (`lib/valuation/calculator-benchmark.ts`)

Headline = model quantiles for the deal's stage, area, modality, deal type, territory and (when answered) likely
licensee tier and licensor origin, times an **asset adjustment**: the previous multiplier engine's result for the
user's inputs divided by its result for a neutral profile with the same stage, area, modality, deal type and
territory. Indication, competitive position, data quality, designations, area-specific questions and custom
assumptions therefore still move the number. That adjustment is not covered by the out-of-sample test (the deal
records do not carry those inputs; only 12-13 test deals carry a calculator indication, too few to judge).

`CalculationResult.dealTermBenchmark` exposes the unadjusted quantiles, the adjustment, the comparable-deal counts
behind the estimate and a confidence level (high: 15+ deals at this stage in this area; medium: 5+ with 30+ at the
stage; low otherwise). All existing result fields are kept; milestones are total minus upfront split by the
existing allocations.

## Validation (`lib/valuation/benchmark.ts`)

- **Time split**: fit on deals announced before 2025-01-01, test on 2025-2026.
- **Grouped CV**: 3 repeats x 5 folds; folds are assigned by group, where a group joins rows about the same asset or
  the same counterparties in the same year (`groupIds`), so no asset is in both train and test.
- Scores on the log scale: median |log error| (as a x factor), share within +/-25%, +/-50% and 2x, median signed log
  error (bias) and P10-P90 coverage, by stage, area, modality and deal type, for upfront and total.
- Methods: previous calculator (`calculateLegacyDealTerms`, fixture calibration overlay pinned, neutral inputs; see
  the mapping notes in `lib/valuation/benchmark-adapters.ts`), rNPV engine as the corpus harness calls it, global /
  stage / stage x deal-type medians, and the model with all features or with calculator inputs only.

Caveats, measured:
- The previous calculator's calibration rows were fitted on deals that include the test years, which favors it.
- 2025-2026 deals were larger than the earlier trend: every method prices them low on average (the model's median
  upfront bias was about x0.75 in dtm-1.0 and x0.78 in dtm-1.1). Preclinical upfronts and company acquisitions carry most of that shift.

Results: `data/backtest/valuation-benchmark-report.json` (full, by segment) and `data/deal-term-accuracy.json`
(headline numbers read by the calculator and `/accuracy`).

CI: `__tests__/lib/valuation-benchmark-regression.test.ts` re-runs the time split offline and fails if the model's
out-of-sample median log error rises by more than 0.03, if it stops beating the naive medians, or if coverage leaves
70-90%. `__tests__/lib/deal-term-model.test.ts` holds golden predictions.

## Refresh

    npx tsx scripts/valuation-benchmark-snapshot.ts   # needs NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
    npx tsx scripts/fit-deal-term-model.ts
    npx tsx scripts/valuation-benchmark.ts --write --segments

Commit the fixture, coefficients, report and summary together, and update the golden values in the same PR.

## Scorecard (`lib/valuation/scorecard.ts`, `scripts/deal-term-scorecard.ts`)

One 0-100 number with the discipline of the Search & Evaluation scorecard (`lib/radar/qa/scorecard.ts`): each metric
is linear between a strict "poor" anchor (0) and a "world-class" anchor (100), clamped; a metric below its minimum
sample, or not measurable, scores 0. Dimension = mean of its metrics; overall = weighted mean. Every number is
computed on deals the fit never saw, with hyperparameters re-tuned inside each training window:

- **Time split**: fit on deals announced through 2024-12-31, test on 2025-2026.
- **Rolling origin**: for each year Y in 2021-2026, fit on deals before Y, test on Y; pooled.
- **Scope**: deals the live calculator can take as inputs (one of its 12 areas, a known stage, a deal type it
  offers). Each test deal is priced twice: with the deal-context answers (counterparty tier, licensor origin,
  platform scope) and without them, as a user who skips those questions would see it.

| Dimension (weight) | Metric | Poor (0) | World-class (100) |
|---|---|---|---|
| Accuracy (35%) | Median abs. log error, upfront / total, time split, with and without deal context; same on the rolling origin | x4.0 | x1.5 |
| Calibration (20%) | P10-P90 coverage distance from 80%, time split and rolling origin | 15 pts | 2 pts |
| | Share below P10 / above P90, distance from 10% (each tail separately) | 10 pts | 2 pts |
| | Sharpness: median P90/P10, scored only while coverage is 72-88% | x100 | x5 |
| Segments (20%) | Upfront median abs. log error: preclinical, Phase 1, 2, 3, acquisitions, acquisitions without the acquirer, China-originated, platform / collaboration (min 15 deals each) | x4.0 | x1.5 |
| Recency (10%) | abs. median log error on the latest test year (upfront, total) and over the rolling origin | x2.0 off | x1.1 off |
| rNPV engine (5%) | rNPV engine upfront miss on the time split (comparables pool = training deals only) | x4.0 | x1.5 |
| Inputs (10%) | Share of all primary-sourced deals in the snapshot the calculator can price | 50% | 95% |

Why these anchors:

- **x4.0 = poor.** One global median for every deal misses 2025-26 upfronts by x3.7 and a stage median by x4.3
  (time split, same deals). A calculator no better than that carries no information.
- **x1.5 = world-class.** Valuation by multiples for *public* companies, with audited financials and liquid prices,
  has a median absolute error of about 25% (Alford 1992; Liu, Nissim & Thomas 2002), i.e. x1.25-1.3. A private
  licensing negotiation carries more idiosyncrasy (competitive tension, the licensor's cash runway, data-room
  findings), so a strong BD team with full asset knowledge landing within +/-50% for the typical deal is the
  practical ceiling. No deal-term product we know of publishes a better out-of-sample figure.
- **Calibration.** A P10-P90 band should hold 80% of outcomes with 10% in each tail; with ~1,200 scored intervals
  the sampling error is about +/-1.2 pts, so 2 pts is "indistinguishable from perfect". Tails are scored separately
  because a band can hit 80% while missing all on one side (dtm-1.0: 6% below, 16% above).
- **Sharpness.** x5 is the width a calibrated forecaster with a x1.5 typical miss would have (normal residual,
  sigma = ln 1.5 / 0.674); x100 is roughly the unconditional spread of upfronts. Width counts only while coverage
  stays near 80%, so narrowing the band cannot buy points.
- **Recency.** A systematic x2 miss on the latest year means the model is pricing a different market; within
  x1.1 is below what the test sample can resolve.
- **Inputs.** Deals the calculator cannot take (an area it does not offer, or a record without a stage) are deals
  it cannot help with; 95% would leave only genuinely unusual records out.

Runs are persisted to `data/deal-term-scorecard.json` (latest run with raw stats and every metric, plus history) and
shown on /accuracy. `npx tsx scripts/deal-term-scorecard.ts --write` refreshes it; `--legacy` scores the dtm-1.0
procedure and `--dtm-1.1` the dtm-1.1 procedure for comparisons; `--skip-rnpv` leaves out the (slow) rNPV engine.

### dtm-1.0 -> dtm-1.1, measured (fixture 2026-11-30, same harness)

| Metric | dtm-1.0 | dtm-1.1 |
|---|---|---|
| **Overall** | **46.5** | **50.1** |
| Upfront typical miss, 2025-26, context given | x2.81 | x2.66 |
| Total typical miss, 2025-26, context given | x2.39 | x2.22 |
| Upfront, counterparty not given | x3.32 | x3.22 |
| Total, counterparty not given | x2.98 | x2.61 |
| Rolling origin upfront / total | x2.96 / x2.25 | x2.95 / x2.23 |
| P10-P90 coverage (below / above) | 78.2% (6.1% / 15.7%) | 81.0% (5.6% / 13.3%) |
| Preclinical upfront | x5.32 | x3.89 |
| Platform / collaboration upfront | x2.93 | x2.59 |
| China-originated upfront | x2.84 | x3.13 (worse) |
| Acquisitions upfront (acquirer given / not) | x3.98 / x8.68 | x3.87 / x8.43 |
| Discovery upfront (not a scorecard segment; context given / not) | x1.81 / x2.63 | x2.02 / x2.78 (worse) |
| Latest-year (2026) bias, upfront / total | 32% low / 25% low | 35% low / 16% low |
| 2025-26 median bias, upfront / total | x0.75 / x0.78 | x0.78 / x0.84 |

**Terms-backtest CI gate** (`data/backtest/terms-backtest-fixture.json`, 252 priced licenses 2023-01 to 2026-09,
committed baseline unchanged): within 2x 34.9% -> 34.5%, MdAE(log) 0.996 -> 1.009. That passes (tolerances 1 point /
0.02). Every deal in that fixture is inside both committed models' fit windows, so the gate is an in-sample check, and
it prices every deal at today's market level. With per-deal-year pricing the first dtm-1.1 version already beat dtm-1.0
(33.3% vs 32.5% within 2x; 0.998 vs 1.017). On the fixture's 2025-26 deals priced by time-split fits (fit before 2025)
it also beat dtm-1.0 (34.4% vs 33.6%; 1.079 vs 1.099). Small in-sample segments still differ: discovery median ratio
x0.39 (x0.49), Japan x4.7 (x4.0, n=10).

Tried and rejected (each failed to improve the time split, or improved one target while hurting the other; numbers
on the fixed dtm-1.0 hyperparameters):

- Market-cycle level shift (shrunken mean residual of the last 1-2 training years), chosen on in-window forward
  splits: the selection picked "off" for the time split; no change.
- One-year-ahead ("forward") conformal calibration instead of out-of-fold: coverage unchanged, upfront miss
  x2.81 -> x2.90.
- Three-level counterparty tier (top 20 / other large groups / smaller): total x2.39 -> x2.24 and acquisitions
  x3.98 -> x3.30, but upfront x2.81 -> x2.89 and China-originated x2.84 -> x3.83. Not shipped.
- Averaging an unknown counterparty over the deal family's own tier mix, and pricing it as a mixture of per-tier
  predictions: no gain (x3.32 -> x3.34 / x3.51 upfront without counterparty).
- Stage x modality and area x modality interaction cells: total better, rolling-origin upfront worse.
- Trend deviations by deal family, or by stage x family: worse than by stage.
- Discovery and preclinical sharing one trend deviation: the in-window selection then turns the stage trend off
  (scorecard 47.2, the calibration change alone).

### dtm-1.1 -> dtm-1.2, measured (fixture 2026-12-24, same harness)

The Dec 24 snapshot has 1,765 deals (1,696 on Nov 30), and its 2025-26 test deals are harder: the same dtm-1.1
procedure scores 50.5 on it (50.1 on Nov 30). Both columns below are on the Dec 24 fixture; the dtm-1.1 column uses
the dtm-1.1 features (China by country fields only, no area from indication).

| Metric | dtm-1.1 | dtm-1.2 |
|---|---|---|
| **Overall** | **50.5** | **53.9** |
| Accuracy / calibration / segments / recency / rNPV / inputs | 40.6 / 76.4 / 30.1 / 79.7 / 0.2 / 70.3 | 42.8 / 80.3 / 33.7 / 88.0 / 0 / 73.2 |
| Upfront typical miss, 2025-26, context given | x2.89 | x2.85 |
| Total typical miss, 2025-26, context given | x2.25 | x2.25 |
| Upfront / total, counterparty not given | x3.23 / x2.61 | x3.32 / x2.36 |
| Rolling origin upfront / total (context given) | x2.92 / x2.30 | x2.85 / x2.30 |
| Rolling origin upfront / total, counterparty not given (not a scorecard metric) | x3.30 / x2.46 | x3.18 / x2.34 |
| P10-P90 coverage, distance from 80% (below / above tail distance from 10%) | 0 pts (3.5 / 3.5) | 0.7 pts (3.1 / 2.4) |
| Band width, median P90/P10 | x56 | x55 |
| Phase 1 / Phase 3 upfront | x2.71 / x2.66 | x2.55 / x2.64 |
| Preclinical upfront | x3.95 | x3.92 |
| Acquisitions upfront (acquirer given / not) | x4.11 / x8.89 | x3.98 / x7.19 |
| China-originated upfront (segment on each version's own definition) | x3.04 | x2.25 |
| Platform / collaboration upfront | x2.46 | x2.38 |
| Latest-year (2026) bias, upfront / total | 29% low / 17% low | 22% low / 14% low |
| Deals in calculator scope | 81.6% | 82.9% |

Where each part comes from (harness runs adding one change at a time, rNPV pinned):

- Recognizing Chinese licensors by name: +0.6, almost all of it from the China segment's membership (73 test deals
  instead of 53). On the 53 deals both definitions call Chinese, the upfront miss is about the same (x3.04 -> x3.14
  without the other changes), so this is a correctness fix for the feature and the segment, not a pricing gain.
- Marginal model: +1.0. Totals priced without the counterparty improve a lot (x2.61 -> x2.32) and acquisitions
  without the acquirer x8.9 -> x7.2. Upfronts without the counterparty look worse on the time split (x3.19 -> x3.33),
  but better over the six rolling-origin years (x3.30 -> x3.18 on 886 deals), so the in-window choice was left alone.
  Using it for totals only would score 53.1 instead of 53.2 and loses the rolling-origin upfront gain.
- Stage x licensee tier: +1.1, and it improves both protocols: upfront x2.90 -> x2.85 on the time split and
  x2.92 -> x2.86 on the rolling origin, total x2.26 -> x2.21, Phase 1 x2.71 -> x2.54.
- Area from indication: inputs +2.9 points; the rest of the scorecard moves by noise (it adds training deals too).
- `valuation-benchmark.ts` now skips a deal the previous calculator throws on (an approved small-molecule rosacea
  profile whose multipliers round its median to $0, "Invalid calculation") instead of crashing.

**Terms-backtest CI gate** (252 priced licenses 2023-01 to 2026-09, baseline refreshed in this PR): within 2x
34.5% -> 38.1%, MdAE(log) 1.009 -> 0.959, median calc/actual x1.11 -> x1.13; China x1.94 -> x1.03 (n=19), Japan
x4.7 -> x3.5 (n=10), discovery x0.39 -> x0.60. As before, every deal in that fixture is inside the committed model's
fit window, so this is an in-sample check.

Tried and rejected in dtm-1.2:

- Territory x China-licensor interaction (`chinaTerritory`): with in-window selection it was picked in few windows
  (+0.1 overall); forced on, +0.4 but preclinical upfront on the rolling origin got worse (x3.43 -> x3.68).
- China trend deviation (`chinaTrendLambda`, chosen on in-window one-year-ahead forecasts; it picks 10 on the time
  split): +0.5 overall on top of the kept changes, but it does not help the deals it is meant for (China segment
  x2.38 -> x2.40), the rolling origin is unchanged (x2.86 / x2.29), and the gain is a reshuffle: preclinical
  x3.92 -> x3.60 against Phase 2 x2.04 -> x2.26, Phase 3 x2.64 -> x2.87 and acquisitions x4.00 -> x4.49. Not
  shipped. Both China options remain in the code, off by default, for later experiments.

Still open, measured: the 2026 upfront level (22% low on the time split in dtm-1.2; 10% low on the rolling origin, which is the
horizon production actually forecasts), preclinical upfronts (x3.9, priced 40% low), and acquisitions (x4.0 with
the acquirer, x7.2 without: the buyer's size decides an acquisition price, and "top-20 or not" is too coarse; 2025-26
buyers outside the top 20 range from micro-caps paying under $1M to Ipsen, BioMarin or Genmab paying $0.3-8B). A
three-level counterparty answer (top 20 / other large groups / smaller) measured x3.98 -> x3.30 on acquisitions in
dtm-1.0 testing; it needs a calculator question with that third option before it can ship. Coverage is capped by
175 snapshot rows with an unknown stage (10% of the universe): those need the stage filled from a primary document,
not inferred.
