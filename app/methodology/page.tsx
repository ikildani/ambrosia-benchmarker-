import Link from 'next/link';
import accuracyJson from '@/data/deal-term-accuracy.json';
import type { AccuracySummary as DealTermAccuracy } from '@/lib/valuation/benchmark';

import AmbrosiaLogo from '@/components/AmbrosiaLogo';
import { DEAL_STATS } from '@/lib/config/constants';
import { getLiveDealStats } from '@/lib/deal-stats';
import { ENGINE_VERSION } from '@/lib/financial/calculation-version';
import { staticBenchmarks } from '@/lib/benchmarks';
import { recencyWeight } from '@/lib/financial/calibration';
import { COMP_MATCH_WEIGHTS, COMP_MAX_SCORE, MIN_POOL_BEFORE_RELAX } from '@/lib/comparable-scoring';
import { runMonteCarlo } from '@/lib/financial/monte-carlo';
import type { RNPVInput } from '@/lib/financial/types';
import { loadAccuracyData } from '@/lib/accuracy-dashboard-data';
import { createServiceClient } from '@/lib/supabase/server';
import { getAccuracySummary } from '@/lib/outcomes/statements';
import type { AccuracySummary } from '@/lib/outcomes/statements';
import { ResolvedOutcomesSection } from '@/components/methodology/ResolvedOutcomesSection';

/** Out-of-sample deal-term benchmark headline numbers (scripts/valuation-benchmark.ts --write). */
const oos = accuracyJson as unknown as DealTermAccuracy;

// Server component: every number below is read from the engine or its data
// files at render time, so this page cannot drift from the code.

/**
 * Scenario weights are phase-dependent inside the Monte Carlo engine
 * (lib/financial/monte-carlo.ts, getScenarioConfigs). The function is not
 * exported, so we ask the engine directly with a minimal input at a tiny
 * iteration count and read the weights it reports back.
 */
function scenarioWeightsForPhase(phase: RNPVInput['phase']) {
  const rnpvInput: RNPVInput = {
    phase,
    therapeuticArea: 'oncology',
    modality: 'smallMolecule',
    indication: 'nsclc',
    territory: 'global',
    peakSalesEstimate: { low: 500, median: 1000, high: 1500 },
    competitivePosition: 'differentiated',
    dataQuality: 'standard',
    regulatoryDesignations: { breakthrough: false, fastTrack: false, orphan: false, prime: false },
  };
  const result = runMonteCarlo({ rnpvInput, iterations: 50 });
  const b = result.scenario_breakdown;
  return b ? { bear: b.bear.weight, base: b.base.weight, bull: b.bull.weight } : null;
}

const SCENARIO_STAGES: { label: string; phases: string; phase: RNPVInput['phase'] }[] = [
  { label: 'Early stage', phases: 'Discovery, preclinical, Phase 1', phase: 'preclinical' },
  { label: 'Mid stage', phases: 'Phase 1/2, Phase 2, Phase 2/3', phase: 'phase2' },
  { label: 'Late stage', phases: 'Phase 3, NDA/BLA filed, approved', phase: 'phase3' },
];

const pctLabel = (x: number) => `${Math.round(x * 100)}%`;
const signedPctLabel = (x: number) => {
  const v = Math.round(x * 100);
  return `${v > 0 ? '+' : ''}${v}%`;
};

/** Live ledger summary; an empty summary when the service client or table is unavailable. */
async function loadResolvedOutcomes(): Promise<AccuracySummary> {
  try {
    return await getAccuracySummary(createServiceClient());
  } catch (e) {
    console.warn('[Outcomes] methodology summary unavailable:', e instanceof Error ? e.message : e);
    return { computedAt: null, minN: 10, sources: [] };
  }
}

