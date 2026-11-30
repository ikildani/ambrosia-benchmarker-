import React from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { formatCurrency, DrillDownData } from '@/lib/calculations';

interface DrillDownPanelProps {
  data: DrillDownData;
  isRoyalty?: boolean;
  /** When true, shows only first 3 breakdown/factor items with a frosted overlay + upgrade CTA */
  previewMode?: boolean;
  /** Called when user clicks the upgrade CTA in preview mode */
  onUpgradeClick?: () => void;
}

const PHASE_LABEL: Record<string, string> = {
  discovery: 'Discovery', preclinical: 'Preclinical', phase1: 'Phase 1', phase1_2: 'Phase 1/2',
  phase2: 'Phase 2', phase2_3: 'Phase 2/3', phase3: 'Phase 3', nda_filed: 'NDA/BLA filed', approved: 'Approved',
};
const TA_LABEL: Record<string, string> = {
  oncology: 'oncology', neurology: 'neurology', immunology: 'immunology', metabolic: 'metabolic',
  cardiovascular: 'cardiovascular', infectiousDisease: 'infectious disease', ophthalmology: 'ophthalmology',
  womensHealth: "women's health", rareDisease: 'rare disease', hematology: 'hematology',
  dermatology: 'dermatology', gastroenterology: 'gastroenterology',
};

const staggerChildren = {
  hidden: {},
  visible: { transition: { staggerChildren: 0.06 } },
};
const fadeUp = {
  hidden: { opacity: 0, y: 8 },
  visible: { opacity: 1, y: 0, transition: { type: 'spring' as const, stiffness: 300, damping: 25 } },
};

