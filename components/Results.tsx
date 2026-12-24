'use client';

import { useState, useCallback, useRef, useMemo, useEffect, createRef } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import dynamic from 'next/dynamic';
import { toast as sonnerToast } from 'sonner';
import { CalculationResult, CalculationInput, formatCurrency, formatRange, calculateRiskScore, calculateDealTerms, type GuardrailWarning } from '@/lib/calculations';
import type { PartnerForPDF } from '@/lib/report';
const ReportGenerationModal = dynamic(() => import('./ReportGenerationModal'), { ssr: false });
const ShareModal = dynamic(() => import('./ShareModal'), { ssr: false });
import { useTracking } from './TrackingProvider';
import { captureClientError } from '@/lib/sentry-client';
import { PRICING, DEAL_STATS, ENGINE_COUNT } from '@/lib/config/constants';
import type { DealMemo } from '@/lib/ai/deal-memo-generator';
import { staticBenchmarks as benchmarks, getBenchmarksSync } from '@/lib/benchmarks';
import { getHistory, formatDate as historyFormatDate } from '@/lib/history';
import type { CalculationHistoryItem } from '@/lib/history';

// Dynamic imports for heavy below-fold components
import { ChartSkeleton, TableSkeleton, AnalysisPanelSkeleton } from './skeletons/SectionSkeleton';
import PartnerMatchesSkeleton from './skeletons/PartnerMatchesSkeleton';
import OutcomeAccuracyLine from './OutcomeAccuracyLine';
const SensitivityAnalysis = dynamic(() => import('./sensitivity').then(m => ({ default: m.SensitivityAnalysis })), { ssr: false, loading: () => <TableSkeleton /> });
const ChartSection = dynamic(() => import('./charts/ChartSection'), { ssr: false, loading: () => <ChartSkeleton /> });
const ScenarioComparison = dynamic(() => import('./ScenarioComparison'), { ssr: false });
const NegotiationPlaybookModal = dynamic(() => import('./NegotiationPlaybookModal'), { ssr: false });
const PartnerMatchesContainer = dynamic(() => import('./PartnerMatchesContainer'), { ssr: false, loading: () => <PartnerMatchesSkeleton /> });
const ComparableDeals = dynamic(() => import('./ComparableDeals'), { ssr: false, loading: () => <TableSkeleton /> });
const DealTransparency = dynamic(() => import('./results/DealTransparency'), { ssr: false, loading: () => <TableSkeleton /> });
const HistoryPicker = dynamic(() => import('./results/HistoryPicker'), { ssr: false });
const ScenarioComparisonPanel = dynamic(() => import('./results/ScenarioComparison'), { ssr: false });
const MarketUrgency = dynamic(() => import('./results/MarketUrgency'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const PipelineIntelligence = dynamic(() => import('./results/PipelineIntelligence'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const RnpvAnalysis = dynamic(() => import('./results/RnpvAnalysis'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const BuyerSpecificPanel = dynamic(() => import('./results/BuyerSpecificPanel'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const MonteCarloResults = dynamic(() => import('./results/MonteCarloResults'), { ssr: false, loading: () => <ChartSkeleton /> });
const ConfidenceBandEnhanced = dynamic(() => import('./results/ConfidenceBandEnhanced'), { ssr: false, loading: () => <ChartSkeleton /> });
const MarketSizePanel = dynamic(() => import('./results/MarketSizePanel'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const ScenarioPlanner = dynamic(() => import('./results/ScenarioPlanner'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const CompetitiveLandscapePanel = dynamic(() => import('./results/CompetitiveLandscapePanel'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const DealFlowForecastPanel = dynamic(() => import('./results/DealFlowForecastPanel'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const InstitutionalAnalyticsPanel = dynamic(() => import('./results/InstitutionalAnalyticsPanel'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const DealStructureComparison = dynamic(() => import('./results/DealStructureComparison'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const IndexDrugComparison = dynamic(() => import('./results/IndexDrugComparison'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const DealStructureToggle = dynamic(() => import('./results/DealStructureToggle'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const AssetReadinessScore = dynamic(() => import('./results/AssetReadinessScore'), { ssr: false, loading: () => <AnalysisPanelSkeleton /> });
const NextStepsDrawer = dynamic(() => import('./results/NextStepsDrawer'), { ssr: false });
const SmartTrialPrompt = dynamic(() => import('./results/SmartTrialPrompt'), { ssr: false });

// Static type import (types are erased at runtime, safe alongside dynamic component import)
import type { PartnerMatchForPDF } from './PartnerMatchesContainer';
export type { PartnerMatchForPDF };

// Sub-components
import FinancialErrorBoundary from './results/FinancialErrorBoundary';
import ResultsHeader from './results/ResultsHeader';
import InfoTooltip from './calculator/InfoTooltip';
import MetricCard from './results/MetricCard';
import DrillDownPanel from './results/DrillDownPanel';
import DealMemoSection from './results/DealMemoSection';
import ResultsDisclaimer from './results/ResultsDisclaimer';
import { AdvisoryCTA } from '@/src/components/shared/AdvisoryCTA';
import { AdvisoryHandoff } from '@/components/advisory/AdvisoryHandoff';
import { BriefUpsellCTA } from '@/src/components/shared/BriefUpsellCTA';
import JargonTooltip from './ui/JargonTooltip';
const ResultsTour = dynamic(() => import('./ResultsTour'), { ssr: false });
import { TOUR_STEP_IDS } from './ResultsTour';
import { shouldShowResultsTour } from '@/lib/tour';
import { runFinancialModel, type FinancialModelResult, type ComparablesOverride } from '@/lib/financial/run-financial-model';
import type { PipelineIntelligence as PipelineIntelligenceData } from '@/lib/financial/advanced-upgrades';
import type { CompetitiveLandscape, DealFlowForecast } from '@/lib/financial/types';
import { computeTornadoSensitivities } from '@/lib/financial/tornado-sensitivity';
// R70: findComparableDeals import removed — inline "Top 3" table replaced
// by ComparableDealsPanel (structure-aware, ranked, with source URLs).
import epiData from '@/data/epidemiology.json';
import { computePeerBenchmark, toOfflineSample, type PeerBenchmarkSummary } from '@/lib/peer-benchmark';
import { PeerBenchmarkContext } from './results/PeerBenchmarkContext';
import DealsLikeYours, { useVerifiedComps, verifiedConfidence } from './results/DealsLikeYours';
import type { UserTier } from '@/types/tier';

// Dynamic import for TornadoChart (Recharts-heavy, below the fold)
const TornadoChart = dynamic(() => import('./TornadoChart'), { ssr: false, loading: () => <ChartSkeleton /> });

interface ResultsProps {
  result: CalculationResult;
  tier?: UserTier;
  onUpgrade?: () => void;
  onBuyReport?: () => void;
  reportId?: string;
  userId?: string;
  userEmail?: string;
  inputs?: {
    modality: string;
    phase: string;
    indication: string;
    territory: string;
  };
  fullInputs?: CalculationInput;
  onApplyNewInputs?: (inputs: Partial<CalculationInput>) => void;
  onPartnerMatchesLoaded?: (matches: PartnerMatchForPDF[]) => void;
}

// Default badge/tooltip configuration — overridden per deal type via dealTypeLabels
const DEFAULT_METRIC_BADGES: Record<string, { label: string; color: string }> = {
  upfront: { label: 'Guaranteed', color: 'teal' },
  totalDealValue: { label: 'Potential', color: 'success' },
  devMilestones: { label: 'If Achieved', color: 'cyan' },
  regMilestones: { label: 'Upon Approval', color: 'teal' },
  commMilestones: { label: 'Sales-Based', color: 'cyan' },
  royalties: { label: 'On Net Sales', color: 'teal' }
};

const DEFAULT_METRIC_TOOLTIPS: Record<string, string> = {
  upfront: 'The guaranteed payment at deal signing, regardless of future milestones. Typically 20-40% of total deal value for Phase 2+ assets.',
  totalDealValue: 'Maximum potential value if all milestones are achieved and commercial targets met. Includes upfront, milestones, and estimated royalty value.',
  devMilestones: 'Payments triggered by clinical development progress: IND filing, Phase 1/2/3 initiation, and data readouts. Usually the largest milestone bucket.',
  regMilestones: 'Payments upon regulatory events: FDA/EMA submission, approval, and additional market authorizations. Typically 10-20% of total milestones.',
  commMilestones: 'Sales-based milestone payments triggered when cumulative net sales reach defined thresholds ($500M, $1B, etc.). Paid once per threshold.',
  royalties: 'Ongoing percentage of net sales paid to the licensor. Tiered rates increase at higher sales thresholds. Typically range from single-digit to low-twenties percent.',
};

// Build deal-type-aware badges and tooltips from dealTypeLabels
function getMetricBadges(dtl?: { upfrontBadge: string; milestoneBadge: string; royaltyNote: string }) {
  if (!dtl) return DEFAULT_METRIC_BADGES;
  return {
    upfront: { label: dtl.upfrontBadge, color: 'teal' },
    totalDealValue: { label: 'Potential', color: 'success' },
    devMilestones: { label: dtl.milestoneBadge, color: 'cyan' },
    regMilestones: { label: dtl.milestoneBadge, color: 'teal' },
    commMilestones: { label: dtl.milestoneBadge, color: 'cyan' },
    royalties: { label: dtl.royaltyNote.length > 30 ? 'See Note' : dtl.royaltyNote, color: 'teal' }
  };
}

function getMetricTooltips(dtl?: { upfrontTooltip: string; royaltyNote: string }) {
  if (!dtl) return DEFAULT_METRIC_TOOLTIPS;
  return {
    ...DEFAULT_METRIC_TOOLTIPS,
    upfront: dtl.upfrontTooltip,
    royalties: dtl.royaltyNote,
  };
}

// Helper to extract indication category from specific indication.
// Returns the most specific category key that exists in INDICATION_ADJACENCY
// (from partner-matching.ts). Falls back to broad therapeutic-area categories.
function getIndicationCategory(indication: string): string | null {
  // Explicit mapping from every indication value to its INDICATION_ADJACENCY key.
  // Grouped by therapeutic area for readability.
  const map: Record<string, string> = {
    // ── Oncology: Solid Tumors ──
    'lung_nsclc': 'solid_tumor',
    'lung_sclc': 'solid_tumor',
    'breast_her2': 'solid_tumor',
    'breast_tnbc': 'solid_tumor',
    'breast_hr': 'solid_tumor',
    'colorectal': 'solid_tumor',
    'pancreatic': 'solid_tumor',
    'melanoma': 'solid_tumor',
    'prostate': 'solid_tumor',
    'ovarian': 'solid_tumor',
    'gastric': 'solid_tumor',
    'liver': 'solid_tumor',
    'renal': 'solid_tumor',
    'gbm': 'solid_tumor',
    'bladder': 'solid_tumor',
    'headNeck': 'solid_tumor',
    'cholangiocarcinoma': 'solid_tumor',
    'mesothelioma': 'solid_tumor',
    'sarcoma': 'solid_tumor',
    'endometrial': 'solid_tumor',
    'cervical': 'solid_tumor',
    'thyroid': 'solid_tumor',
    'esophageal': 'solid_tumor',
    'smallBowel': 'solid_tumor',
    'neuroendocrine': 'solid_tumor',
    'uvealMelanoma': 'solid_tumor',
    'testicular': 'solid_tumor',
    'adrenocortical': 'solid_tumor',
    'nasopharyngeal': 'solid_tumor',
    'thymoma': 'solid_tumor',
    'penile': 'solid_tumor',
    'merkelCell': 'solid_tumor',
    'vulvar': 'solid_tumor',
    // Pediatric solid tumors
    'neuroblastoma': 'solid_tumor',
    'retinoblastoma': 'solid_tumor',
    'osteosarcoma': 'solid_tumor',
    'ewingSarcoma': 'solid_tumor',
    'rhabdomyosarcoma': 'solid_tumor',

    // ── Oncology: Hematologic Malignancies ──
    'aml': 'hematological',
    'all': 'hematological',
    'cll': 'hematological',
    'myeloma': 'hematological',
    'dlbcl': 'hematological',
    'follicular': 'hematological',
    'mantleCell': 'hematological',
    'mds': 'hematological',
    'mpn': 'hematological',
    'tCellLymphoma': 'hematological',
    'cml': 'hematological',
    'waldenstrom': 'hematological',
    'hodgkins': 'hematological',
    'marginalZone': 'hematological',
    'burkitt': 'hematological',
    'primaryCNSLymphoma': 'hematological',
    'systemicMastocytosis': 'hematological',
    'cmml': 'hematological',
    'hairyCell': 'hematological',
    'amyloidosisAL': 'hematological',
    'castlemanDisease': 'hematological',
    'aplasticAnemia': 'hematological',
    'bpdcn': 'hematological',

    // ── Neurology: Neurodegeneration ──
    'alzheimers': 'alzheimers',
    'parkinsons': 'parkinsons',
    'als': 'als',
    'huntingtons': 'huntingtons',
    'frontotemporal': 'alzheimers',   // FTD is closest to alzheimers (dementia family)
    'lewyBody': 'alzheimers',         // Lewy Body Dementia closest to alzheimers

    // ── Neurology: Psychiatry ──
    'schizophrenia': 'schizophrenia',
    'depression': 'depression',
    'addiction': 'addiction',
    'bipolar': 'depression',           // bipolar maps to depression (mood disorder family)
    'ptsd': 'depression',              // PTSD maps to depression
    'ocd': 'depression',               // OCD/anxiety maps to depression
    'adhd': 'cns',                     // ADHD — broad CNS
    'insomnia': 'narcolepsy',          // sleep disorders → narcolepsy

    // ── Neurology: Movement & Seizure ──
    'epilepsy': 'epilepsy',
    'tremor': 'tremor',

    // ── Neurology: Other CNS ──
    'pain': 'pain',
    'ms': 'multiple_sclerosis',
    'migraine': 'migraine',
    'narcolepsy': 'narcolepsy',
    'tbi': 'tbi',
    'chronicPain': 'pain',            // chronic non-neuropathic → pain
    'clusterHeadache': 'migraine',    // cluster headache → migraine
    'restlessLeg': 'cns',             // no specific key, broad CNS
    'rareNeuro': 'rare_neurological',

    // ── Neurology: Neurodevelopmental & Rare ──
    'autism': 'rare_neurological',
    'rett': 'rare_neurological',
    'friedreichs': 'rare_neurological',
    'dmd': 'neuromuscular',
    'sma': 'neuromuscular',
    'angelman': 'rare_neurological',
    'dravet': 'epilepsy',             // Dravet is an epilepsy syndrome
    'myotonicDystrophy': 'neuromuscular',
    'tuberousSclerosis': 'rare_neurological',
    'cmt': 'neuromuscular',
    'fragileX': 'rare_neurological',
    'cdkl5': 'rare_neurological',
    'praderWilli': 'rare_neurological',
    'batten': 'rare_neurological',
    'ataxiaTelangiectasia': 'rare_neurological',

    // ── Neurology: Neuromuscular ──
    'lgmd': 'neuromuscular',
    'fshd': 'neuromuscular',
    'stiffPerson': 'neuromuscular',
    'gbs': 'neuromuscular',
    'neurofibromatosis': 'rare_neurological',

    // ── Neurology: Other ──
    'peripheralNeuropathy': 'pain',
    'spinalCordInjury': 'tbi',        // spinal cord injury → tbi (trauma family)

    // ── Immunology: Inflammatory Bowel ──
    'ulcerativeColitis': 'ibd',
    'crohns': 'ibd',
    'ibd_broad': 'ibd',
    'celiac': 'autoimmune',           // celiac → autoimmune (no specific key)

    // ── Immunology: Rheumatologic ──
    'rheumatoidArthritis': 'rheumatology',
    'sle_lupus': 'rheumatology',
    'lupusNephritis': 'nephrology',
    'systemicSclerosis': 'rheumatology',
    'sjogrens': 'rheumatology',
    'aancaVasculitis': 'rheumatology',

    // ── Immunology: Dermatologic ──
    'atopicderm': 'dermatology',
    'psoriasis': 'dermatology',
    'psoriaticArthritis': 'dermatology',
    'alopecia': 'dermatology',
    'hidradenitis': 'dermatology',
    'vitiligo': 'dermatology',
    'epidermolysis': 'dermatology',
    'chronicUrticaria': 'dermatology',

    // ── Immunology: Neuromuscular & Rare ──
    'myastheniaGravis': 'neuromuscular',
    'cidp': 'neuromuscular',
    'multipleSclerosisMod': 'multiple_sclerosis',
    'pnh': 'complement',
    'pemphigus': 'autoimmune',
    'itp': 'complement',
    'dermatomyositis': 'neuromuscular',
    'coldAgglutinin': 'complement',
    'ttpAutoimmune': 'complement',

    // ── Immunology: Respiratory & Allergic ──
    'asthma': 'respiratory',
    'copd': 'respiratory',
    'ipf': 'respiratory',
    'eosinophilicEsophagitis': 'autoimmune',
    'foodAllergy': 'autoimmune',
    'heredAngioedema': 'complement',

    // ── Immunology: Transplant ──
    'gvhd': 'autoimmune',
    'organTransplant': 'autoimmune',

    // ── Immunology: Renal & Rare ──
    'igan': 'nephrology',
    'membranousNephropathy': 'nephrology',
    'fsgs': 'nephrology',
    'thyroidEye': 'autoimmune',
    'pbc': 'autoimmune',
    'psc': 'autoimmune',
    'autoImmuneHepatitis': 'autoimmune',
    'nephroticSyndrome': 'nephrology',
    'rareAutoimmune': 'autoimmune',

    // ── Immunology: Musculoskeletal & Vascular ──
    'ankylosingSpondylitis': 'rheumatology',
    'giantCellArteritis': 'rheumatology',
    'polymyalgiaRheumatica': 'rheumatology',
    'behcets': 'rheumatology',
    'egpa': 'rheumatology',
    'antiphospholipid': 'rheumatology',
    'systemicJIA': 'rheumatology',

    // ── Immunology: Other Autoimmune ──
    'sarcoidosis': 'autoimmune',
    'uveitis': 'autoimmune',
    'primaryImmunodeficiency': 'autoimmune',

    // ── Metabolic: Obesity & Weight ──
    'obesity': 'obesity',
    'metabolicSyndrome': 'metabolic_syndrome',

    // ── Metabolic: Diabetes & Glycemic ──
    'type2Diabetes': 'type2_diabetes',
    'type1Diabetes': 'metabolic',      // T1D — no specific key, broad metabolic

    // ── Metabolic: Organ-Specific ──
    'nashMash': 'nash_mash',
    'lipodystrophy': 'lipodystrophy',
    'ckdMetabolic': 'metabolic',

    // ── Metabolic: Cardiovascular-Metabolic ──
    'hfpef': 'cardiovascular',
    'familialHypercholesterolemia': 'cardiovascular',

    // ── Metabolic: Endocrine ──
    'acromegaly': 'metabolic',
    'cushings': 'metabolic',
    'congenitalAdrenalHyperplasia': 'metabolic',
    'congenitalHyperinsulinism': 'metabolic',

    // ── Metabolic: Other ──
    'gout': 'metabolic',
    'hemochromatosis': 'metabolic',

    // ── Metabolic: Rare Metabolic ──
    'glycogenStorage': 'glycogen_storage',
    'pku': 'pku',
    'wilsonDisease': 'rare_metabolic',
    'fabry': 'rare_metabolic',
    'gaucher': 'rare_metabolic',
    'pompe': 'rare_metabolic',
    'mpsDisorders': 'rare_metabolic',
    'aatDeficiency': 'rare_metabolic',
    'hyperoxaluria': 'rare_metabolic',
    'ureaCycleDisorders': 'rare_metabolic',
    'asmd': 'rare_metabolic',
    'cystinosis': 'rare_metabolic',
    'galactosemia': 'rare_metabolic',
    'krabbe': 'rare_metabolic',
    'hypophosphatasia': 'rare_metabolic',
    'porphyria': 'rare_metabolic',
    'mitochondrialDisease': 'rare_metabolic',
    'rareMetabolic': 'rare_metabolic',

    // ── Metabolic: Hematologic (Non-Malignant) ──
    'sickleCell': 'rare_disease',
    'betaThalassemia': 'rare_disease',
    'hemophiliaA': 'rare_disease',
    'hemophiliaB': 'rare_disease',
    'attrAmyloidosis': 'rare_disease',

    // ── Metabolic: Respiratory (Genetic) ──
    'cysticFibrosis': 'rare_disease',

    // ── Cardiovascular ──
    'heartFailureHfref': 'cardiovascular',
    'cardiomyopathy': 'cardiovascular',
    'atrialFibrillation': 'cardiovascular',
    'cardiacArrhythmia': 'cardiovascular',
    'aorticStenosis': 'cardiovascular',
    'pulmonaryArterialHypertension': 'cardiovascular',
    'coronaryArteryDisease': 'cardiovascular',
    'peripheralArteryDisease': 'cardiovascular',
    'atherosclerosis': 'cardiovascular',
    'venousThromboembolism': 'cardiovascular',
    'dyslipidemia': 'cardiovascular',
    'resistantHypertension': 'cardiovascular',
    'myocarditis': 'cardiovascular',

    // ── Infectious Disease ──
    'hivAids': 'infectious',
    'hepatitisB': 'infectious',
    'hepatitisD': 'infectious',
    'cmvInfection': 'infectious',
    'rsv': 'infectious',
    'influenza': 'infectious',
    'covid': 'infectious',
    'dengueMalaria': 'infectious',
    'amrBacterial': 'infectious',
    'tuberculosis': 'infectious',
    'fungalInfections': 'infectious',
    'clostridioides': 'infectious',

    // ── Ophthalmology ──
    'wetAmd': 'ophthalmology',
    'dryAmdGA': 'ophthalmology',
    'diabeticRetinopathy': 'ophthalmology',
    'diabeticMacularEdema': 'ophthalmology',
    'retinitisPigmentosa': 'ophthalmology',
    'retinalVeinOcclusion': 'ophthalmology',
    'uveiticMacular': 'ophthalmology',
    'stargardt': 'ophthalmology',
    'glaucoma': 'ophthalmology',
    'dryEyeDisease': 'ophthalmology',
    'myopiaProgression': 'ophthalmology',

    // ── Women's Health ──
    // No specific INDICATION_ADJACENCY key for women's health indications.
    // Map to the closest broad category where possible.
    'endometriosis': 'autoimmune',           // inflammatory component, closest match
    'uterineFibroids': 'rare_disease',       // niche, limited partner overlap
    'pcos': 'metabolic',                     // strong metabolic component
    'fertilityArt': 'rare_disease',          // niche
    'contraceptionNovel': 'rare_disease',    // niche
    'menopause': 'metabolic',                // hormonal/metabolic overlap
    'postpartumDepression': 'depression',    // maps to depression (CNS)
    'preeclampsia': 'cardiovascular',        // vascular/CV overlap
    'prematureLabor': 'rare_disease',        // niche
    'vulvodynia': 'pain',                    // chronic pain
    'cervicalDysplasia': 'infectious',       // HPV-related
    'breastCancerPrevention': 'solid_tumor', // oncology-adjacent
  };

  return map[indication] ?? null;
}

// MethodologySection consolidated into ResultsDisclaimer component

export function ResultsSkeleton() {
  return (
    <div className="space-y-6 animate-pulse">
      {/* Header gradient skeleton */}
      <div className="rounded-2xl bg-gradient-to-r from-neutral-200 to-neutral-100 h-32" />

      {/* Deal structure bar skeleton */}
      <div className="h-12 bg-neutral-100 rounded-xl" />

      {/* Metric cards grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
        {[...Array(6)].map((_, i) => (
          <div key={i} className="bg-white dark:bg-slate-800 border border-neutral-100 dark:border-slate-700 rounded-xl p-5 space-y-3">
            <div className="h-3 bg-neutral-100 rounded w-2/3" />
            <div className="h-7 bg-neutral-200 rounded w-full" />
            <div className="h-3 bg-neutral-100 rounded w-1/2" />
          </div>
        ))}
      </div>

      {/* Chart area skeleton */}
      <div className="bg-white dark:bg-slate-800 border border-neutral-100 dark:border-slate-700 rounded-xl p-6">
        <div className="h-4 bg-neutral-100 rounded w-1/4 mb-4" />
        <div className="h-48 bg-neutral-50 rounded-lg" />
      </div>
    </div>
  );
}

function DealTermBasis({ benchmark }: { benchmark: NonNullable<CalculationResult['dealTermBenchmark']> }) {
  const c = benchmark.comparableDeals;
  const conf = benchmark.confidence === 'high' ? 'High' : benchmark.confidence === 'medium' ? 'Medium' : 'Low';
  return (
    <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
      Ranges are the 10th to 90th percentile of comparable primary-sourced deals: {c.sameStageAndArea} at this stage in
      this area, {c.sameStage} at this stage overall. Confidence: <span className="font-medium text-slate-700 dark:text-slate-200">{conf}</span>.
      {benchmark.inputsUsed.counterpartyTier === 'unknown' && ' Choosing the likely licensee narrows the estimate most.'}
      {' '}<a href="/accuracy" className="underline hover:text-teal-500">How accurate is this?</a>
    </p>
  );
}

export default function Results({ result, tier = 'free', onUpgrade, onBuyReport, reportId, userId, userEmail, inputs, fullInputs, onApplyNewInputs, onPartnerMatchesLoaded }: ResultsProps) {
  const { terms, tieredRoyalties, dealRecommendation, negotiationInsight, modifiers, labels, dealTypeLabels, drillDown } = result;
  const isPro = tier === 'pro' || tier === 'portfolio';
  const isReport = tier === 'report';

  // Power Calculation: first-ever free calc gets full unblurred access.
  // Server-side is the source of truth; localStorage is a fast cache.
  const [isPowerCalc, setIsPowerCalc] = useState(() => {
    if (typeof window === 'undefined') return false;
    if (tier !== 'free') return false;
    // Fast initial value from localStorage cache
    return !localStorage.getItem('power_calc_used');
  });

  // Verify power calc status from server on mount
  useEffect(() => {
    if (tier !== 'free') {
      setIsPowerCalc(false);
      return;
    }

    // Check server-side usage to determine if power calc is available
    fetch('/api/usage/calc')
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (data) {
          const serverTotal = data.total ?? 0;
          // Power calc is available only when server says 0 prior calcs.
          // If server says calcs were used but localStorage says otherwise
          // (incognito/cleared), trust the server.
          const powerAvailable = serverTotal === 0;
          setIsPowerCalc(powerAvailable);

          // Sync localStorage cache with server state
          if (!powerAvailable) {
            try { localStorage.setItem('power_calc_used', 'true'); } catch {}
          }
        }
      })
      .catch(() => {
        // On network error, keep the localStorage-based value
      });
  }, [tier]);

  // Mark power calc as used on server + localStorage after this calc renders
  useEffect(() => {
    if (tier === 'free' && isPowerCalc && typeof window !== 'undefined') {
      // Mark locally immediately
      try { localStorage.setItem('power_calc_used', 'true'); } catch {}
      // Server-side marking happens via the POST to /api/usage/calc
      // in useCalculation.handleCalculate -- no need to duplicate here
    }
  }, [tier, isPowerCalc]);

  // Build per-field warning text from non-critical guardrail warnings
  const fieldWarnings = useMemo(() => {
    const map: Record<string, string> = {};
    if (result.warnings) {
      for (const w of result.warnings) {
        if (w.severity !== 'critical' && !map[w.field]) {
          map[w.field] = w.message;
        }
      }
    }
    return map;
  }, [result.warnings]);

  // ── Peer benchmark: ONE comp population ─────────────────────────────────
  // The hero band, QueryConfidenceBadge and MetricCard percentile context all
  // read `peerBenchmark`. It is the live Supabase pool (same scored/filtered
  // pool the Comparables tab renders, recency-weighted) fetched once per
  // query from /api/deals/peer-benchmark. Until that arrives — or if it
  // fails — the bundled static corpus is used and tagged 'offline sample' so
  // the UI never presents the snapshot as the live pool.
  const peerQueryKey = fullInputs
    ? [fullInputs.therapeuticArea, fullInputs.phase, fullInputs.modality, fullInputs.indication, fullInputs.dealType, fullInputs.territory]
        .map(v => v ?? '').join('|')
    : '';

  const offlinePeerBenchmark = useMemo<PeerBenchmarkSummary | null>(() => {
    if (!fullInputs) return null;
    return toOfflineSample(computePeerBenchmark({
      therapeuticArea: fullInputs.therapeuticArea,
      phase: fullInputs.phase,
      modality: fullInputs.modality,
      indication: fullInputs.indication,
      dealType: fullInputs.dealType,
      territory: fullInputs.territory,
    }));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peerQueryKey]);

  const [livePeerBenchmark, setLivePeerBenchmark] = useState<{ key: string; value: PeerBenchmarkSummary } | null>(null);

  useEffect(() => {
    if (!fullInputs?.therapeuticArea) return;
    const key = peerQueryKey;
    const controller = new AbortController();
    const params = new URLSearchParams({
      therapeuticArea: fullInputs.therapeuticArea,
      phase: fullInputs.phase || '',
      modality: fullInputs.modality || '',
      indication: fullInputs.indication || '',
      dealType: fullInputs.dealType || '',
      territory: fullInputs.territory || '',
    });
    fetch(`/api/deals/peer-benchmark?${params}`, { signal: controller.signal })
      .then(res => (res.ok ? res.json() : Promise.reject(new Error(`peer-benchmark ${res.status}`))))
      .then((data: PeerBenchmarkSummary & { error?: string }) => {
        if (controller.signal.aborted) return;
        if (!data || data.error || typeof data.n !== 'number' || !data.upfrontPercentiles) return;
        setLivePeerBenchmark({ key, value: { ...data, source: 'live' } });
      })
      .catch(err => {
        if (controller.signal.aborted) return;
        // Keep the labelled offline sample; do not surface a toast for this.
        console.warn('[Results] live peer benchmark unavailable, showing offline sample:', err);
      });
    return () => controller.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peerQueryKey]);

  // Live result wins when it belongs to the current query; otherwise the
  // labelled offline sample. Null when there is no usable pool at all.
  const peerBenchmark = useMemo<PeerBenchmarkSummary | null>(() => {
    const live = livePeerBenchmark && livePeerBenchmark.key === peerQueryKey ? livePeerBenchmark.value : null;
    const bm = live ?? offlinePeerBenchmark;
    return bm && bm.n >= 3 ? bm : null;
  }, [livePeerBenchmark, offlinePeerBenchmark, peerQueryKey]);

  // Confidence for the headline cards, derived from peer-benchmark breadth
  // rather than hardcoded: n >= 15 on a strict match → high, n >= 5 (not
  // global) → medium, else low. Milestone cards step down from there.
  // Verified comparable deals ("Deals like yours", top of the summary tab).
  // Once loaded, their confidence label is the page's confidence so the
  // headline cards never say "high" while the comps block says "low".
  const verifiedComps = useVerifiedComps(fullInputs);
  const compsConfidence = verifiedConfidence(verifiedComps, result);

  const peerConfidence: 'high' | 'medium' | 'low' = useMemo(() => {
    if (compsConfidence) return compsConfidence.level;
    if (!peerBenchmark) return 'low';
    const { n, matchLevel } = peerBenchmark;
    if (n >= 15 && matchLevel === 'strict') return 'high';
    if (n >= 5 && matchLevel !== 'global') return 'medium';
    return 'low';
  }, [peerBenchmark, compsConfidence]);
  const stepDownConfidence = (l: 'high' | 'medium' | 'low'): 'high' | 'medium' | 'low' => (l === 'high' ? 'medium' : 'low');
  const milestoneConfidence = stepDownConfidence(peerConfidence);
  const commercialConfidence = stepDownConfidence(milestoneConfidence);

  // Compute percentile context for a metric value against the matching peer
  // benchmark distribution (upfront vs total deal value are separate).
  const getPercentileContext = useCallback((metricMedian: number, metric: 'upfront' | 'totalDeal' = 'upfront'): { percentile: number; label: string; source: PeerBenchmarkSummary['source'] } | undefined => {
    if (!peerBenchmark) return undefined;
    const nDisclosed = metric === 'totalDeal' ? peerBenchmark.nDisclosedTotal : peerBenchmark.nDisclosedUpfront;
    if (nDisclosed < 3) return undefined;
    const { p10, p25, p50, p75, p90 } = metric === 'totalDeal' ? peerBenchmark.totalDealPercentiles : peerBenchmark.upfrontPercentiles;
    // Linear interpolation to estimate percentile
    const points = [
      { p: 10, v: p10 },
      { p: 25, v: p25 },
      { p: 50, v: p50 },
      { p: 75, v: p75 },
      { p: 90, v: p90 },
    ];
    let percentile = 50;
    if (metricMedian <= points[0].v) {
      percentile = points[0].p * (metricMedian / Math.max(points[0].v, 1));
    } else if (metricMedian >= points[points.length - 1].v) {
      percentile = Math.min(99, points[points.length - 1].p + (10 * (metricMedian - points[points.length - 1].v) / Math.max(points[points.length - 1].v, 1)));
    } else {
      for (let i = 0; i < points.length - 1; i++) {
        if (metricMedian >= points[i].v && metricMedian <= points[i + 1].v) {
          const ratio = (metricMedian - points[i].v) / Math.max(points[i + 1].v - points[i].v, 1);
          percentile = points[i].p + ratio * (points[i + 1].p - points[i].p);
          break;
        }
      }
    }
    const label = percentile < 25 ? 'below market' : percentile > 75 ? 'above market' : 'at market';
    return { percentile, label, source: peerBenchmark.source };
  }, [peerBenchmark]);

  // Deal-type-aware labels — prevents licensing terminology from leaking into acquisitions, options, etc.
  const metricBadges = getMetricBadges(dealTypeLabels);
  const metricTooltips = getMetricTooltips(dealTypeLabels);
  const dtl = dealTypeLabels; // shorthand
  const hasFullAccess = isPro || isReport || isPowerCalc;
  const { trackProFeatureClick, trackExportAttempted, trackUpgradeCtaClick, isAuthenticated } = useTracking();
  const [activeTab, setActiveTab] = useState<'summary' | 'analysis' | 'comparables' | 'playbook'>('summary');
  const [scenarioFlip, setScenarioFlip] = useState<{ label: string; field: string; newValue: string; result: CalculationResult } | null>(null);
  const [expandedCard, setExpandedCard] = useState<string | null>(null);
  const [partnerMatches, setPartnerMatches] = useState<PartnerForPDF[]>([]);
  const [buyerSpecificValuations, setBuyerSpecificValuations] = useState<any>(null);
  const [showShareModal, setShowShareModal] = useState(false);
  const [showPlaybookModal, setShowPlaybookModal] = useState(false);
  const [cachedPlaybook, setCachedPlaybook] = useState<import('@/lib/ai/playbook-generator').NegotiationPlaybook | null>(null);
  const [emailForResults, setEmailForResults] = useState('');
  const [emailSubmitted, setEmailSubmitted] = useState(false);
  const [emailSubmitting, setEmailSubmitting] = useState(false);
  const [showEmailGate, setShowEmailGate] = useState(false);
  const [dealMemo, setDealMemo] = useState<DealMemo | null>(null);
  const [memoLoading, setMemoLoading] = useState(false);
  const [memoError, setMemoError] = useState<string | null>(null);
  const [showReportModal, setShowReportModal] = useState(false);
  const [reportFormat, setReportFormat] = useState<'pdf' | 'excel'>('pdf');
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const [compareItem, setCompareItem] = useState<CalculationHistoryItem | null>(null);
  const [showHistoryPicker, setShowHistoryPicker] = useState(false);
  const [showTour, setShowTour] = useState(false);
  const [hasHistory, setHasHistory] = useState(false);
  const comparisonRef = useRef<HTMLDivElement>(null);

  // Auto-launch results tour for Pro/Report users who haven't seen it
  useEffect(() => {
    if (!hasFullAccess) return;
    const timer = setTimeout(() => {
      if (shouldShowResultsTour()) setShowTour(true);
    }, 1500); // Give sections time to render
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pre-generate memo + playbook in background as soon as results load (Pro/Report only)
  // This way they're cached before the user clicks "Download Report"
  const pregenStartedRef = useRef(false);
  useEffect(() => {
    if (pregenStartedRef.current) return;
    if (!hasFullAccess || !fullInputs || dealMemo) return;
    pregenStartedRef.current = true;

    // Fire and forget — results stored in state via setDealMemo
    const pregenMemo = async (retries = 2) => {
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const res = await fetch('/api/deal-memo', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reportId: reportId || undefined,
              userId: userId || undefined,
              email: userEmail || undefined,
              inputs: fullInputs,
              results: result,
              labels: { phase: labels.phase, modality: labels.modality, indication: labels.indication },
            }),
            keepalive: true,
          });
          if (res.ok) {
            const data = await res.json();
            if (data.memo || data.executive_summary) {
              setDealMemo(data.memo || data);
              return;
            }
          }
          // Retry on failure
          if (attempt < retries) await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        } catch {
          if (attempt < retries) await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        }
      }
    };

    // Pre-generate playbook in background too
    const pregenPlaybook = async (retries = 2) => {
      if (!inputs) return;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const res = await fetch('/api/playbook', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              userId: userId || undefined,
              email: userEmail || undefined,
              inputs: { modality: fullInputs.modality, phase: fullInputs.phase, indication: fullInputs.indication, territory: fullInputs.territory },
              results: { terms: result.terms, tieredRoyalties: result.tieredRoyalties, dealRecommendation: result.dealRecommendation, negotiationInsight: result.negotiationInsight, modifiers: result.modifiers },
              labels: { phase: labels.phase, modality: labels.modality, indication: labels.indication },
            }),
            keepalive: true,
          });
          if (res.ok) {
            const data = await res.json();
            if (data.playbook) {
              setCachedPlaybook(data.playbook);
              return;
            }
          }
          if (attempt < retries) await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        } catch {
          if (attempt < retries) await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        }
      }
    };

    // Start memo at 500ms, playbook at 1000ms (stagger to avoid contention)
    const memoTimer = setTimeout(() => pregenMemo(), 500);
    const playbookTimer = setTimeout(() => pregenPlaybook(), 1000);
    return () => { clearTimeout(memoTimer); clearTimeout(playbookTimer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasFullAccess, fullInputs]);

  // Financial modeling state
  const [financialModel, setFinancialModel] = useState<FinancialModelResult | null>(null);

  // Custom comp set lifted out of ComparableDeals — drives the ensemble's
  // comparable-transactions method when present (null = auto filter).
  const [comparablesOverride, setComparablesOverride] = useState<ComparablesOverride | null>(null);
  const comparablesOverrideRef = useRef<ComparablesOverride | null>(null);
  comparablesOverrideRef.current = comparablesOverride;
  // Latest ClinicalTrials.gov pipeline payload so override re-runs keep real competitor data
  const pipelineDataRef = useRef<PipelineIntelligenceData | undefined>(undefined);

  const handleComparableSelection = useCallback((sel: ComparablesOverride | null) => {
    setComparablesOverride(prev => {
      if (!sel && !prev) return prev;
      if (sel && prev
        && prev.ids.length === sel.ids.length
        && prev.ids.every((id, i) => id === sel.ids[i])
        && prev.totalValue.median === sel.totalValue.median
        && prev.upfront.median === sel.upfront.median) return prev;
      return sel;
    });
  }, []);

  // A new query invalidates any custom comp set
  useEffect(() => {
    setComparablesOverride(null);
    pipelineDataRef.current = undefined;
  }, [fullInputs?.therapeuticArea, fullInputs?.phase, fullInputs?.modality, fullInputs?.indication, fullInputs?.dealType]);
  const [serverData, setServerData] = useState<{ competitiveLandscape?: CompetitiveLandscape; dealFlowForecast?: DealFlowForecast }>({});

  // Tornado sensitivity (memoized, computed alongside financial model)
  const tornadoSensitivities = useMemo(() => {
    if (!fullInputs || !result) return null;
    try {
      const sensitivities = computeTornadoSensitivities(fullInputs, result);
      return sensitivities.length > 0 ? sensitivities : null;
    } catch (err) {
      console.error('[TornadoSensitivity] Failed to compute:', err);
      return null;
    }
  }, [fullInputs, result]);

  // Track previous result values for sensitivity analysis delta badges
  const isFirstRenderRef = useRef(true);
  const [previousTerms, setPreviousTerms] = useState<{
    upfront: number;
    totalDealValue: number;
    devMilestones: number;
    regMilestones: number;
    commMilestones: number;
  } | null>(null);

  // Use a ref to always hold the "current" medians so we can capture them before they change
  const currentMediansRef = useRef({
    upfront: terms.upfront.median,
    totalDealValue: terms.totalDealValue.median,
    devMilestones: terms.devMilestones.median,
    regMilestones: terms.regMilestones.median,
    commMilestones: terms.commMilestones.median,
  });

  useEffect(() => {
    const prev = currentMediansRef.current;
    const curr = {
      upfront: terms.upfront.median,
      totalDealValue: terms.totalDealValue.median,
      devMilestones: terms.devMilestones.median,
      regMilestones: terms.regMilestones.median,
      commMilestones: terms.commMilestones.median,
    };

    // Only show delta when values actually changed (not first render)
    if (!isFirstRenderRef.current && (
      prev.upfront !== curr.upfront ||
      prev.totalDealValue !== curr.totalDealValue ||
      prev.devMilestones !== curr.devMilestones ||
      prev.regMilestones !== curr.regMilestones ||
      prev.commMilestones !== curr.commMilestones
    )) {
      setPreviousTerms({ ...prev });
    }

    // Update ref to current values
    currentMediansRef.current = curr;
    isFirstRenderRef.current = false;
  }, [terms]);

  // Check if there's calculation history for the Compare button
  useEffect(() => {
    const history = getHistory();
    setHasHistory(history.length > 0);
  }, []);

  // Auto-scroll to comparison panel when a compare item is selected
  useEffect(() => {
    if (compareItem && comparisonRef.current) {
      setTimeout(() => {
        comparisonRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 100);
    }
  }, [compareItem]);

  // Run financial modeling pipeline (rNPV, Monte Carlo, scenarios, FX)
  useEffect(() => {
    if (!fullInputs || !result) return;
    let cancelled = false;
    try {
      // Initial synchronous run with template-based competitive dynamics
      const fm = runFinancialModel(fullInputs, result, epiData.indications, undefined, comparablesOverrideRef.current);
      setFinancialModel(fm);

      // Async upgrade: fetch real pipeline competitors and re-run the model
      // so the competitive dynamics section uses live ClinicalTrials.gov data
      // instead of calibrated templates. Non-blocking — initial render shows
      // template results, then upgrades when pipeline data arrives.
      const launchYearAbs = new Date().getFullYear() + Math.ceil(fm.rnpv.yearsToMarket);
      fetch('/api/pipeline-competitors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          therapeuticArea: fullInputs.therapeuticArea,
          indication: fullInputs.indication,
          modality: fullInputs.modality,
          phase: fullInputs.phase,
          launchYear: launchYearAbs,
        }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((payload) => {
          if (cancelled) return;
          if (payload?.data?.knownCompetitors?.length > 0) {
            // Re-run with real pipeline intelligence
            pipelineDataRef.current = payload.data;
            const upgradedFm = runFinancialModel(
              fullInputs,
              result,
              epiData.indications,
              payload.data,
              comparablesOverrideRef.current,
            );
            if (!cancelled) setFinancialModel(upgradedFm);
          }
        })
        .catch(() => { /* silent fallback — keep template results */ });
    } catch (err) {
      captureClientError(err, 'Results', { context: 'FinancialModel pipeline error' });
    }
    return () => { cancelled = true; };
  }, [fullInputs, result]);

  // Re-run the (synchronous, ~300ms) financial model when the custom comp set
  // changes. Debounced 300ms so rapid checkbox toggles coalesce.
  const overrideRunMountedRef = useRef(false);
  useEffect(() => {
    if (!overrideRunMountedRef.current) { overrideRunMountedRef.current = true; return; }
    if (!fullInputs || !result) return;
    const timer = setTimeout(() => {
      try {
        const fm = runFinancialModel(fullInputs, result, epiData.indications, pipelineDataRef.current, comparablesOverride);
        setFinancialModel(fm);
      } catch (err) {
        captureClientError(err, 'Results', { context: 'FinancialModel comparablesOverride re-run' });
      }
    }, 300);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [comparablesOverride]);

  // Eager partner match fetch — needed by BuyerSpecificPanel in Analysis tab
  // Retries if first attempt failed (e.g., auth timeout) when tier resolves
  const partnerFetchedRef = useRef(false);
  useEffect(() => {
    if (!inputs) return;
    if (partnerFetchedRef.current && partnerMatches.length > 0) return;
    if (tier === 'free' || tier === 'starter') return;
    partnerFetchedRef.current = true;
    fetch('/api/partners/match', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modality: inputs.modality,
        development_phase: inputs.phase,
        indication_category: inputs.indication,
        territory_scope: inputs.territory,
        therapeutic_area: fullInputs?.therapeuticArea,
        tier: tier,
      }),
    })
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (data?.matches?.length > 0) {
          setPartnerMatches(data.matches.map((m: any) => ({
            company_name: m.company_name,
            company_id: m.company_id || m.company_name,
            match_score: m.match_score,
            match_reasons: m.match_reasons || [],
            deals_last_12mo: m.deals_last_12mo || 0,
            hq_country: m.hq_country,
            company_type: m.company_type || null,
            strategic_context: m.strategic_context || null,
            pharma_intent: m.pharma_intent || null,
          })));
        }
      })
      .catch(() => { partnerFetchedRef.current = false; });
  }, [inputs, fullInputs, tier]);

  // Fetch server-side financial data (competitive landscape, deal flow forecast)
  useEffect(() => {
    if (!fullInputs) return;
    const params = new URLSearchParams({
      therapeuticArea: fullInputs.therapeuticArea,
      indication: fullInputs.indication,
      modality: fullInputs.modality,
    });
    fetch(`/api/financial?${params}`)
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (data) setServerData({ competitiveLandscape: data.competitiveLandscape, dealFlowForecast: data.dealFlowForecast });
      })
      .catch(() => { /* non-critical — panels render empty */ });
  }, [fullInputs]);

  // Build compare label from history item
  const compareLabel = compareItem
    ? `${compareItem.labels.phase} ${compareItem.labels.modality} -- ${historyFormatDate(compareItem.timestamp)}`
    : '';

  // Compute context lines comparing metrics against phase baselines
  const contextLines = useMemo(() => {
    if (!fullInputs) return {};

    const ta = fullInputs.therapeuticArea;
    const phase = fullInputs.phase;

    // Pick the right baselines for the therapeutic area. Must use the
    // calibrated (Supabase-overlaid) baselines — the same ones the engine
    // used — otherwise the "% above median" line compares against the
    // static JSON and contradicts the peer-percentile "at market" label.
    const live = getBenchmarksSync();
    const baselines = ta === 'metabolic'
      ? live.metabolicPhaseBaselines[phase]
      : ta === 'immunology'
      ? live.immunologyPhaseBaselines[phase]
      : ta === 'neurology'
      ? live.neurologyPhaseBaselines[phase]
      : live.phaseBaselines[phase];

    if (!baselines) return {};

    const taLabel = ta === 'oncology' ? 'oncology'
      : ta === 'neurology' ? 'neurology'
      : ta === 'immunology' ? 'immunology'
      : 'metabolic';
    const phaseLabel = benchmarks.labels.phases[phase];

    function buildContextLine(actual: number, baseline: number, metricLabel: string): string {
      if (baseline === 0) return '';
      const pctDiff = Math.round(((actual - baseline) / baseline) * 100);
      if (Math.abs(pctDiff) <= 5) {
        return `In line with typical ${phaseLabel} ${taLabel} ${metricLabel}`;
      }
      const direction = pctDiff > 0 ? 'above' : 'below';
      return `${Math.abs(pctDiff)}% ${direction} ${phaseLabel} ${taLabel} median`;
    }

    return {
      totalDealValue: buildContextLine(terms.totalDealValue.median, baselines.totalValue.median, 'deal terms'),
      upfront: buildContextLine(terms.upfront.median, baselines.upfront.median, 'upfront'),
      devMilestones: '',
      regMilestones: '',
      commMilestones: '',
    };
  }, [fullInputs, terms]);

  // Copy results to clipboard
  const handleCopyResults = useCallback(() => {
    const taLabel = fullInputs?.therapeuticArea
      ? fullInputs.therapeuticArea.charAt(0).toUpperCase() + fullInputs.therapeuticArea.slice(1)
      : '';
    const text = [
      `${taLabel} | ${labels.phase} | ${labels.modality} | ${labels.indication}`,
      '',
      `Total Deal Value: ${formatCurrency(terms.totalDealValue.median)} (range: ${formatCurrency(terms.totalDealValue.low)} - ${formatCurrency(terms.totalDealValue.high)})`,
      `Upfront Payment: ${formatCurrency(terms.upfront.median)} (range: ${formatCurrency(terms.upfront.low)} - ${formatCurrency(terms.upfront.high)})`,
      `Development Milestones: ${formatCurrency(terms.devMilestones.median)} (range: ${formatCurrency(terms.devMilestones.low)} - ${formatCurrency(terms.devMilestones.high)})`,
      `Regulatory Milestones: ${formatCurrency(terms.regMilestones.median)} (range: ${formatCurrency(terms.regMilestones.low)} - ${formatCurrency(terms.regMilestones.high)})`,
      `Commercial Milestones: ${formatCurrency(terms.commMilestones.median)} (range: ${formatCurrency(terms.commMilestones.low)} - ${formatCurrency(terms.commMilestones.high)})`,
      `Royalties: ${tieredRoyalties.base.low}% - ${tieredRoyalties.highTier.high}%`,
      '',
      `Deal Structure (${dtl?.dealTypeDisplay || 'Licensing'}): ${dtl?.recommendationPrefix || `${dealRecommendation.upfrontPercent}% Upfront / ${dealRecommendation.milestonePercent}% Milestones`}`,
      `Generated by Solidus`,
    ].join('\n');

    navigator.clipboard.writeText(text);
  }, [fullInputs, labels, terms, tieredRoyalties, dealRecommendation]);

  const handleGenerateMemo = useCallback(async () => {
    if (memoLoading || dealMemo) return;
    setMemoLoading(true);
    setMemoError(null);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 55000); // 55s client timeout
    try {
      const response = await fetch('/api/deal-memo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportId: reportId || undefined,
          userId: userId || undefined,
          email: userEmail || undefined,
          inputs: fullInputs,
          results: result,
          labels: { phase: labels.phase, modality: labels.modality, indication: labels.indication },
        }),
        signal: controller.signal,
        keepalive: true,
      });
      clearTimeout(timeoutId);
      if (!response.ok) {
        throw new Error('Failed to generate memo');
      }
      const data = await response.json();
      setDealMemo(data.memo || data);
    } catch (err) {
      clearTimeout(timeoutId);
      const isTimeout = err instanceof DOMException && err.name === 'AbortError';
      setMemoError(isTimeout ? 'Generation timed out. Please try again — it usually works on the second attempt.' : 'Unable to generate memo. Please try again.');
      sonnerToast.error(isTimeout ? 'Deal memo timed out — try again' : 'Failed to generate deal memo');
    } finally {
      setMemoLoading(false);
    }
  }, [memoLoading, dealMemo, reportId, userId, userEmail, fullInputs, result, labels]);

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!emailForResults || emailSubmitting) return;
    setEmailSubmitting(true);
    try {
      // Save to newsletter + send results via email
      const emailRes = await fetch('/api/email-results', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: emailForResults,
          analysis: `${labels.phase} ${labels.modality} ${labels.indication}`,
          territory: (labels as Record<string, string>).territory || 'Global',
          upfront_low: formatCurrency(terms.upfront.low),
          upfront_high: formatCurrency(terms.upfront.high),
          upfront_median: formatCurrency(terms.upfront.median),
          total_low: formatCurrency(terms.totalDealValue.low),
          total_high: formatCurrency(terms.totalDealValue.high),
          total_median: formatCurrency(terms.totalDealValue.median),
          royalty_low: (terms as unknown as Record<string, { low?: number; high?: number }>).royaltyRate?.low,
          royalty_high: (terms as unknown as Record<string, { low?: number; high?: number }>).royaltyRate?.high,
        }),
      });
      if (!emailRes.ok) {
        console.error('Email results API error:', await emailRes.text());
      }
      // Also save to newsletter subscribers
      fetch('/api/newsletter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: emailForResults,
          source: 'results_gate',
          calculation_context: {
            modality: labels.modality,
            phase: labels.phase,
            indication: labels.indication,
            territory: (labels as Record<string, string>).territory,
            upfront_median: terms.upfront.median,
            total_deal_value_median: terms.totalDealValue.median,
          },
        }),
      }).catch(() => {});
      setEmailSubmitted(true);
      sessionStorage.setItem('email_captured', 'true');
      // If this was triggered by PDF gate, open report modal
      if (showEmailGate) {
        setShowEmailGate(false);
        setReportFormat('pdf');
        setShowReportModal(true);
      }
    } catch {
      // Still mark as submitted for UX
      setEmailSubmitted(true);
    } finally {
      setEmailSubmitting(false);
    }
  };

  const handleFreePDFClick = () => {
    if (sessionStorage.getItem('email_captured') || emailSubmitted) {
      trackExportAttempted('pdf');
      setReportFormat('pdf');
      setShowReportModal(true);
    } else {
      setShowEmailGate(true);
    }
  };

  const handleLinkedInShare = () => {
    const text = `${labels.phase} ${labels.modality} deals for ${labels.indication}: Upfront ${formatCurrency(terms.upfront.low)}-${formatCurrency(terms.upfront.high)}, Total value up to ${formatCurrency(terms.totalDealValue.high)}.\n\nBenchmark your deal terms: https://solidus.ambrosiaventures.co/calculator`;
    const url = `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent('https://solidus.ambrosiaventures.co/calculator')}&summary=${encodeURIComponent(text)}`;
    window.open(url, '_blank', 'width=600,height=500');
  };

  const handleXShare = () => {
    const text = `${labels.phase} ${labels.modality} deal for ${labels.indication}: Upfront ${formatCurrency(terms.upfront.low)}-${formatCurrency(terms.upfront.high)}, Total value up to ${formatCurrency(terms.totalDealValue.high)}. solidus.ambrosiaventures.co`;
    window.open(`https://x.com/intent/tweet?text=${encodeURIComponent(text)}`, '_blank', 'width=600,height=400');
  };

  const handleEmailShare = () => {
    const subject = `Biopharma Deal Benchmark: ${labels.phase} ${labels.modality} — ${labels.indication}`;
    const body = `Upfront: ${formatCurrency(terms.upfront.low)}-${formatCurrency(terms.upfront.high)}\nTotal Value: up to ${formatCurrency(terms.totalDealValue.high)}\n\nView benchmarks: https://solidus.ambrosiaventures.co/calculator`;
    window.location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  };

  const handleDownloadPDF = () => {
    try { trackExportAttempted('pdf'); } catch {}
    setReportFormat('pdf');
    setShowReportModal(true);
  };

  const handleDownloadExcel = () => {
    try { trackExportAttempted('excel'); } catch {}
    setReportFormat('excel');
    setShowReportModal(true);
  };

  // Preload ExcelJS chunk on hover so it's cached before the modal opens
  const handlePreloadExcel = useCallback(() => {
    import('@/lib/generateExcel').catch(() => {});
  }, []);

  const handleDownloadExecutiveSummary = useCallback(() => {
    if (!fullInputs || !result) return;

    import('@/lib/report').then(({ generateExecutiveSummaryPDF }) => {
      const pdfData = {
        result,
        inputs: fullInputs,
        riskScore: calculateRiskScore(fullInputs),
      };
      generateExecutiveSummaryPDF(pdfData);
    });
  }, [fullInputs, result]);

  const handlePartnerMatchesLoaded = (matches: PartnerMatchForPDF[]) => {
    setPartnerMatches(matches as PartnerForPDF[]);
    // Also notify parent component if callback provided
    onPartnerMatchesLoaded?.(matches);
  };

  const handleProFeatureClick = (feature: string) => {
    trackProFeatureClick(feature as 'export_excel' | 'export_pdf' | 'comparable_deals' | 'saved_scenarios' | 'team_sharing', 'results_section');
    window.dispatchEvent(new CustomEvent('pro-feature-click', { detail: { feature } }));
    onUpgrade?.();
  };

  const handleUpgradeClick = () => {
    trackUpgradeCtaClick('results_section');
    onUpgrade?.();
  };

  const getBarWidth = (median: number, max: number) => {
    return Math.min((median / max) * 100, 100);
  };

  const maxTotalValue = terms.totalDealValue.high;

  const toggleCard = (cardId: string) => {
    setExpandedCard(expandedCard === cardId ? null : cardId);
  };

  // Determine if a card can be expanded (free users can only expand upfront)
  const canExpandCard = (cardId: string) => {
    if (hasFullAccess) return true;
    return cardId === 'upfront';
  };

  return (
    <div role="region" aria-live="polite" aria-label="Deal analysis results" className="card-elevated overflow-hidden">
      {/* Header */}
      <ResultsHeader
        labels={labels}
        isPro={isPro}
        hasFullAccess={hasFullAccess}
        tier={tier}
        inputs={inputs}
        onDownloadPDF={handleDownloadPDF}
        onDownloadExcel={handleDownloadExcel}
        onPreloadExcel={handlePreloadExcel}
        onFreePDFClick={handleFreePDFClick}
        onShare={() => setShowShareModal(true)}
        onLinkedInShare={handleLinkedInShare}
        onXShare={handleXShare}
        onEmailShare={handleEmailShare}
        onDownloadExecutiveSummary={handleDownloadExecutiveSummary}
        onCompare={() => setShowHistoryPicker(true)}
        hasHistory={hasHistory}
        onCopyResults={handleCopyResults}
        onBuyReport={onBuyReport}
      />

      {/* Email confirmed bar */}
      {emailSubmitted && (
        <div className="px-4 sm:px-6 lg:px-8 py-2.5 bg-teal-50 dark:bg-teal-900/20 border-b border-teal-100 dark:border-teal-800 text-center">
          <span className="text-sm text-teal-700 dark:text-teal-400 font-medium">✓ Full results unlocked. Check your inbox for a copy.</span>
        </div>
      )}

      {/* Email Gate Modal for Free PDF */}
      {showEmailGate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-slate-900/60 dark:bg-black/70 backdrop-blur-sm" onClick={() => setShowEmailGate(false)} />
          <div className="relative bg-white dark:bg-slate-800 rounded-2xl shadow-xl max-w-xs sm:max-w-sm w-full p-4 sm:p-6">
            <h3 className="text-lg font-bold text-slate-900 dark:text-white mb-2">Download Your PDF Report</h3>
            <p className="text-sm text-slate-600 dark:text-slate-400 mb-4">Enter your email to receive the PDF and get weekly deal insights.</p>
            <form onSubmit={handleEmailSubmit} className="space-y-3">
              <input
                type="email"
                value={emailForResults}
                onChange={(e) => setEmailForResults(e.target.value)}
                placeholder="your@email.com"
                required
                autoFocus
                aria-label="Email address"
                className="w-full px-4 py-2.5 text-sm rounded-xl border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-700 text-slate-800 dark:text-white focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
              <button
                type="submit"
                disabled={emailSubmitting}
                className="w-full py-2.5 text-sm font-semibold bg-gradient-to-r from-teal-500 to-cyan-500 text-white rounded-xl hover:from-teal-600 hover:to-cyan-600 transition-all disabled:opacity-50"
              >
                {emailSubmitting ? 'Processing...' : 'Get PDF Report'}
              </button>
            </form>
            <button onClick={() => setShowEmailGate(false)} aria-label="Close dialog" className="absolute top-3 right-3 w-10 h-10 flex items-center justify-center text-slate-400 hover:text-slate-600 dark:hover:text-slate-300">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
        </div>
      )}

      {/* Tab bar */}
      {/* Usage limit banner for free users (non-power-calc) */}
      {!hasFullAccess && tier === 'free' && (
        <div className="px-4 sm:px-6 lg:px-8 py-2 bg-amber-500/10 border-b border-amber-500/20 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
            <span className="text-xs text-amber-300 font-medium">Free tier — limited results shown</span>
          </div>
          <button
            onClick={onUpgrade}
            className="text-xs font-semibold text-teal-400 hover:text-teal-300 transition-colors"
          >
            Start Free Trial →
          </button>
        </div>
      )}

      <div className="sticky top-0 z-20 px-4 sm:px-6 lg:px-8 py-2.5 bg-slate-900/95 backdrop-blur-md border-b border-slate-700/50">
        <div className="flex gap-1.5">
          {([
            { id: 'summary' as const, label: 'Summary' },
            { id: 'analysis' as const, label: 'Analysis' },
            { id: 'comparables' as const, label: 'Comparables' },
            { id: 'playbook' as const, label: 'Playbook' },
          ]).map(tab => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`px-3.5 py-1.5 rounded-lg text-sm font-medium transition-all ${
                activeTab === tab.id
                  ? 'bg-teal-500/20 text-teal-300 border border-teal-500/40'
                  : 'bg-slate-800 text-slate-400 border border-transparent hover:text-slate-200 hover:bg-slate-700'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <div className="p-4 sm:p-6 lg:p-8 xl:p-10 bg-gradient-subtle">

        {/* ═══ TAB 1: SUMMARY ═══ */}
        {activeTab === 'summary' && (
        <>
        {/* Deals like yours: real comparable deals first, the estimate second */}
        <DealsLikeYours
          state={verifiedComps}
          result={result}
          inputs={fullInputs}
          hasFullAccess={hasFullAccess}
          onUpgrade={onUpgrade}
          upfrontLabel={dtl?.upfrontLabel}
        />

        {/* Deal Structure Recommendation */}
        <div className="mb-4 sm:mb-6 p-3 sm:p-4 lg:p-5 xl:p-6 bg-gradient-to-r from-teal-50 to-cyan-50 dark:from-teal-900/20 dark:to-cyan-900/20 rounded-xl border border-teal-200 dark:border-teal-800">
          <div className="flex items-start gap-3 sm:gap-4">
            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-gradient-to-br from-teal-500 to-cyan-500 flex items-center justify-center shadow-soft flex-shrink-0">
              <svg className="w-5 h-5 sm:w-6 sm:h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </div>
            <div className="min-w-0 flex-1">
              <h4 className="font-bold text-navy-800 dark:text-white mb-1 text-sm sm:text-base">Recommended Deal Structure{dtl ? ` — ${dtl.dealTypeDisplay}` : ''}</h4>
              <p className="text-base sm:text-lg font-semibold text-teal-700 dark:text-teal-400">
                {dtl?.recommendationPrefix || `${dealRecommendation.upfrontPercent}% Upfront / ${dealRecommendation.milestonePercent}% Milestones`}
              </p>
              <p className="text-xs sm:text-sm text-neutral-600 dark:text-slate-400 mt-1">{dealRecommendation.rationale}</p>
            </div>
          </div>
        </div>

        {/* Power Calculation used banner — shown to free users who already used their one free analysis */}
        {!hasFullAccess && !isPowerCalc && tier === 'free' && (() => {
          // Personalize banner with user's calculation history
          let bannerTitle = "You've used your free Power Analysis";
          let bannerDesc = `Upgrade to Pro for unlimited access to all ${ENGINE_COUNT} engines — rNPV, Monte Carlo, partner matching, deal memos, and more.`;
          try {
            const prefs = JSON.parse(localStorage.getItem('user_prefs') || '{}');
            const tas: string[] = prefs.tas || [];
            if (tas.length > 0) {
              const taCounts = new Map<string, number>();
              for (const ta of tas) taCounts.set(ta, (taCounts.get(ta) || 0) + 1);
              let topTA = ''; let topCount = 0;
              for (const [ta, count] of taCounts) { if (count > topCount) { topTA = ta; topCount = count; } }
              const taDisplay: Record<string, string> = {
                oncology: 'oncology', neurology: 'neurology', immunology: 'immunology',
                metabolic: 'metabolic', cardiovascular: 'cardiovascular', rareDisease: 'rare disease',
                hematology: 'hematology', infectiousDisease: 'infectious disease',
                ophthalmology: 'ophthalmology', dermatology: 'dermatology',
                gastroenterology: 'gastroenterology', womensHealth: "women's health",
              };
              const taName = taDisplay[topTA] || topTA;
              bannerTitle = `You've benchmarked ${tas.length} ${taName} deal${tas.length !== 1 ? 's' : ''}. Upgrade for unlimited access.`;
              bannerDesc = `Pro unlocks all ${ENGINE_COUNT} engines — rNPV, Monte Carlo, partner matching, deal memos, and more for your ${taName} pipeline.`;
            }
          } catch {}
          return (
          <div className="mb-4 rounded-xl border border-amber-500/30 bg-gradient-to-r from-amber-900/20 to-orange-900/20 p-4 sm:p-5">
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-amber-500 to-orange-500 flex items-center justify-center flex-shrink-0">
                <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
              </div>
              <div>
                <h4 className="text-sm font-bold text-amber-200 mb-1">{bannerTitle}</h4>
                <p className="text-xs text-amber-300/70 mb-3">{bannerDesc}</p>
                <button
                  onClick={onUpgrade}
                  className="inline-flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-teal-500 to-cyan-500 text-white text-xs font-semibold rounded-lg hover:from-teal-600 hover:to-cyan-600 transition-all"
                >
                  Unlock Pro — {PRICING.PRO_MONTHLY}
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
                  </svg>
                </button>
              </div>
            </div>
          </div>
          );
        })()}

        {/* Expandable hint for free users */}
        {!hasFullAccess && (
          <div className="mb-4 flex items-center gap-2 text-xs text-neutral-500 dark:text-slate-400">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <span>You&apos;re seeing the summary view. Pro unlocks full drill-down on every metric, comparable deals, and financial modeling.</span>
          </div>
        )}

        {/* Guardrail Warnings Banner */}
        {result.warnings && result.warnings.some((w: GuardrailWarning) => w.severity === 'critical') && (
          <div className="mb-4 rounded-lg border border-amber-300 dark:border-amber-600 bg-amber-50 dark:bg-amber-900/20 p-3">
            <div className="flex items-start gap-2">
              <svg className="w-5 h-5 text-amber-600 dark:text-amber-400 mt-0.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4.5c-.77-.833-2.694-.833-3.464 0L3.34 16.5c-.77.833.192 2.5 1.732 2.5z" />
              </svg>
              <div className="text-sm">
                <p className="font-medium text-amber-800 dark:text-amber-300">Output sanity check flagged potential issues</p>
                <ul className="mt-1 space-y-0.5 text-amber-700 dark:text-amber-400 text-xs">
                  {result.warnings.filter((w: GuardrailWarning) => w.severity === 'critical').map((w: GuardrailWarning, i: number) => (
                    <li key={i}>{w.message}{w.suggestedAction ? ` ${w.suggestedAction}` : ''}</li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        )}

        {/* Custom Assumptions Applied indicator */}
        {financialModel?.rnpv?.customAssumptionsApplied && (
          <div className="mb-3 sm:mb-4 p-3 sm:p-4 bg-teal-50/50 dark:bg-teal-900/10 rounded-xl border border-teal-200/60 dark:border-teal-700/30 flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-teal-100 dark:bg-teal-900/40 flex items-center justify-center flex-shrink-0">
              <svg className="w-4 h-4 text-teal-600 dark:text-teal-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4" />
              </svg>
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold text-teal-800 dark:text-teal-200">Custom Assumptions Applied</p>
              <p className="text-xs text-teal-600 dark:text-teal-400 mt-0.5">
                {financialModel.rnpv.customAssumptionsApplied.overriddenFields.length} model {financialModel.rnpv.customAssumptionsApplied.overriddenFields.length === 1 ? 'parameter' : 'parameters'} customized: {financialModel.rnpv.customAssumptionsApplied.overriddenFields.join(', ')}
              </p>
            </div>
          </div>
        )}

        {/* Deal Summary Strip -- compact single-row overview (Pro/Report only) */}
        {<div className="mb-3 sm:mb-4 rounded-lg border border-neutral-200 dark:border-slate-600 bg-white dark:bg-slate-800 overflow-hidden">
          <div className="flex flex-wrap items-center divide-x divide-neutral-200 dark:divide-slate-600">
            {[
              { label: dtl?.upfrontLabel || 'Upfront', value: formatCurrency(terms.upfront.median), jargon: 'Upfront' },
              { label: 'Milestones', value: formatCurrency(terms.devMilestones.median + terms.regMilestones.median + terms.commMilestones.median) },
              { label: 'Royalty', value: `${tieredRoyalties.base.low}-${tieredRoyalties.highTier.high}%` },
              { label: dtl?.totalValueLabel || 'Total', value: formatCurrency(terms.totalDealValue.median), jargon: 'TDV' },
              ...(financialModel ? [{ label: 'rNPV', value: formatCurrency(financialModel.rnpv.riskAdjustedNPV), jargon: 'rNPV' }] : []),
              ...(financialModel ? [{ label: 'PoS', value: `${(financialModel.rnpv.cumulativePoS * 100).toFixed(0)}%`, jargon: 'PoS' }] : []),
            ].map((item: { label: string; value: string; jargon?: string }, idx) => {
              const showValue = hasFullAccess;
              return (
              <div key={idx} className="flex-1 min-w-[80px] px-2 sm:px-3 py-2 text-center">
                <p className="text-[10px] sm:text-xs text-neutral-500 dark:text-slate-400 uppercase tracking-wider leading-tight">
                  {item.jargon ? <JargonTooltip term={item.jargon}>{item.label}</JargonTooltip> : item.label}
                </p>
                <p className={`font-mono text-sm sm:text-base font-bold leading-tight mt-0.5 ${showValue ? 'text-neutral-900 dark:text-white' : 'text-neutral-900 dark:text-white blur-[6px] select-none'}`}>{item.value}</p>
              </div>
              );
            })}
          </div>
        </div>}

        {/* Scenario Bridge Summary (Pro/Report only) */}
        {financialModel?.defensiveAnalysis && (
          <div className="mb-3 sm:mb-4 flex flex-wrap items-center gap-2 text-xs sm:text-sm font-mono">
            <span className="px-2 py-1 rounded bg-neutral-100 dark:bg-slate-700 text-neutral-700 dark:text-slate-300 border border-neutral-200 dark:border-slate-600">
              Base <span className={`font-bold ${!hasFullAccess ? 'blur-[6px] select-none' : ''}`}>{formatCurrency(financialModel.rnpv.riskAdjustedNPV)}</span>
            </span>
            <span className="px-2 py-1 rounded bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-400 border border-red-200 dark:border-red-800">
              Bear <span className={`font-bold ${!hasFullAccess ? 'blur-[6px] select-none' : ''}`}>{formatCurrency(financialModel.defensiveAnalysis.worstCase.adjustedRNPV)}</span>
              <span className="ml-1 opacity-75">({financialModel.defensiveAnalysis.worstCase.impactPercent > 0 ? '+' : ''}{financialModel.defensiveAnalysis.worstCase.impactPercent.toFixed(0)}%)</span>
            </span>
            <span className="px-2 py-1 rounded bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">
              Bull <span className={`font-bold ${!hasFullAccess ? 'blur-[6px] select-none' : ''}`}>{formatCurrency(financialModel.defensiveAnalysis.bestCase.adjustedRNPV)}</span>
              <span className="ml-1 opacity-75">(+{financialModel.defensiveAnalysis.bestCase.impactPercent.toFixed(0)}%)</span>
            </span>
          </div>
        )}

        {/* Email Gate — blur details until email provided */}
        {!emailSubmitted && !sessionStorage?.getItem?.('email_captured') && !userId && !isPro && (
          <div className="relative mb-8">
            {/* Blurred preview */}
            <div className="absolute inset-0 z-10 flex items-center justify-center">
              <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-700 p-6 sm:p-8 max-w-md w-full mx-4 text-center">
                <div className="w-12 h-12 mx-auto mb-4 rounded-xl bg-gradient-to-br from-teal-500 to-cyan-500 flex items-center justify-center">
                  <svg className="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                  </svg>
                </div>
                <h3 className="text-lg font-bold text-slate-900 dark:text-white mb-2">Unlock full deal breakdown</h3>
                <p className="text-sm text-slate-500 dark:text-slate-400 mb-5">Enter your email to see detailed benchmarks, comparable deals, and sensitivity analysis.</p>
                <form onSubmit={handleEmailSubmit} className="space-y-3">
                  <input
                    type="email"
                    value={emailForResults}
                    onChange={(e) => setEmailForResults(e.target.value)}
                    placeholder="you@company.com"
                    required
                    autoFocus
                    className="w-full px-4 py-3 text-sm rounded-xl border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-700 text-slate-800 dark:text-white focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                  <button
                    type="submit"
                    disabled={emailSubmitting}
                    className="w-full py-3 text-sm font-semibold bg-slate-900 dark:bg-white text-white dark:text-slate-900 rounded-xl hover:bg-slate-800 dark:hover:bg-slate-100 transition-all disabled:opacity-50"
                  >
                    {emailSubmitting ? 'Unlocking...' : 'See Full Results'}
                  </button>
                </form>
                <p className="text-[10px] text-slate-400 dark:text-slate-500 mt-3">
                  We&apos;ll send you weekly deal insights. Unsubscribe anytime.
                </p>
              </div>
            </div>
            {/* Blurred content behind */}
            <div className="opacity-30 pointer-events-none select-none" style={{ minHeight: '400px' }}>
              <div className="grid sm:grid-cols-2 md:grid-cols-3 gap-4 sm:gap-5 lg:gap-6 xl:gap-7">
                {/* Placeholder cards */}
                {[1,2,3,4,5,6].map(i => (
                  <div key={i} className="bg-white dark:bg-slate-800 rounded-xl p-6 border border-slate-200 dark:border-slate-700 h-48" />
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Deal-term benchmark basis: what the headline range is and how many deals stand behind it. */}
        {result.dealTermBenchmark && (
          <DealTermBasis benchmark={result.dealTermBenchmark} />
        )}

        {/* Deal Terms Grid — visible when email captured or authenticated */}
        <div id={TOUR_STEP_IDS.DEAL_TERMS} className={`grid sm:grid-cols-2 md:grid-cols-3 gap-3 sm:gap-3.5 lg:gap-4 ${!emailSubmitted && !sessionStorage?.getItem?.('email_captured') && !userId && !isPro ? 'hidden' : ''}`}>
          {/* Upfront Payment */}
          <MetricCard
            title={dtl?.upfrontLabel || 'Upfront Payment'}
            icon={
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            }
            value={formatRange(terms.upfront)}
            expected={hasFullAccess ? formatCurrency(terms.upfront.median) : 'Unlock with Pro'}
            expectedColor={hasFullAccess ? 'text-teal-600' : 'text-slate-500'}
            badge={metricBadges.upfront.label}
            badgeColor={metricBadges.upfront.color}
            progressWidth={getBarWidth(terms.upfront.median, maxTotalValue)}
            progressColor="bg-gradient-to-r from-teal-500 to-cyan-500"
            drillDown={hasFullAccess ? drillDown?.upfront : undefined}
            isExpanded={expandedCard === 'upfront'}
            onToggle={() => toggleCard('upfront')}
            canExpand={canExpandCard('upfront')}
            isPro={isPro}
            onProClick={() => handleProFeatureClick('comparable_deals')}
            animationIndex={0}
            tooltipContent={metricTooltips.upfront}
            contextLine={hasFullAccess ? contextLines.upfront : undefined}
            previousValue={hasFullAccess ? previousTerms?.upfront : undefined}
            currentValue={hasFullAccess ? terms.upfront.median : undefined}
            warningText={hasFullAccess ? fieldWarnings['upfront'] : undefined}
            percentileContext={hasFullAccess ? getPercentileContext(terms.upfront.median, 'upfront') : undefined}
            confidenceLevel={peerConfidence}
          />

          {/* Total Deal Value — locked for free users */}
          {hasFullAccess ? (
          <MetricCard
            title={dtl?.totalValueLabel || 'Total Deal Value'}
            icon={
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6" />
              </svg>
            }
            value={formatRange(terms.totalDealValue)}
            expected={formatCurrency(terms.totalDealValue.median)}
            expectedColor="text-success-600"
            badge={metricBadges.totalDealValue.label}
            badgeColor={metricBadges.totalDealValue.color}
            progressWidth={getBarWidth(terms.totalDealValue.median, maxTotalValue)}
            progressColor="bg-gradient-to-r from-success-500 to-success-400"
            drillDown={drillDown?.totalDealValue}
            isExpanded={expandedCard === 'totalDealValue'}
            onToggle={() => toggleCard('totalDealValue')}
            canExpand={true}
            isPro={isPro}
            onProClick={() => handleProFeatureClick('comparable_deals')}
            animationIndex={1}
            tooltipContent={metricTooltips.totalDealValue}
            contextLine={contextLines.totalDealValue}
            previousValue={previousTerms?.totalDealValue}
            currentValue={terms.totalDealValue.median}
            warningText={fieldWarnings['totalDealValue']}
            percentileContext={getPercentileContext(terms.totalDealValue.median, 'totalDeal')}
            confidenceLevel={peerConfidence}
          />
          ) : (
          <div className="relative metric-card border-neutral-200 dark:border-slate-600 motion-safe:animate-metric-cascade overflow-hidden" style={{ animationDelay: '100ms' }} onClick={onUpgrade}>
            <div className="absolute inset-0 z-10 bg-white/70 dark:bg-slate-800/80 backdrop-blur-sm flex flex-col items-center justify-center cursor-pointer rounded-xl">
              <svg className="w-6 h-6 text-slate-400 dark:text-slate-500 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" /></svg>
              <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Start Free Trial to Unlock</span>
            </div>
            <div className="opacity-20 pointer-events-none select-none">
              <div className="flex items-center gap-2 mb-4"><div className="w-10 h-10 rounded-xl bg-success-50 dark:bg-success-500/20" /><p className="text-sm font-semibold text-neutral-700 dark:text-slate-200">{dtl?.totalValueLabel || 'Total Deal Value'}</p></div>
              <div className="h-6 bg-neutral-100 dark:bg-slate-700 rounded w-3/4 mb-2" />
              <div className="h-4 bg-neutral-100 dark:bg-slate-700 rounded w-1/2" />
            </div>
          </div>
          )}

          {/* Development Milestones — locked for free */}
          {hasFullAccess ? (
          <MetricCard
            title={dtl?.devMilestoneLabel || 'Development Milestones'}
            icon={<svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z" /></svg>}
            value={formatRange(terms.devMilestones)} expected={formatCurrency(terms.devMilestones.median)} expectedColor="text-cyan-600 dark:text-cyan-400"
            badge={metricBadges.devMilestones.label} badgeColor={metricBadges.devMilestones.color}
            progressWidth={getBarWidth(terms.devMilestones.median, maxTotalValue)} progressColor="bg-gradient-to-r from-cyan-500 to-cyan-400"
            drillDown={drillDown?.devMilestones} isExpanded={expandedCard === 'devMilestones'} onToggle={() => toggleCard('devMilestones')} canExpand={true}
            isPro={isPro} onProClick={() => handleProFeatureClick('comparable_deals')} animationIndex={2} tooltipContent={metricTooltips.devMilestones}
            previousValue={previousTerms?.devMilestones} currentValue={terms.devMilestones.median} warningText={fieldWarnings['devMilestones'] || fieldWarnings['milestones']}
            confidenceLevel={milestoneConfidence}
          />
          ) : (
          <div className="relative metric-card border-neutral-200 dark:border-slate-600 motion-safe:animate-metric-cascade overflow-hidden" style={{ animationDelay: '200ms' }} onClick={onUpgrade}>
            <div className="absolute inset-0 z-10 bg-white/70 dark:bg-slate-800/80 backdrop-blur-sm flex flex-col items-center justify-center cursor-pointer rounded-xl">
              <svg className="w-6 h-6 text-slate-400 dark:text-slate-500 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" /></svg>
              <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Start Free Trial to Unlock</span>
            </div>
            <div className="opacity-20 pointer-events-none select-none"><div className="flex items-center gap-2 mb-4"><div className="w-10 h-10 rounded-xl bg-cyan-50 dark:bg-cyan-500/20" /><p className="text-sm font-semibold text-neutral-700 dark:text-slate-200">{dtl?.devMilestoneLabel || 'Development Milestones'}</p></div><div className="h-6 bg-neutral-100 dark:bg-slate-700 rounded w-3/4 mb-2" /><div className="h-4 bg-neutral-100 dark:bg-slate-700 rounded w-1/2" /></div>
          </div>
          )}

          {/* Regulatory Milestones — locked for free */}
          {hasFullAccess ? (
          <MetricCard
            title={dtl?.regMilestoneLabel || 'Regulatory Milestones'}
            icon={<svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" /></svg>}
            value={formatRange(terms.regMilestones)} expected={formatCurrency(terms.regMilestones.median)} expectedColor="text-cyan-600 dark:text-cyan-400"
            badge={metricBadges.regMilestones.label} badgeColor={metricBadges.regMilestones.color}
            progressWidth={getBarWidth(terms.regMilestones.median, maxTotalValue)} progressColor="bg-gradient-to-r from-teal-500 to-teal-400"
            drillDown={drillDown?.regMilestones} isExpanded={expandedCard === 'regMilestones'} onToggle={() => toggleCard('regMilestones')} canExpand={true}
            isPro={isPro} onProClick={() => handleProFeatureClick('comparable_deals')} animationIndex={3} tooltipContent={metricTooltips.regMilestones}
            previousValue={previousTerms?.regMilestones} currentValue={terms.regMilestones.median} warningText={fieldWarnings['regMilestones']}
            confidenceLevel={milestoneConfidence}
          />
          ) : (
          <div className="relative metric-card border-neutral-200 dark:border-slate-600 motion-safe:animate-metric-cascade overflow-hidden" style={{ animationDelay: '300ms' }} onClick={onUpgrade}>
            <div className="absolute inset-0 z-10 bg-white/70 dark:bg-slate-800/80 backdrop-blur-sm flex flex-col items-center justify-center cursor-pointer rounded-xl">
              <svg className="w-6 h-6 text-slate-400 dark:text-slate-500 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" /></svg>
              <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Start Free Trial to Unlock</span>
            </div>
            <div className="opacity-20 pointer-events-none select-none"><div className="flex items-center gap-2 mb-4"><div className="w-10 h-10 rounded-xl bg-teal-50 dark:bg-teal-500/20" /><p className="text-sm font-semibold text-neutral-700 dark:text-slate-200">{dtl?.regMilestoneLabel || 'Regulatory Milestones'}</p></div><div className="h-6 bg-neutral-100 dark:bg-slate-700 rounded w-3/4 mb-2" /><div className="h-4 bg-neutral-100 dark:bg-slate-700 rounded w-1/2" /></div>
          </div>
          )}

          {/* Commercial Milestones — locked for free */}
          {hasFullAccess ? (
          <MetricCard
            title={dtl?.commMilestoneLabel || 'Commercial Milestones'}
            icon={<svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 8v8m-4-5v5m-4-2v2m-2 4h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>}
            value={formatRange(terms.commMilestones)} expected={formatCurrency(terms.commMilestones.median)} expectedColor="text-cyan-600 dark:text-cyan-400"
            badge={metricBadges.commMilestones.label} badgeColor={metricBadges.commMilestones.color}
            progressWidth={getBarWidth(terms.commMilestones.median, maxTotalValue)} progressColor="bg-gradient-to-r from-cyan-500 to-cyan-400"
            drillDown={drillDown?.commMilestones} isExpanded={expandedCard === 'commMilestones'} onToggle={() => toggleCard('commMilestones')} canExpand={true}
            isPro={isPro} onProClick={() => handleProFeatureClick('comparable_deals')} animationIndex={4} tooltipContent={metricTooltips.commMilestones}
            previousValue={previousTerms?.commMilestones} currentValue={terms.commMilestones.median} warningText={fieldWarnings['commMilestones']}
            confidenceLevel={commercialConfidence}
          />
          ) : (
          <div className="relative metric-card border-neutral-200 dark:border-slate-600 motion-safe:animate-metric-cascade overflow-hidden" style={{ animationDelay: '400ms' }} onClick={onUpgrade}>
            <div className="absolute inset-0 z-10 bg-white/70 dark:bg-slate-800/80 backdrop-blur-sm flex flex-col items-center justify-center cursor-pointer rounded-xl">
              <svg className="w-6 h-6 text-slate-400 dark:text-slate-500 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" /></svg>
              <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Start Free Trial to Unlock</span>
            </div>
            <div className="opacity-20 pointer-events-none select-none"><div className="flex items-center gap-2 mb-4"><div className="w-10 h-10 rounded-xl bg-cyan-50 dark:bg-cyan-500/20" /><p className="text-sm font-semibold text-neutral-700 dark:text-slate-200">{dtl?.commMilestoneLabel || 'Commercial Milestones'}</p></div><div className="h-6 bg-neutral-100 dark:bg-slate-700 rounded w-3/4 mb-2" /><div className="h-4 bg-neutral-100 dark:bg-slate-700 rounded w-1/2" /></div>
          </div>
          )}

          {/* Tiered Royalties — locked for free */}
          {!hasFullAccess ? (
          <div className="relative metric-card border-neutral-200 dark:border-slate-600 motion-safe:animate-metric-cascade overflow-hidden" style={{ animationDelay: '500ms' }} onClick={onUpgrade}>
            <div className="absolute inset-0 z-10 bg-white/70 dark:bg-slate-800/80 backdrop-blur-sm flex flex-col items-center justify-center cursor-pointer rounded-xl">
              <svg className="w-6 h-6 text-slate-400 dark:text-slate-500 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" /></svg>
              <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Start Free Trial to Unlock</span>
            </div>
            <div className="opacity-20 pointer-events-none select-none"><div className="flex items-center gap-2 mb-4"><div className="w-10 h-10 rounded-xl bg-teal-50 dark:bg-teal-500/20" /><p className="text-sm font-semibold text-neutral-700 dark:text-slate-200">{dtl?.royaltyLabel || 'Tiered Royalties'}</p></div><div className="space-y-2"><div className="h-5 bg-neutral-100 dark:bg-slate-700 rounded w-full" /><div className="h-5 bg-neutral-100 dark:bg-slate-700 rounded w-full" /><div className="h-5 bg-neutral-100 dark:bg-slate-700 rounded w-full" /></div></div>
          </div>
          ) : (
          <div
            className={`group metric-card border-neutral-200 dark:border-slate-600 hover:border-teal-200 dark:hover:border-teal-500/50 transition-all duration-300 ${expandedCard === 'royalties' ? 'ring-2 ring-teal-200 dark:ring-teal-500/50' : ''} motion-safe:animate-metric-cascade`}
            style={{ animationDelay: '500ms' }}
          >
            <div
              className={canExpandCard('royalties') ? 'cursor-pointer' : ''}
              onClick={() => {
                if (canExpandCard('royalties')) {
                  toggleCard('royalties');
                } else {
                  handleProFeatureClick('comparable_deals');
                }
              }}
            >
              <div className="flex items-center justify-between gap-2 mb-4">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="w-10 h-10 rounded-xl flex-shrink-0 bg-teal-50 dark:bg-teal-500/20 flex items-center justify-center transition-colors group-hover:bg-teal-100 dark:group-hover:bg-teal-500/30">
                    <svg className="w-5 h-5 text-teal-600 dark:text-teal-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                    </svg>
                  </div>
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-semibold text-neutral-700 dark:text-slate-200 truncate">
                      {dtl?.royaltyLabel || 'Tiered Royalties'}
                      <InfoTooltip content={metricTooltips.royalties} />
                    </p>
                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full border whitespace-nowrap bg-amber-500/20 text-amber-400 border-amber-500/30">
                      Moderate confidence
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  <span className="text-xs font-medium px-2 py-1 rounded-full whitespace-nowrap bg-teal-100 dark:bg-teal-500/20 text-teal-700 dark:text-teal-300">
                    {metricBadges.royalties.label}
                  </span>
                  {canExpandCard('royalties') ? (
                    <svg
                      className={`w-4 h-4 text-neutral-400 transition-transform duration-200 ${expandedCard === 'royalties' ? 'rotate-180' : ''}`}
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                    </svg>
                  ) : (
                    <div className="p-1 bg-navy-100 dark:bg-slate-600 rounded">
                      <svg className="w-3 h-3 text-navy-600 dark:text-slate-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                      </svg>
                    </div>
                  )}
                </div>
              </div>
              <div className="space-y-2">
                <div className="flex justify-between items-center">
                  <span className="text-sm text-neutral-600 dark:text-slate-300">Base (&lt;$500M)</span>
                  <span className="font-bold text-neutral-900 dark:text-white">{tieredRoyalties.base.low}% - {tieredRoyalties.base.high}%</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-sm text-neutral-600 dark:text-slate-300">Mid ($500M-$1B)</span>
                  <span className="font-bold text-neutral-900 dark:text-white">{tieredRoyalties.midTier.low}% - {tieredRoyalties.midTier.high}%</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-sm text-neutral-600 dark:text-slate-300">High (&gt;$1B)</span>
                  <span className="font-bold text-neutral-900 dark:text-white">{tieredRoyalties.highTier.low}% - {tieredRoyalties.highTier.high}%</span>
                </div>
              </div>
              {fieldWarnings['royalties'] && (
                <div className="mt-2 flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
                  <svg className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4.5c-.77-.833-2.694-.833-3.464 0L3.34 16.5c-.77.833.192 2.5 1.732 2.5z" />
                  </svg>
                  <span>{fieldWarnings['royalties']}</span>
                </div>
              )}
            </div>

            {/* Drill-down panel for royalties */}
            {expandedCard === 'royalties' && drillDown?.royalties && (
              <DrillDownPanel data={drillDown.royalties} isRoyalty={true} />
            )}
          </div>
          )}

          {/* Resolved-outcome accuracy for this TA × phase — renders nothing below n = 10 */}
          <OutcomeAccuracyLine
            className="col-span-full -mt-1"
            therapeuticArea={fullInputs?.therapeuticArea}
            phase={fullInputs?.phase ?? inputs?.phase}
          />
        </div>

        {/* Deal Intelligence Brief CTA — primary conversion for non-Pro users */}
        {!hasFullAccess && (
          <div className="mt-4 rounded-xl border border-amber-500/30 bg-gradient-to-r from-amber-900/20 to-orange-900/10 dark:from-amber-900/20 dark:to-orange-900/10 p-5 sm:p-6">
            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-4">
              <div className="flex-1 min-w-0">
                <h4 className="text-sm font-bold text-amber-200 mb-1">One Asset, One Scored Recommendation — Deal Intelligence Brief</h4>
                <p className="text-xs text-amber-300/70">A signed recommendation for your asset — ask, floor, walk-away — with cited comparables, buyers ranked on evidence and a catalyst calendar. Reviewed by the Managing Partner. Within 24 hours of the intake call.</p>
              </div>
              <div className="flex flex-col gap-2 flex-shrink-0">
                <a
                  href="/brief"
                  className="inline-flex items-center gap-2 px-5 py-2.5 bg-gradient-to-r from-amber-500 to-orange-500 text-white text-xs font-semibold rounded-lg hover:from-amber-600 hover:to-orange-600 transition-all whitespace-nowrap"
                >
                  Get Brief — $2,500
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
                  </svg>
                </a>
                <button
                  onClick={onUpgrade}
                  className="text-xs text-teal-400 hover:text-teal-300 transition-colors text-center"
                >
                  Or start Pro trial — {PRICING.PRO_MONTHLY}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Applied Adjustments — moved below metric cards for above-fold density */}
        {modifiers.length > 0 && (
          <div className="mt-3 sm:mt-4 p-3 sm:p-4 bg-white dark:bg-slate-800 rounded-xl border border-neutral-200 dark:border-slate-600 shadow-inner-soft">
            <div className="flex items-center gap-2 mb-2">
              <svg className="w-4 h-4 text-teal-600 dark:text-teal-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4" />
              </svg>
              <p className="text-xs sm:text-sm font-semibold text-neutral-700 dark:text-slate-200">Applied Adjustments</p>
            </div>
            <div className="flex sm:flex-wrap gap-2 overflow-x-auto sm:overflow-visible hide-scrollbar -mx-3 px-3 sm:mx-0 sm:px-0 pb-1 sm:pb-0">
              {modifiers.map((mod, idx) => (
                <div key={idx} className="group relative flex-shrink-0">
                  <span
                    tabIndex={mod.context ? 0 : undefined}
                    role={mod.context ? 'button' : undefined}
                    aria-label={mod.context ? `${mod.name}: ${mod.context}` : undefined}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-9 rounded-lg text-xs font-medium transition-all duration-300 cursor-help focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 ${
                      mod.multiplier > 1
                        ? 'bg-teal-50 dark:bg-teal-500/20 text-teal-700 dark:text-teal-300 border border-teal-200 dark:border-teal-500/30'
                        : mod.multiplier < 1
                        ? 'bg-warning-50 dark:bg-amber-500/20 text-warning-700 dark:text-amber-300 border border-warning-200 dark:border-amber-500/30'
                        : 'bg-neutral-50 dark:bg-slate-700 text-neutral-700 dark:text-slate-300 border border-neutral-200 dark:border-slate-600'
                    }`}
                  >
                    <span className="whitespace-nowrap">{mod.name}</span>
                    {mod.multiplier !== 1 && (
                      <span className="font-bold whitespace-nowrap">
                        ({mod.multiplier > 1 ? '+' : ''}{Math.round((mod.multiplier - 1) * 100)}%)
                      </span>
                    )}
                  </span>
                  {mod.context && (
                    <div role="tooltip" className="invisible group-hover:visible group-focus-within:visible absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-3 py-2 bg-navy-800 dark:bg-slate-700 text-white text-xs rounded-lg opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-all duration-200 pointer-events-none z-[100] shadow-xl min-w-[200px] max-w-[min(280px,calc(100vw-2rem))] text-center leading-relaxed whitespace-normal">
                      {mod.context}
                      <div className="absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent border-t-navy-800 dark:border-t-slate-700" />
                    </div>
                  )}
                </div>
              ))}
              {fullInputs?.differentiationFactors && fullInputs.differentiationFactors.length > 0 && (() => {
                const { computeDifferentiationAdjustment } = require('@/lib/financial/differentiation-profiles');
                const diff = computeDifferentiationAdjustment(fullInputs.differentiationFactors, fullInputs.phase);
                if (diff.totalAdjustment <= 0) return null;
                return (
                  <div className="group relative flex-shrink-0">
                    <span tabIndex={0} role="button" aria-label="Differentiation adjustment breakdown" className="inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-9 rounded-lg text-xs font-medium bg-purple-50 dark:bg-purple-500/20 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-500/30 cursor-help focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500">
                      <span className="whitespace-nowrap">Differentiation</span>
                      <span className="font-bold whitespace-nowrap">(+{(diff.totalAdjustment * 100).toFixed(0)}%)</span>
                    </span>
                    <div role="tooltip" className="invisible group-hover:visible group-focus-within:visible absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-3 py-2 bg-navy-800 dark:bg-slate-700 text-white text-xs rounded-lg opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-all duration-200 pointer-events-none z-[100] shadow-xl min-w-[200px] max-w-[min(280px,calc(100vw-2rem))] text-left leading-relaxed whitespace-normal">
                      {diff.factorBreakdown.map((f: { label: string; effectiveAdjustment: number; phaseScaling: number }, i: number) => (
                        <div key={i} className="flex justify-between gap-2">
                          <span>{f.label}</span>
                          <span className="font-semibold text-teal-300">+{(f.effectiveAdjustment * 100).toFixed(1)}%{f.phaseScaling < 1 ? ` (${(f.phaseScaling * 100).toFixed(0)}%)` : ''}</span>
                        </div>
                      ))}
                      <div className="absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent border-t-navy-800 dark:border-t-slate-700" />
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>
        )}

        {/* Scenario Flip Buttons */}
        {fullInputs && (
          <div className="mt-4">
            <div className="flex flex-wrap gap-2">
              {fullInputs.phase === 'phase2' && (
                <button
                  onClick={() => {
                    const flipped = calculateDealTerms({ ...fullInputs, phase: 'phase3' });
                    setScenarioFlip({ label: 'Phase 3', field: 'phase', newValue: 'phase3', result: flipped });
                  }}
                  className="px-3 py-1.5 text-xs font-medium border border-slate-600 text-slate-300 hover:border-teal-500 hover:text-teal-300 rounded-full transition-all"
                >
                  What if Phase 3?
                </button>
              )}
              {fullInputs.dealType === 'licensing' && (
                <button
                  onClick={() => {
                    const flipped = calculateDealTerms({ ...fullInputs, dealType: 'acquisition' });
                    setScenarioFlip({ label: 'Acquisition', field: 'dealType', newValue: 'acquisition', result: flipped });
                  }}
                  className="px-3 py-1.5 text-xs font-medium border border-slate-600 text-slate-300 hover:border-teal-500 hover:text-teal-300 rounded-full transition-all"
                >
                  What if Acquisition?
                </button>
              )}
              {fullInputs.territory === 'global' && (
                <button
                  onClick={() => {
                    const flipped = calculateDealTerms({ ...fullInputs, territory: 'us_only' });
                    setScenarioFlip({ label: 'US-only', field: 'territory', newValue: 'us_only', result: flipped });
                  }}
                  className="px-3 py-1.5 text-xs font-medium border border-slate-600 text-slate-300 hover:border-teal-500 hover:text-teal-300 rounded-full transition-all"
                >
                  What if US-only territory?
                </button>
              )}
            </div>
            {scenarioFlip && (
              <div className="mt-3 p-3 rounded-lg border border-teal-500/30 bg-teal-500/10">
                <div className="flex items-center justify-between gap-3">
                  <div className="text-sm text-slate-300">
                    <span className="font-medium text-white">{scenarioFlip.label}:</span>{' '}
                    {formatCurrency(terms.upfront.median)} upfront{' '}
                    <span className="text-slate-500">-&gt;</span>{' '}
                    <span className="font-bold text-teal-300">{formatCurrency(scenarioFlip.result.terms.upfront.median)}</span>
                    {' '}
                    <span className={`text-xs font-semibold ${
                      scenarioFlip.result.terms.upfront.median > terms.upfront.median ? 'text-emerald-400' : 'text-amber-400'
                    }`}>
                      ({scenarioFlip.result.terms.upfront.median > terms.upfront.median ? '+' : ''}
                      {Math.round(((scenarioFlip.result.terms.upfront.median - terms.upfront.median) / Math.max(terms.upfront.median, 1)) * 100)}%)
                    </span>
                  </div>
                  <button onClick={() => setScenarioFlip(null)} className="text-slate-500 hover:text-slate-300 p-1" aria-label="Dismiss scenario">
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Pro feature preview for free users */}
        {!hasFullAccess && (
          <div className="mt-6 sm:mt-8 rounded-xl border border-teal-500/20 bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 dark:from-slate-800 dark:via-slate-800/80 dark:to-slate-900 p-5 sm:p-6 lg:p-8 relative overflow-hidden">
            <div className="absolute top-0 right-0 w-48 h-48 bg-teal-500/5 rounded-full blur-3xl" />
            <div className="relative">
              <div className="flex items-center gap-2 mb-4">
                <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-teal-500 to-cyan-500 flex items-center justify-center">
                  <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                  </svg>
                </div>
                <h3 className="text-base sm:text-lg font-bold text-white">Pro users also get for this calculation</h3>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4 mt-4">
                {[
                  { label: 'Partner Matching', desc: '700+ companies scored for fit', icon: '🎯' },
                  { label: 'Scenario Comparison', desc: 'Bull / base / bear with your inputs', icon: '📊' },
                  { label: 'Deal Waterfall', desc: 'Visual value breakdown by component', icon: '💧' },
                  { label: 'rNPV & Monte Carlo', desc: 'Risk-adjusted valuation model', icon: '🧮' },
                ].map((feature) => (
                  <div key={feature.label} className="rounded-lg border border-slate-600/50 bg-slate-800/50 p-3 sm:p-4 hover:border-teal-500/30 transition-colors">
                    <div className="text-xl mb-2">{feature.icon}</div>
                    <p className="text-sm font-semibold text-white mb-1">{feature.label}</p>
                    <p className="text-xs text-slate-400 leading-relaxed">{feature.desc}</p>
                  </div>
                ))}
              </div>

              <div className="mt-5 sm:mt-6 flex flex-col sm:flex-row items-center gap-3">
                <button
                  onClick={onUpgrade}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-3 bg-gradient-to-r from-teal-500 to-cyan-500 text-white text-sm font-semibold rounded-xl shadow-lg shadow-teal-500/25 hover:shadow-teal-500/40 transition-all duration-200 hover:-translate-y-0.5"
                >
                  Unlock Full Analysis
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
                  </svg>
                </button>
                <span className="text-xs text-slate-500">7-day free trial · No credit card required</span>
              </div>
            </div>
          </div>
        )}

        </>
        )}

        {/* ═══ TAB 2: ANALYSIS ═══ */}
        {activeTab === 'analysis' && (
        <>
        {/* Interactive Charts Section */}
        <div id={TOUR_STEP_IDS.WATERFALL}>
        <ChartSection
          terms={terms}
          tieredRoyalties={tieredRoyalties}
          modifiers={modifiers}
          isPro={hasFullAccess}
          onUpgrade={onUpgrade}
          dealTypeLabels={dealTypeLabels}
        />
        </div>

        {/* Market Urgency - Patent Cliff Signal */}
        {partnerMatches.length > 0 && (
          <MarketUrgency
            partnerMatches={partnerMatches}
            therapeuticArea={fullInputs?.therapeuticArea}
            isPro={hasFullAccess}
            onUpgrade={onUpgrade}
            onBuyReport={onBuyReport}
          />
        )}

        {/* Therapeutic Area Milestone Explanation */}
        {result.milestoneExplanation && (
          <div className="mt-6 p-4 sm:p-5 bg-gradient-to-r from-purple-50 to-indigo-50 dark:from-purple-900/20 dark:to-indigo-900/20 border border-purple-200 dark:border-purple-800/50 rounded-xl">
            <h4 className="text-sm font-bold text-purple-900 dark:text-purple-200 mb-2 flex items-center gap-2">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              {fullInputs?.therapeuticArea === 'immunology' ? 'Why Immunology Deal Structures Differ'
                : fullInputs?.therapeuticArea === 'metabolic' ? 'Why Metabolic/Obesity Deal Structures Differ'
                : fullInputs?.therapeuticArea === 'oncology' ? 'Why Oncology Deal Structures Differ'
                : fullInputs?.therapeuticArea === 'cardiovascular' ? 'Why Cardiovascular Deal Structures Differ'
                : fullInputs?.therapeuticArea === 'infectiousDisease' ? 'Why Infectious Disease Deal Structures Differ'
                : fullInputs?.therapeuticArea === 'ophthalmology' ? 'Why Ophthalmology Deal Structures Differ'
                : fullInputs?.therapeuticArea === 'womensHealth' ? "Why Women's Health Deal Structures Differ"
                : 'Why Neurology Deal Structures Differ'}
            </h4>
            <p className="text-sm text-purple-800 dark:text-purple-300 leading-relaxed">
              {result.milestoneExplanation}
            </p>
          </div>
        )}

        {/* Sensitivity Analysis */}
        {fullInputs && onApplyNewInputs && (
          <div id={TOUR_STEP_IDS.SENSITIVITY}>
          <FinancialErrorBoundary fallbackTitle="Sensitivity Analysis unavailable">
            <SensitivityAnalysis
              currentInputs={fullInputs}
              currentResult={result}
              onApplyChanges={onApplyNewInputs}
              tier={tier}
              onUpgrade={onUpgrade}
              onBuyReport={onBuyReport}
            />
          </FinancialErrorBoundary>
          </div>
        )}

        {/* Tornado Sensitivity Chart (dollar-impact) */}
        {hasFullAccess && financialModel && (
          tornadoSensitivities && tornadoSensitivities.length > 0 ? (
            <FinancialErrorBoundary fallbackTitle="Tornado Chart unavailable">
              <TornadoChart
                baseValue={financialModel.rnpv.riskAdjustedNPV}
                sensitivities={tornadoSensitivities}
              />
            </FinancialErrorBoundary>
          ) : financialModel.rnpv.riskAdjustedNPV <= 0 ? (
            <div className="mt-6 sm:mt-8 border border-neutral-200 dark:border-slate-600 rounded-xl overflow-hidden bg-white dark:bg-slate-800 shadow-sm">
              <div className="px-4 py-3 bg-neutral-50 dark:bg-slate-700/50 border-b border-neutral-200 dark:border-slate-600">
                <h3 className="text-sm font-semibold text-neutral-800 dark:text-slate-200">Sensitivity Impact (Tornado Chart)</h3>
              </div>
              <div className="p-4 text-center text-xs text-neutral-500 dark:text-slate-400">
                <p>Tornado sensitivity analysis is not available for this combination.</p>
                <p className="mt-1">The risk-adjusted NPV is negative (${financialModel.rnpv.riskAdjustedNPV.toFixed(0)}M), indicating development costs exceed probability-weighted revenue at this stage.</p>
              </div>
            </div>
          ) : null
        )}

        </>
        )}

        {/* ═══ TAB 3: COMPARABLES ═══ */}
        {activeTab === 'comparables' && (
        <>
        {/* Deal Transparency — raw data behind the estimate */}
        {fullInputs && (
          <FinancialErrorBoundary fallbackTitle="Deal data unavailable">
            <DealTransparency inputs={fullInputs} tier={tier} onUpgrade={onUpgrade} calculationMedian={terms.upfront.median} peerBenchmark={peerBenchmark} />
          </FinancialErrorBoundary>
        )}

        {/* Comparable Deals — AI-narrated analysis */}
        <div id="section-comparable-deals">
        {fullInputs && (
          <FinancialErrorBoundary fallbackTitle="Comparable Deals unavailable">
            <ComparableDeals
              inputs={fullInputs}
              tier={tier}
              onBuyReport={onBuyReport}
              onSelectionChange={handleComparableSelection}
              initialSelectedIds={comparablesOverride?.ids ?? null}
            />
          </FinancialErrorBoundary>
        )}
        </div>

        {/* Pipeline Intelligence — Clinical Trials */}
        {fullInputs && (
          <FinancialErrorBoundary fallbackTitle="Pipeline Intelligence unavailable">
            <PipelineIntelligence
              therapeuticArea={fullInputs.therapeuticArea}
              modality={fullInputs.modality}
              tier={tier}
              onUpgrade={onUpgrade}
              onBuyReport={onBuyReport}
            />
          </FinancialErrorBoundary>
        )}

        </>
        )}

        {/* ═══ TAB 2 CONTINUED: ANALYSIS (Financial Modeling) ═══ */}
        {activeTab === 'analysis' && (
        <>
        {/* Financial Modeling — World-Class Tier */}
        {financialModel && (
          <>
            {financialModel.ensemble?.comparablesSource === 'custom' && (
              <div className="mb-3 flex items-center gap-2 px-3 py-2 rounded-lg text-xs bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/30 text-amber-700 dark:text-amber-300">
                <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                <span>
                  Ensemble uses your custom comp set (n={financialModel.ensemble.customCompCount ?? comparablesOverride?.n ?? 0}).
                  The comparable-transactions method is weighted from the deals you selected in the Comparables tab.
                </span>
              </div>
            )}
            <div id={TOUR_STEP_IDS.RNPV}>
            <PeerBenchmarkContext.Provider value={peerBenchmark}>
            <FinancialErrorBoundary fallbackTitle="rNPV Analysis unavailable">
              <RnpvAnalysis
                rnpvResult={financialModel.rnpv}
                benchmarkMedian={result.terms.totalDealValue.median}
                tier={tier || 'free'}
                onUpgrade={onUpgrade}
                onBuyReport={onBuyReport}
                dealWaterfall={financialModel.dealWaterfall}
                scenarioComparison={financialModel.scenarioComparison}
                lifecycleExtensions={financialModel.lifecycleExtensions}
                competitiveDynamics={financialModel.competitiveDynamics}
                realOptions={financialModel.realOptions}
                monteCarloResult={financialModel.monteCarlo}
                therapeuticArea={fullInputs?.therapeuticArea}
                phase={fullInputs?.phase}
                modality={fullInputs?.modality}
                dealType={fullInputs?.dealType}
                territory={fullInputs?.territory}
              />
            </FinancialErrorBoundary>
            </PeerBenchmarkContext.Provider>
            </div>
            {/* Buyer-Specific Valuation */}
            {financialModel.dealWaterfall && (
              <div id={TOUR_STEP_IDS.BUYER_SPECIFIC}>
                {partnerMatches.length > 0 ? (
                  <BuyerSpecificPanel
                    partnerMatches={partnerMatches as any}
                    dealWaterfall={financialModel.dealWaterfall}
                    rnpvResult={financialModel.rnpv}
                    tier={tier || 'free'}
                    onUpgrade={onUpgrade}
                    onBuyReport={onBuyReport}
                    onValuationComputed={setBuyerSpecificValuations}
                  />
                ) : (
                  <div className="mt-6 p-4 bg-slate-800/30 border border-slate-700/50 rounded-xl">
                    <div className="flex items-center gap-2 text-sm text-slate-400">
                      <svg className="w-4 h-4 animate-spin text-teal-500" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                      </svg>
                      Buyer-Specific Valuation — waiting for partner matches...
                    </div>
                  </div>
                )}
              </div>
            )}
            {/* Deal Structure Toggle — right after deal waterfall for natural flow */}
            {hasFullAccess && fullInputs && financialModel.rnpv && (
              <div id={TOUR_STEP_IDS.DEAL_STRUCTURE}>
              <FinancialErrorBoundary fallbackTitle="Deal Structure Toggle unavailable">
                <DealStructureToggle
                  baseRNPV={financialModel.rnpv.riskAdjustedNPV}
                  phase={fullInputs.phase}
                  dealType={fullInputs.dealType || 'licensing'}
                  tier={tier || 'free'}
                  onUpgrade={onUpgrade}
                  onBuyReport={onBuyReport}
                />
              </FinancialErrorBoundary>
              </div>
            )}

            {/* Deal Structure Comparison — same asset across 5 deal types */}
            {fullInputs && (
              <FinancialErrorBoundary fallbackTitle="Deal Structure Comparison unavailable">
                <DealStructureComparison
                  inputs={fullInputs}
                  currentResult={result}
                  tier={tier || 'free'}
                  onBuyReport={onBuyReport}
                />
              </FinancialErrorBoundary>
            )}

            {hasFullAccess && financialModel.monteCarlo?.percentiles && (
              <ConfidenceBandEnhanced
                percentiles={{
                  p5: financialModel.monteCarlo.percentiles.p5 || 0,
                  p25: financialModel.monteCarlo.percentiles.p25 || 0,
                  p50: financialModel.monteCarlo.percentiles.p50 || 0,
                  p75: financialModel.monteCarlo.percentiles.p75 || 0,
                  p95: financialModel.monteCarlo.percentiles.p95 || 0,
                }}
                userValue={terms.upfront.median}
                label="Upfront Payment Distribution"
                sampleSize={financialModel.monteCarlo.iterations}
              />
            )}

            <div id={TOUR_STEP_IDS.MONTE_CARLO}>
            <FinancialErrorBoundary fallbackTitle="Monte Carlo Analysis unavailable">
              <MonteCarloResults
                monteCarloResult={financialModel.monteCarlo}
                tier={tier || 'free'}
                onUpgrade={onUpgrade}
                onBuyReport={onBuyReport}
              />
            </FinancialErrorBoundary>
            </div>
            {hasFullAccess && fullInputs && financialModel.rnpv && (
              <div id={TOUR_STEP_IDS.INDEX_DRUGS}>
              <FinancialErrorBoundary fallbackTitle="Index Drug Comparison unavailable">
                <IndexDrugComparison
                  modelPeakSalesM={financialModel.rnpv.cashFlows?.length > 0
                    ? Math.max(...financialModel.rnpv.cashFlows.filter(cf => cf.revenue > 0).map(cf => cf.revenue), 0)
                    : 0}
                  therapeuticArea={fullInputs.therapeuticArea}
                  indication={fullInputs.indication}
                  modality={fullInputs.modality}
                  phase={fullInputs.phase}
                  tier={tier || 'free'}
                  onUpgrade={onUpgrade}
                  onBuyReport={onBuyReport}
                />
              </FinancialErrorBoundary>
              </div>
            )}
            <div id={TOUR_STEP_IDS.MARKET_SIZE}>
            <FinancialErrorBoundary fallbackTitle="Market Size Analysis unavailable">
              <MarketSizePanel
                marketSize={financialModel.marketSize ?? undefined}
                tier={tier || 'free'}
                onUpgrade={onUpgrade}
                onBuyReport={onBuyReport}
              />
            </FinancialErrorBoundary>
            </div>
            <div id={TOUR_STEP_IDS.SCENARIO_PLANNER}>
            <FinancialErrorBoundary fallbackTitle="Scenario Analysis unavailable">
              <ScenarioPlanner
                scenarios={financialModel.scenarios}
                defensiveAnalysis={financialModel.defensiveAnalysis}
                tier={tier || 'free'}
                onUpgrade={onUpgrade}
                onBuyReport={onBuyReport}
              />
            </FinancialErrorBoundary>
            </div>
            <div id={TOUR_STEP_IDS.COMPETITIVE}>
            <FinancialErrorBoundary fallbackTitle="Competitive Landscape unavailable">
              <CompetitiveLandscapePanel
                landscape={serverData.competitiveLandscape}
                tier={tier || 'free'}
                onUpgrade={onUpgrade}
                onBuyReport={onBuyReport}
              />
            </FinancialErrorBoundary>
            </div>
            <FinancialErrorBoundary fallbackTitle="Deal Flow Forecast unavailable">
              <DealFlowForecastPanel
                forecast={serverData.dealFlowForecast}
                tier={tier || 'free'}
                onUpgrade={onUpgrade}
                onBuyReport={onBuyReport}
              />
            </FinancialErrorBoundary>
            <FinancialErrorBoundary fallbackTitle="Institutional Analytics unavailable">
              <InstitutionalAnalyticsPanel
                financialModel={financialModel}
                tier={tier || 'free'}
                onBuyReport={onBuyReport}
              />
            </FinancialErrorBoundary>
          </>
        )}

        </>
        )}

        {/* ═══ TAB 4: PLAYBOOK ═══ */}
        {activeTab === 'playbook' && (
        <>
        {/* AI Deal Memo */}
        <div id={TOUR_STEP_IDS.AI_TOOLS}>
        <FinancialErrorBoundary fallbackTitle="Deal Memo unavailable">
          <DealMemoSection
            hasFullAccess={hasFullAccess}
            dealMemo={dealMemo}
            memoLoading={memoLoading}
            memoError={memoError}
            onGenerateMemo={handleGenerateMemo}
            onBuyReport={onBuyReport}
          />
        </FinancialErrorBoundary>
        </div>

        {/* Partner Matches */}
        {inputs && (
          <div id={TOUR_STEP_IDS.PARTNER_MATCHES} className="mb-4 sm:mb-6">
            <FinancialErrorBoundary fallbackTitle="Partner Matches unavailable">
              <PartnerMatchesContainer
                modality={inputs.modality}
                phase={inputs.phase}
                indicationCategory={getIndicationCategory(inputs.indication)}
                indicationSpecific={inputs.indication}
                territory={inputs.territory}
                therapeuticArea={fullInputs?.therapeuticArea}
                regulatoryDesignations={fullInputs?.regulatoryDesignations}
                tier={tier}
                onUpgrade={onUpgrade || (() => {})}
                onMatchesLoaded={handlePartnerMatchesLoaded}
              />
            </FinancialErrorBoundary>
          </div>
        )}

        {/* Asset Readiness Score (all tiers — blurred for free) */}
        {fullInputs && (
          <div id={TOUR_STEP_IDS.ASSET_READINESS} className="relative">
            {!hasFullAccess && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center rounded-xl bg-slate-900/60 backdrop-blur-sm">
                <div className="text-center px-6">
                  <div className="inline-flex items-center gap-2 px-3 py-1 bg-teal-500/10 border border-teal-500/20 rounded-full text-teal-400 text-xs font-semibold mb-3">
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                    </svg>
                    PRO
                  </div>
                  <p className="text-sm font-semibold text-white mb-1">Asset Readiness Score</p>
                  <p className="text-xs text-slate-400 mb-4 max-w-xs">See how your asset scores across data quality, competitive position, biomarker status, and regulatory designations.</p>
                  <button
                    onClick={onUpgrade}
                    className="px-5 py-2 bg-gradient-to-r from-teal-500 to-cyan-500 text-white text-sm font-semibold rounded-lg hover:from-teal-400 hover:to-cyan-400 transition-all shadow-lg shadow-teal-500/20"
                  >
                    Unlock Full Analysis
                  </button>
                </div>
              </div>
            )}
            <div className={!hasFullAccess ? 'pointer-events-none select-none' : ''}>
              <FinancialErrorBoundary fallbackTitle="Asset Readiness Score unavailable">
                <AssetReadinessScore
                  dataQuality={fullInputs.dataQuality}
                  competitivePosition={fullInputs.competitivePosition}
                  biomarkerStatus={fullInputs.biomarker}
                  phase={fullInputs.phase}
                  regulatoryDesignations={fullInputs.regulatoryDesignations}
                  tier={tier || 'free'}
                  dealType={fullInputs.dealType}
                  modality={fullInputs.modality}
                  onUpgrade={onUpgrade}
                  onBuyReport={onBuyReport}
                />
              </FinancialErrorBoundary>
            </div>
          </div>
        )}

        {/* Negotiation Insight - Pro Feature */}
        <div className="relative mb-4 sm:mb-6">
          <div className={`p-3 sm:p-4 lg:p-5 xl:p-6 bg-gradient-to-r from-amber-50 to-yellow-50 rounded-xl border border-amber-200 ${!hasFullAccess ? 'blur-sm' : ''}`}>
            <div className="flex items-start gap-2 sm:gap-3">
              <div className="w-8 h-8 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-amber-500 to-yellow-500 flex items-center justify-center shadow-soft flex-shrink-0">
                <svg className="w-4 h-4 sm:w-5 sm:h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z" />
                </svg>
              </div>
              <div className="min-w-0 flex-1">
                <h4 className="font-bold text-amber-800 mb-1 text-sm sm:text-base">Negotiation Insight</h4>
                <p className="text-xs sm:text-sm text-amber-900">{negotiationInsight}</p>
              </div>
            </div>
          </div>
          {!hasFullAccess && (
            <div className="absolute inset-0 flex items-center justify-center bg-white/60 dark:bg-slate-900/60 rounded-xl">
              <button
                onClick={() => onBuyReport ? onBuyReport() : handleProFeatureClick('comparable_deals')}
                className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-amber-500 to-yellow-500 text-white font-semibold rounded-lg shadow-soft hover:shadow-glow transition-all"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                </svg>
                Unlock Full Analysis
              </button>
            </div>
          )}
        </div>

        {/* Negotiation Playbook CTA */}
        <div id="section-playbook" className="relative mt-6 sm:mt-8">
          <div className={`p-4 sm:p-6 bg-gradient-to-r from-navy-800 to-navy-900 rounded-xl ${!hasFullAccess ? 'blur-sm pointer-events-none' : ''}`}>
            <div className="flex flex-col sm:flex-row items-center gap-4">
              <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-teal-500 to-cyan-500 flex items-center justify-center shadow-glow flex-shrink-0">
                <svg className="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
              </div>
              <div className="flex-1 text-center sm:text-left">
                <h4 className="text-lg font-bold text-white mb-1">Negotiation Playbook</h4>
                <p className="text-neutral-300 text-sm">
                  Get strategic talking points tailored to your asset profile and market position
                </p>
              </div>
              <button
                onClick={() => setShowPlaybookModal(true)}
                className="px-6 py-3 bg-gradient-to-r from-teal-500 to-cyan-500 text-white font-semibold rounded-xl hover:from-teal-600 hover:to-cyan-600 transition-all shadow-glow whitespace-nowrap"
              >
                Generate Playbook
              </button>
            </div>
          </div>
          {!hasFullAccess && (
            <div className="absolute inset-0 flex items-center justify-center bg-white/60 dark:bg-slate-900/60 rounded-xl">
              <button
                onClick={() => onBuyReport ? onBuyReport() : handleProFeatureClick('negotiation_playbook')}
                className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-teal-500 to-cyan-500 text-white font-semibold rounded-lg shadow-soft hover:shadow-glow transition-all"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                </svg>
                Unlock Full Analysis
              </button>
            </div>
          )}
        </div>

        {/* Scenario Comparison (Pro/Report) */}
        {hasFullAccess && (
          <ScenarioComparison
            currentResult={result}
            currentInputs={inputs}
            currentLabels={labels}
          />
        )}

        {/* Deal Structure Toggle moved up — now after deal waterfall/buyer-specific */}

        {/* Compare with Previous - History-based comparison */}
        <div ref={comparisonRef}>
          {compareItem && (
            <ScenarioComparisonPanel
              currentResult={result}
              compareItem={compareItem}
              compareLabel={compareLabel}
              onClose={() => setCompareItem(null)}
            />
          )}
        </div>
        </>
        )}

        {/* Modals, toast and the sticky drawer belong to every tab. They sat inside the
           playbook tab's fragment, so on Summary/Analysis/Comparables the Download
           Report, Share and Playbook buttons changed state but nothing mounted. */}

        {/* History Picker Modal */}
        {showHistoryPicker && (
          <HistoryPicker
            onSelect={(item) => {
              setCompareItem(item);
              setShowHistoryPicker(false);
            }}
            onClose={() => setShowHistoryPicker(false)}
          />
        )}

        {/* Share Modal */}
        {inputs && (
          <ShareModal
            isOpen={showShareModal}
            onClose={() => setShowShareModal(false)}
            inputs={inputs}
            results={result}
            labels={labels}
            financialModel={financialModel ?? undefined}
          />
        )}

        {/* Negotiation Playbook Modal */}
        {inputs && (
          <NegotiationPlaybookModal
            isOpen={showPlaybookModal}
            onClose={() => setShowPlaybookModal(false)}
            inputs={{ ...inputs, therapeuticArea: fullInputs?.therapeuticArea }}
            results={result}
            labels={labels}
            userId={userId}
            userEmail={userEmail}
            reportId={reportId}
            cachedPlaybook={cachedPlaybook}
          />
        )}

        {/* Report Generation Modal */}
        {fullInputs && (
          <ReportGenerationModal
            isOpen={showReportModal}
            onClose={() => setShowReportModal(false)}
            result={result}
            fullInputs={fullInputs}
            partnerMatches={partnerMatches}
            existingMemo={dealMemo}
            existingPlaybook={cachedPlaybook}
            reportId={reportId}
            userId={userId}
            userEmail={userEmail}
            labels={labels}
            onMemoGenerated={(memo) => setDealMemo(memo)}
            onDownloadComplete={() => setToast({ message: 'Report downloaded successfully', type: 'success' })}
            format={reportFormat}
            buyerSpecificValuation={buyerSpecificValuations?.[0] ?? null}
            buyerSpecificValuations={buyerSpecificValuations}
          />
        )}

        {/* Smart Trial Prompt — contextual conversion for free users */}
        {!hasFullAccess && (
          <SmartTrialPrompt
            result={result}
            tier={tier || 'free'}
            onUpgrade={onUpgrade}
            onBuyReport={onBuyReport}
            therapeuticArea={fullInputs?.therapeuticArea}
            phase={fullInputs?.phase}
            modality={fullInputs?.modality}
            financialModel={financialModel}
          />
        )}

        {/* Success Toast */}
        {toast && (
          <div
            className={`fixed bottom-4 right-4 sm:bottom-6 sm:right-6 left-4 sm:left-auto z-50 flex items-center gap-3 px-4 sm:px-5 py-3 sm:py-3.5 bg-white dark:bg-slate-800 border border-neutral-200 dark:border-slate-700 rounded-xl shadow-2xl max-w-sm ${toast ? 'animate-toast-in' : 'animate-toast-out'}`}
            role="status"
            onAnimationEnd={() => {
              setTimeout(() => setToast(null), 3000);
            }}
          >
            <div className="w-6 h-6 rounded-full bg-teal-500 flex items-center justify-center flex-shrink-0">
              <svg className="w-3.5 h-3.5 text-white" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 8.5L6.5 12L13 4" />
              </svg>
            </div>
            <span className="text-sm font-medium text-neutral-800 dark:text-white">{toast.message}</span>
            <button onClick={() => setToast(null)} className="ml-2 text-neutral-400 hover:text-neutral-600 dark:hover:text-slate-300">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}

        {/* Sticky Next Steps Drawer */}
        <NextStepsDrawer
          onShare={() => setShowShareModal(true)}
          onPlaybook={() => {
            const el = document.getElementById('section-playbook');
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            else setShowPlaybookModal(true);
          }}
          onCompareDeals={() => {
            const el = document.getElementById('section-comparable-deals');
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
          onDownloadReport={() => {
            if (hasFullAccess || isPro || isReport) {
              setReportFormat('pdf');
              setShowReportModal(true);
            } else {
              onBuyReport?.();
            }
          }}
        />


        {/* Upgrade CTA for Free Users */}
        {!hasFullAccess && (
          <div className="mt-6 sm:mt-8 p-4 sm:p-6 bg-gradient-to-r from-navy-800 to-navy-900 rounded-xl text-center">
            <h4 className="text-base sm:text-lg font-bold text-white mb-2">Unlock Full Analysis</h4>
            <p className="text-neutral-300 text-xs sm:text-sm mb-4 sm:mb-5 max-w-md mx-auto">
              AI deal memo, full comparable deals, sensitivity analysis, negotiation playbook, and board-ready PDF
            </p>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
              <a
                href="/brief"
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 sm:py-3 bg-white text-navy-900 text-sm font-semibold rounded-xl hover:bg-neutral-100 transition-all shadow-soft w-full sm:w-auto"
              >
                <span>Get Deal Intelligence Brief — $2,500</span>
              </a>
              <span className="text-neutral-500 text-xs">or</span>
              <button
                onClick={handleUpgradeClick}
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 sm:py-3 bg-gradient-to-r from-teal-500 to-cyan-500 text-white text-sm font-semibold rounded-xl hover:from-teal-600 hover:to-cyan-600 transition-all shadow-glow w-full sm:w-auto"
              >
                <span>Go Pro — {PRICING.PRO_MONTHLY}</span>
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
                </svg>
              </button>
            </div>
          </div>
        )}

        {/* Methodology Section — consolidated into ResultsDisclaimer component */}

        {/* Data Freshness Indicator */}
        <div className="mt-6 text-center">
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Benchmarks last updated{' '}
            {(() => {
              const [y, m] = (benchmarks.metadata.lastUpdated as string).split('-');
              const monthNames = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
              return `${monthNames[parseInt(m, 10) - 1]} ${y}`;
            })()}
            {' '}&middot;{' '}{DEAL_STATS.TOTAL_DEALS} curated deals across 12 therapeutic areas{' '}&middot;{' '}Refreshed daily via SEC EDGAR
          </p>
        </div>

        {/* Intelligence Brief Upsell (Pro/Report users only) */}
        <BriefUpsellCTA therapeuticArea={fullInputs?.therapeuticArea} indication={fullInputs?.indication} userTier={tier} />

        {/* Advisory: signed-in users get the sample-view handoff; anonymous visitors keep the email CTA */}
        {isAuthenticated ? (
          <AdvisoryHandoff placement="calculator_results" className="mt-6" />
        ) : (
          <AdvisoryCTA therapeuticArea={fullInputs?.therapeuticArea} indication={fullInputs?.indication} />
        )}

        {/* World-Class Disclaimer */}
        <ResultsDisclaimer />

        {/* Spacer for sticky NextStepsDrawer */}
        <div className="h-16 lg:h-14" />
      </div>

      {/* Results Tour — guided walkthrough for Pro/Report users */}
      <ResultsTour
        isOpen={showTour}
        onClose={() => setShowTour(false)}
        onComplete={() => setShowTour(false)}
      />
    </div>
  );
}