export default async function MethodologyPage() {
  const stats = await getLiveDealStats();
  const scenarioTable = SCENARIO_STAGES.map(s => ({ ...s, weights: scenarioWeightsForPhase(s.phase) }));
  const w24 = recencyWeight(2024, 2026); // weight of a deal signed 24 months before the reference year
  const w60 = recencyWeight(2021, 2026);
  const accuracy = loadAccuracyData();
  const resolved = await loadResolvedOutcomes();
  const backtestRunAt = accuracy?.runAt ? accuracy.runAt.slice(0, 10) : null;
  const { version: benchmarksVersion, lastUpdated: benchmarksUpdated } = staticBenchmarks.metadata;

  return (
    <>
    <main className="min-h-screen bg-gradient-to-b from-slate-50 to-white dark:from-slate-900 dark:to-slate-800">
      {/* Header */}
      <header className="bg-white/95 dark:bg-slate-900/95 backdrop-blur-lg border-b border-slate-200/80 dark:border-slate-700 sticky top-0 z-40">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16 sm:h-18">
            <Link href="/" className="flex items-center">
              <AmbrosiaLogo variant="auto" height={40} />
            </Link>
            <Link
              href="/calculator"
              className="text-sm font-semibold text-white dark:text-slate-900 bg-slate-900 dark:bg-white hover:bg-slate-800 dark:hover:bg-slate-100 transition-colors px-4 py-2.5 min-h-11 inline-flex items-center rounded-xl whitespace-nowrap"
            >
              Benchmark a deal
            </Link>
          </div>
        </div>
      </header>

      {/* Content */}
      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-12 lg:py-16">
        {/* Page Header */}
        <div className="mb-10 sm:mb-14">
          <p className="text-sm font-semibold text-blue-700 dark:text-blue-400 uppercase tracking-wider mb-3">How We Build Our Benchmarks</p>
          <h1 className="text-3xl sm:text-4xl lg:text-5xl font-bold text-slate-900 dark:text-white mb-4">
            Methodology
          </h1>
          <p className="text-lg text-slate-600 dark:text-slate-300 max-w-3xl">
            Our benchmarks are built on {stats.totalDealsDisplay} disclosed biopharma transactions{stats.fallback ? '' : `, ${stats.verifiedDeals.toLocaleString()} of them verifier-confirmed against a primary source,`} sourced from regulatory filings, public disclosures, and proprietary intelligence. Here&apos;s how we turn raw data into actionable deal intelligence.
          </p>
          <div className="mt-5 inline-flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-4 py-2.5 text-sm text-slate-600 dark:text-slate-300">
            <span>Engine <span className="font-mono text-slate-900 dark:text-white">v{ENGINE_VERSION}</span></span>
            <span className="text-slate-300 dark:text-slate-600">·</span>
            <span>Benchmarks <span className="font-mono text-slate-900 dark:text-white">v{benchmarksVersion}</span>, updated <span className="font-mono text-slate-900 dark:text-white">{benchmarksUpdated}</span></span>
            <span className="text-slate-300 dark:text-slate-600">·</span>
            <span>
              Backtest last run{' '}
              <span className="font-mono text-slate-900 dark:text-white">{backtestRunAt ?? 'not yet published'}</span>
            </span>
          </div>
          {backtestRunAt && backtestRunAt < benchmarksUpdated && (
            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
              The benchmark tables were updated after the last backtest run; published accuracy figures on{' '}
              <Link href="/accuracy" className="underline">/accuracy</Link> reflect the {backtestRunAt} run.
            </p>
          )}
        </div>

        {/* Sections */}
        <div className="prose prose-slate dark:prose-invert max-w-none space-y-12">

          {/* Data Foundation */}
          <section>
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-teal-50 dark:bg-teal-900/30 flex items-center justify-center">
                <svg className="w-5 h-5 text-blue-700 dark:text-blue-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4" />
                </svg>
              </div>
              <h2 className="text-2xl font-bold text-slate-900 dark:text-white !mt-0 !mb-0">Data Foundation</h2>
            </div>
            <p className="text-slate-600 dark:text-slate-300">
              Every benchmark in our platform is grounded in real, publicly disclosed transactions. Our database encompasses {stats.totalDealsDisplay} biopharma deals spanning {stats.earliestYear} through {stats.latestYear}, covering {stats.therapeuticAreas} therapeutic areas, licensors in {stats.licensorCountries} countries, 5 deal structures, and 15+ modalities. Counts refresh from the live corpus every 15 minutes.
            </p>
            <div className="grid sm:grid-cols-2 gap-4 not-prose mt-6">
              {[
                { label: 'Disclosed Transactions', value: stats.totalDealsDisplay, sub: stats.fallback ? 'Licensing, acquisitions, collaborations, options, co-development' : `${stats.verifiedDeals.toLocaleString()} verifier-confirmed · ${stats.citedDeals.toLocaleString()} with a primary-source citation` },
                { label: 'Company Profiles', value: DEAL_STATS.TOTAL_COMPANIES, sub: 'Pharma, biotech, and specialty companies tracked' },
                { label: 'Therapeutic Areas', value: String(stats.therapeuticAreas), sub: 'Oncology through rare disease and women\'s health' },
                { label: 'Primary Sources', value: `${stats.sourceTypes}`, sub: 'SEC EDGAR, HKEX, TDnet, ASX, SSE/SZSE, MFN, press wires, agency databases' },
              ].map(s => (
                <div key={s.label} className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-4">
                  <div className="text-2xl font-bold text-blue-700 dark:text-blue-400">{s.value}</div>
                  <div className="text-sm font-semibold text-slate-800 dark:text-slate-200">{s.label}</div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">{s.sub}</div>
                </div>
              ))}
            </div>
            <h3 className="text-lg font-semibold text-slate-800 dark:text-slate-200 mt-8">Primary Sources</h3>
            <ul className="text-slate-600 dark:text-slate-300">
              <li><strong>SEC Regulatory Filings</strong> — 8-K material definitive agreements, the filings companies are legally required to submit when entering material licensing, collaboration, or acquisition agreements</li>
              <li><strong>FTC Premerger Filings</strong> — Hart-Scott-Rodino Act filings and Federal Trade Commission merger review actions that capture deal activity above reporting thresholds</li>
              <li><strong>Press Release Wires</strong> — Deal announcements from global press distribution networks, filtered for biopharma relevance and financial term disclosure</li>
              <li><strong>Regulatory Agency Databases</strong> — FDA, EMA, and other regulatory body approval and authorization records that signal commercial-stage deal activity</li>
              <li><strong>Clinical Trial Registries</strong> — Partnership and sponsor changes in registered clinical trials that indicate underlying licensing or collaboration agreements</li>
              <li><strong>Proprietary Intelligence Feeds</strong> — Web-wide deal monitoring that captures announcements from industry conferences, investor presentations, and non-US company disclosures</li>
            </ul>
          </section>

          {/* Benchmarking Methodology */}
          <section>
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-900/30 flex items-center justify-center">
                <svg className="w-5 h-5 text-indigo-600 dark:text-indigo-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 7h6m0 10v-3m-3 3h.01M9 17h.01M9 14h.01M12 14h.01M15 11h.01M12 11h.01M9 11h.01M7 21h10a2 2 0 002-2V5a2 2 0 00-2-2H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                </svg>
              </div>
              <h2 className="text-2xl font-bold text-slate-900 dark:text-white !mt-0 !mb-0">Benchmarking Engine</h2>
            </div>
            <p className="text-slate-600 dark:text-slate-300">
              Raw transaction data is transformed into actionable benchmarks through a multi-factor quantitative model that adjusts for the variables that matter most in deal structuring.
            </p>
            <h3 className="text-lg font-semibold text-slate-800 dark:text-slate-200">Comparable Matching</h3>
            <p className="text-slate-600 dark:text-slate-300">
              Comparable transactions are ranked with an additive match score, not a regression. Each candidate deal earns points for every dimension it shares with your asset, and the top-scoring deals become the comparable set. The weights below are read directly from the scoring code:
            </p>
            <div className="not-prose mt-4 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th className="py-2 pr-4 font-medium">Dimension</th>
                    <th className="py-2 pr-4 text-right font-medium">Points</th>
                  </tr>
                </thead>
                <tbody className="text-slate-700 dark:text-slate-300">
                  {[
                    ['Same therapeutic area', COMP_MATCH_WEIGHTS.ta],
                    ['Same clinical phase', COMP_MATCH_WEIGHTS.phase],
                    ['Adjacent phase (±1 step)', COMP_MATCH_WEIGHTS.adjacentPhase],
                    ['Same modality', COMP_MATCH_WEIGHTS.modality],
                    ['Same indication', COMP_MATCH_WEIGHTS.indication],
                    ['Same deal structure', COMP_MATCH_WEIGHTS.dealType],
                    ['Recency (current year full points, prior year half)', COMP_MATCH_WEIGHTS.recency],
                    ['Verifier-confirmed against a primary source', COMP_MATCH_WEIGHTS.verified],
                  ].map(([label, pts]) => (
                    <tr key={String(label)} className="border-t border-slate-200 dark:border-slate-700">
                      <td className="py-2 pr-4">{label}</td>
                      <td className="py-2 pr-4 text-right font-mono">{pts}</td>
                    </tr>
                  ))}
                  <tr className="border-t border-slate-300 dark:border-slate-600 font-semibold">
                    <td className="py-2 pr-4">Maximum score</td>
                    <td className="py-2 pr-4 text-right font-mono">{COMP_MAX_SCORE}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="text-slate-600 dark:text-slate-300">
              A legacy vector-similarity search exists on the Pro API but is not part of the calculator&apos;s comparable selection.
            </p>
            <p className="text-slate-600 dark:text-slate-300">
              A deal must share your therapeutic area and at least one of phase, adjacent phase, or indication to qualify. If fewer than {MIN_POOL_BEFORE_RELAX} deals qualify, the filter relaxes to therapeutic area + modality, then therapeutic area alone, so you always see the closest available comparables and the panel tells you which rung was used.
            </p>
            <p className="text-slate-600 dark:text-slate-300">
              Benchmark statistics computed from those comparables (medians and percentile ranges) are recency-weighted with an exponential decay: each deal&apos;s weight is 0.5 raised to (years since signing ÷ 2.5). A deal signed 24 months ago therefore carries {w24.toFixed(2)}× the weight of a deal signed this year (current deals have roughly {(1 / w24).toFixed(1)}× the influence), and a deal from five years ago carries {w60.toFixed(2)}×. Older deals still count, they just count less.
            </p>
            <h3 className="text-lg font-semibold text-slate-800 dark:text-slate-200">Monte Carlo Simulation</h3>
            <p className="text-slate-600 dark:text-slate-300">
              Every calculation runs 10,000 Monte Carlo iterations. Each iteration first draws a macro scenario (bear, base, or bull) and then samples probability of success, peak sales, discount rate, and timing around that scenario. Scenario weights depend on development stage, because late-stage assets have tighter outcome distributions. The table below is read from the engine at render time:
            </p>
            <div className="not-prose mt-4 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th className="py-2 pr-4 font-medium">Stage</th>
                    <th className="py-2 pr-4 text-right font-medium">Bear</th>
                    <th className="py-2 pr-4 text-right font-medium">Base</th>
                    <th className="py-2 pr-4 text-right font-medium">Bull</th>
                  </tr>
                </thead>
                <tbody className="text-slate-700 dark:text-slate-300">
                  {scenarioTable.map(row => (
                    <tr key={row.label} className="border-t border-slate-200 dark:border-slate-700">
                      <td className="py-2 pr-4">
                        <div className="font-medium">{row.label}</div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">{row.phases}</div>
                      </td>
                      <td className="py-2 pr-4 text-right font-mono">{row.weights ? pctLabel(row.weights.bear) : '—'}</td>
                      <td className="py-2 pr-4 text-right font-mono">{row.weights ? pctLabel(row.weights.base) : '—'}</td>
                      <td className="py-2 pr-4 text-right font-mono">{row.weights ? pctLabel(row.weights.bull) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-slate-600 dark:text-slate-300">
              This produces probability-adjusted ranges rather than single-point estimates, reflecting the inherent variability across different market conditions and negotiation outcomes.
            </p>
            <h3 className="text-lg font-semibold text-slate-800 dark:text-slate-200">Risk-Adjusted NPV</h3>
            <p className="text-slate-600 dark:text-slate-300">
              rNPV analysis incorporates phase-specific probability of success rates, indication-specific modifiers (biomarker validation, regulatory precedent, competitive density, modality risk), and scenario bridges that quantify dollar-impact risks like competitor entry, payer restrictions, and label expansion potential.
            </p>
          </section>

          {/* Data Quality */}
          <section>
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 flex items-center justify-center">
                <svg className="w-5 h-5 text-emerald-600 dark:text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
                </svg>
              </div>
              <h2 className="text-2xl font-bold text-slate-900 dark:text-white !mt-0 !mb-0">Data Quality & Freshness</h2>
            </div>
            <p className="text-slate-600 dark:text-slate-300">
              Stale data produces misleading benchmarks. Our automated ingestion pipeline processes new regulatory filings and deal announcements multiple times per day, ensuring benchmarks reflect the latest market activity.
            </p>
            <div className="not-prose mt-6 space-y-3">
              {[
                { label: 'Confidence Threshold', desc: 'Every transaction is scored for extraction confidence. Deals below 75/100 are excluded from the live calibration tables that feed the phase baselines. The comparable panel shows every disclosed, non-rejected deal, including pending ones, and labels each deal\'s verification status.' },
                { label: 'Source Verification', desc: 'Deals are cross-referenced against original source documents. Financial terms are only marked as disclosed when explicitly stated in filings or press releases.' },
                { label: 'Continuous Updates', desc: 'Our pipeline ingests from SEC filings, FTC premerger databases, press releases, and regulatory databases on automated schedules — some daily, some weekly — depending on source update frequency.' },
                { label: 'Deduplication', desc: 'Multi-key conflict resolution prevents the same deal from appearing twice, even when announced via different sources or amended in subsequent filings.' },
              ].map(item => (
                <div key={item.label} className="flex gap-3 p-4 bg-emerald-50/50 dark:bg-emerald-900/10 rounded-xl border border-emerald-100 dark:border-emerald-800/30">
                  <svg className="w-5 h-5 text-emerald-500 mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                  </svg>
                  <div>
                    <div className="text-sm font-semibold text-slate-800 dark:text-slate-200">{item.label}</div>
                    <div className="text-sm text-slate-600 dark:text-slate-400">{item.desc}</div>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Accuracy: backtest (historical) and resolved outcomes (live) */}
          <section>
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-900/30 flex items-center justify-center">
                <svg className="w-5 h-5 text-blue-700 dark:text-blue-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                </svg>
              </div>
              <h2 className="text-2xl font-bold text-slate-900 dark:text-white !mt-0 !mb-0">Measured Accuracy</h2>
            </div>
            <p className="text-slate-600 dark:text-slate-300">
              Three measurements, kept separate because they answer different questions. The deal-term benchmark asks how well the calculator&apos;s upfront and total deal value predict deals it never saw. The rNPV backtest asks how the asset-value engine compares with disclosed upfronts. The resolved-outcomes ledger asks how the ranges we actually issued compared with what was later signed.
            </p>

            <h3 className="text-lg font-semibold text-slate-800 dark:text-slate-200">Deal-term benchmark (out of sample)</h3>
            <p className="text-slate-600 dark:text-slate-300">
              The calculator&apos;s headline upfront and total come from a partial-pooling model of log upfront and log total deal value across stage, therapeutic area, modality, deal type, territory, likely licensee and licensor origin, fitted on primary-sourced deals. Fitted only on deals announced before {oos.timeSplit.cut.slice(0, 4)} and scored on the {oos.timeSplit.upfront.model.n} later deals, its typical upfront miss was {oos.timeSplit.upfront.model.typicalMissX.toFixed(1)}× with the likely licensee given ({oos.timeSplit.upfront.modelCalculatorInputs.typicalMissX.toFixed(1)}× without), against {oos.timeSplit.upfront.stageDealTypeMedian.typicalMissX.toFixed(1)}× for a stage × deal-type median and {oos.timeSplit.upfront.shippedCalculator.typicalMissX.toFixed(1)}× for the previous multiplier engine; {Math.round((oos.timeSplit.upfront.model.coverage ?? 0) * 100)}% of upfronts and {Math.round((oos.timeSplit.total.model.coverage ?? 0) * 100)}% of total values fell inside its 10th–90th percentile range. Since December 2026 the model lets each stage follow its own (shrunken) price trend, chosen on year-ahead forecasts inside the training window, and calibrates the range on recent deals more than old ones. A 0–100 scorecard with strict anchors, scored only on deals the fit never saw, is published with the full tables on the <Link href="/accuracy" className="underline">accuracy page</Link>.
            </p>

            <h3 className="text-lg font-semibold text-slate-800 dark:text-slate-200">rNPV asset-value engine backtest (curated corpus)</h3>
            {accuracy ? (
              <>
                <p className="text-slate-600 dark:text-slate-300">
                  The rNPV engine values the asset; it is not the calculator&apos;s deal-term estimate. It is re-run against a hand-curated corpus of deals with disclosed upfronts. Core scope is Phase 2/3 licensing ({accuracy.coreScope.n.toLocaleString()} deals); hit rates are recency-weighted with the same {accuracy.recencyHalfLifeYears}-year half-life as the benchmarks. Its calibration was tuned on this same corpus, so these figures are largely in sample. Last run {backtestRunAt}.
                </p>
                <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4 not-prose mt-4">
                  {[
                    { label: 'Core, within ±25%', value: pctLabel(accuracy.coreScope.hit25), sub: 'Point estimate vs disclosed upfront' },
                    { label: 'Core, within ±50%', value: pctLabel(accuracy.coreScope.hit50), sub: `Phase 2/3 licensing · n=${accuracy.coreScope.n}` },
                    { label: 'Median signed error', value: signedPctLabel(accuracy.coreScope.medianSignedErrorPct), sub: 'Negative = engine undershoots' },
                    accuracy.holdout
                      ? { label: 'Hash holdout, within ±50%', value: pctLabel(accuracy.holdout.test.hit50), sub: `20% of the same corpus · n=${accuracy.holdout.test.n}` }
                      : { label: 'Full scope', value: accuracy.fullScope.n.toLocaleString(), sub: 'All segments, deals' },
                  ].map(s => (
                    <div key={s.label} className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-4">
                      <div className="text-2xl font-bold text-blue-700 dark:text-blue-400 tabular-nums">{s.value}</div>
                      <div className="text-sm font-semibold text-slate-800 dark:text-slate-200">{s.label}</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">{s.sub}</div>
                    </div>
                  ))}
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Full breakdown by therapeutic area, phase and modality, with the worst misses named, on the <Link href="/accuracy" className="underline">accuracy page</Link>.
                </p>
              </>
            ) : (
              <p className="text-slate-600 dark:text-slate-300">
                The backtest report has not been generated for this build. Published figures are on the <Link href="/accuracy" className="underline">accuracy page</Link>.
              </p>
            )}

            <ResolvedOutcomesSection summary={resolved} />
          </section>

          {/* Understanding Benchmark Ranges */}
          <section>
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-amber-50 dark:bg-amber-900/30 flex items-center justify-center">
                <svg className="w-5 h-5 text-amber-600 dark:text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </div>
              <h2 className="text-2xl font-bold text-slate-900 dark:text-white !mt-0 !mb-0">Understanding Benchmark Ranges</h2>
            </div>
            <p className="text-slate-600 dark:text-slate-300">
              Biopharma deal terms are not deterministic — they are the product of negotiation between parties with different leverage, information, and strategic objectives. Our benchmarks reflect this reality by providing ranges derived from the distribution of comparable transactions, not single-point predictions.
            </p>
            <p className="text-slate-600 dark:text-slate-300">
              The ranges you see represent where similar deals have historically landed across different market conditions, competitive landscapes, and negotiation dynamics. They are designed to inform your deal strategy and provide data-driven anchor points for term sheet discussions — not to predict the exact outcome of any individual negotiation.
            </p>
            <p className="text-slate-600 dark:text-slate-300">
              For definitive deal structuring, we recommend engaging qualified financial and legal advisors who can incorporate proprietary clinical data, specific IP considerations, and counterparty dynamics that quantitative models cannot fully capture.
            </p>
          </section>
        </div>

        {/* CTA */}
        <div className="mt-16 text-center">
          <Link
            href="/calculator"
            className="inline-flex items-center gap-2 px-8 py-3 bg-gradient-to-r from-slate-800 to-slate-900 text-white font-semibold rounded-xl hover:from-slate-700 hover:to-slate-800 transition-all shadow-lg"
          >
            Try the Calculator
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6" />
            </svg>
          </Link>
        </div>
      </div>
    </main>
    </>
  );
}