function DrillDownPanelInner({
  data,
  isRoyalty = false,
  previewMode = false,
  onUpgradeClick,
}: DrillDownPanelProps) {
  const prefersReducedMotion = useReducedMotion();
  return (
    <motion.div
      className="mt-4 pt-4 xl:mt-5 xl:pt-5 border-t border-neutral-200 dark:border-slate-600"
      variants={prefersReducedMotion ? undefined : staggerChildren}
      initial={prefersReducedMotion ? false : 'hidden'}
      animate="visible"
    >
      {/* Why This Range */}
      <motion.div className="mb-4" variants={fadeUp}>
        <h5 className="text-xs font-semibold text-neutral-500 dark:text-slate-400 uppercase tracking-wider mb-2">Why This Range?</h5>
        <p className="text-sm text-neutral-600 dark:text-slate-300 leading-relaxed">{data.rangeExplanation}</p>
      </motion.div>

      {/* Starting point — where the number comes from */}
      {data.baseline && (
        <motion.div className="mb-4" variants={fadeUp}>
          <h5 className="text-xs font-semibold text-neutral-500 dark:text-slate-400 uppercase tracking-wider mb-2">Starting Point</h5>
          <div className="rounded-lg border border-neutral-200 dark:border-slate-700/60 bg-neutral-50 dark:bg-slate-800/40 px-3 py-2.5 text-sm space-y-1">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="text-neutral-600 dark:text-slate-300">
                {PHASE_LABEL[data.baseline.phase] ?? data.baseline.phase} {TA_LABEL[data.baseline.therapeuticArea] ?? data.baseline.therapeuticArea} {data.baseline.method === 'deal-term-model' ? 'comparable-deal median' : 'baseline'}
              </span>
              <span className="font-mono text-neutral-800 dark:text-slate-100">
                {formatCurrency(data.baseline.totalValueMedian)} total · {formatCurrency(data.baseline.upfrontMedian)} upfront · {data.baseline.royaltyBase}–{data.baseline.royaltyMax}% royalty
              </span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-neutral-500 dark:text-slate-400">
              <span>
                {data.baseline.method === 'deal-term-model'
                  ? `Benchmark model for this stage, area, modality, deal type and territory; ${data.baseline.sampleSize ?? 0} comparable deals at this stage in this area${data.baseline.calibratedAt ? `, fitted ${new Date(data.baseline.calibratedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}`
                  : data.baseline.source === 'calibrated' && data.baseline.sampleSize
                  ? `Median of ${data.baseline.sampleSize} disclosed deals${data.baseline.calibratedAt ? `, calibrated ${new Date(data.baseline.calibratedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}`
                  : 'Curated static baseline (calibration overlay not loaded)'}
              </span>
              <span className="font-mono">
                {data.baseline.method === 'deal-term-model'
                  ? <>× {data.baseline.effectiveMultiplier.toFixed(2)} asset-specific adjustment · 10th–90th percentile band</>
                  : <>
                      × {data.baseline.effectiveMultiplier.toFixed(2)} modifiers
                      {data.baseline.dealTypeMultiplier !== 1 ? ` × ${data.baseline.dealTypeMultiplier.toFixed(2)} deal type` : ''}
                      {' '}± {data.baseline.rangeWidthPercent}% band
                    </>}
              </span>
            </div>
          </div>
        </motion.div>
      )}

      {/* Breakdown Table */}
      {data.breakdown && data.breakdown.length > 0 && (
        <motion.div className="mb-4" variants={fadeUp}>
          <h5 className="text-xs font-semibold text-neutral-500 dark:text-slate-400 uppercase tracking-wider mb-2">
            {isRoyalty ? 'Royalty Tiers' : 'Breakdown'}
          </h5>
          <div className="bg-neutral-50 dark:bg-slate-700/50 rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-0 sm:min-w-[320px]">
              <thead>
                <tr className="bg-neutral-100 dark:bg-slate-700">
                  <th scope="col" className="text-left py-2 px-3 font-medium text-neutral-600 dark:text-slate-300">Component</th>
                  <th scope="col" className="text-center py-2 px-3 font-medium text-neutral-600 dark:text-slate-300">
                    {isRoyalty ? 'Rate' : 'Share'}
                  </th>
                  <th scope="col" className="text-right py-2 px-3 font-medium text-neutral-600 dark:text-slate-300">
                    {isRoyalty ? 'Range' : 'Value'}
                  </th>
                </tr>
              </thead>
              <tbody>
                {(previewMode ? data.breakdown.slice(0, 3) : data.breakdown).map((item, idx) => (
                  <tr key={idx} className="border-t border-neutral-200 dark:border-slate-600">
                    <td className="py-2 px-3 text-neutral-700 dark:text-slate-200">{item.label}</td>
                    <td className="py-2 px-3 text-center text-neutral-600 dark:text-slate-300">
                      {isRoyalty ? `${item.value.low}% - ${item.value.high}%` : `${item.percentage}%`}
                    </td>
                    <td className="py-2 px-3 text-right font-medium text-neutral-800 dark:text-white">
                      {isRoyalty
                        ? `${item.value.low}% - ${item.value.high}%`
                        : `${formatCurrency(item.value.low)} - ${formatCurrency(item.value.high)}`
                      }
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>
        </motion.div>
      )}

      {/* Key Factors */}
      {!previewMode && data.factors && data.factors.length > 0 && (
        <motion.div variants={fadeUp}>
          <h5 className="text-xs font-semibold text-neutral-500 dark:text-slate-400 uppercase tracking-wider mb-2">Key Factors</h5>
          <div className="space-y-1.5">
            {data.factors.map((factor, idx) => (
              <div key={idx} className="flex items-center gap-2 text-sm" title={factor.context ?? undefined}>
                {factor.impact === 'positive' ? (
                  <svg className="w-4 h-4 text-teal-500 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 10l7-7m0 0l7 7m-7-7v18" />
                  </svg>
                ) : factor.impact === 'negative' ? (
                  <svg className="w-4 h-4 text-amber-500 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 14l-7 7m0 0l-7-7m7 7V3" />
                  </svg>
                ) : (
                  <div className="w-4 h-4 flex items-center justify-center flex-shrink-0">
                    <div className="w-1.5 h-1.5 rounded-full bg-neutral-400 dark:bg-slate-500" />
                  </div>
                )}
                <span className={factor.impact === 'positive' ? 'text-teal-700 dark:text-teal-400' : factor.impact === 'negative' ? 'text-amber-700 dark:text-amber-400' : 'text-neutral-600 dark:text-slate-300'}>
                  {factor.name}
                  {factor.percentage !== 0 && (
                    <span className="font-semibold ml-1">
                      ({factor.percentage > 0 ? '+' : ''}{factor.percentage}%
                      {factor.appliedPercentage !== undefined && factor.appliedPercentage !== factor.percentage && (
                        <span className="font-normal text-neutral-500 dark:text-slate-400"> → {factor.appliedPercentage > 0 ? '+' : ''}{factor.appliedPercentage}% applied</span>
                      )})
                    </span>
                  )}
                </span>
              </div>
            ))}
            {data.factors.some(f => f.appliedPercentage !== undefined && f.appliedPercentage !== f.percentage) && (
              <p className="text-xs text-neutral-500 dark:text-slate-400 pt-1">
                Shown % is the raw factor; applied % is after dampening, so stacked premiums don't compound linearly.
              </p>
            )}
          </div>
        </motion.div>
      )}

      {/* Preview mode frosted overlay with upgrade CTA */}
      {previewMode && (
        <motion.div className="relative mt-2" variants={fadeUp}>
          <div className="absolute inset-0 bg-gradient-to-b from-transparent via-white/60 to-white/90 dark:via-slate-800/60 dark:to-slate-800/90 backdrop-blur-[2px] rounded-lg z-10 flex flex-col items-center justify-end pb-4">
            <button
              onClick={(e) => { e.stopPropagation(); onUpgradeClick?.(); }}
              className="inline-flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-teal-500 to-cyan-500 text-white text-xs font-semibold rounded-lg hover:from-teal-600 hover:to-cyan-600 transition-all shadow-sm"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
              See all {(data.breakdown?.length ?? 0) + (data.factors?.length ?? 0)} drivers — Upgrade to Pro
            </button>
          </div>
          {/* Blurred content behind overlay */}
          <div className="opacity-40 pointer-events-none select-none space-y-2 min-h-[60px]">
            {data.factors && data.factors.slice(0, 3).map((factor, idx) => (
              <div key={idx} className="h-5 bg-neutral-100 dark:bg-slate-700 rounded w-full" />
            ))}
          </div>
        </motion.div>
      )}
    </motion.div>
  );
}

const DrillDownPanel = React.memo(DrillDownPanelInner);
DrillDownPanel.displayName = 'DrillDownPanel';

export default DrillDownPanel;
export type { DrillDownPanelProps };
