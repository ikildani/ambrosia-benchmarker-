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
       + licensee tier (top-20 pharma or not) + China-based licensor + platform / multi-asset
       + deal-family (licensing vs acquisition) versions of stage, area, territory and licensee tier
       + linear year trend

Every effect is a partially pooled (ridge / Gaussian random-effect) estimate fitted by backfitting: a level with n
recency-weighted deals moves n / (n + lambda) of the way to its own mean residual. Hyperparameters (lambda for main
effects and interactions, recency half-life, trend on/off) are chosen on the training data only, by grouped 5-fold
CV plus a forward split. The trend is extrapolated at most one year past the last training deal.

Ranges: P10 / P25 / P50 / P75 / P90 come from out-of-fold residuals of the training data, scaled per stage and deal
type (shrunk toward the overall scale), so the band is calibrated on deals the fit did not see. A second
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
  upfront bias is about x0.75). Preclinical upfronts and company acquisitions carry most of that shift.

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
