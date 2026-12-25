/**
 * Shared Search & Evaluation row types. Mirrors the production `clinical_assets`
 * columns (migrations 090, 102, 103, 107, 109, 112, 125). Every Radar
 * component, API route, and cron imports from here instead of redeclaring
 * the shape.
 */

export type PartnershipStatus = 'unpartnered' | 'partially_partnered' | 'partnered';
export type DrugResolutionStatus = 'unresolved' | 'resolved' | 'ambiguous' | 'unresolvable';
export type ClassificationStatus = 'unclassified' | 'classified' | 'needs_review' | 'skipped';
export type OwnerType = 'industry' | 'academic' | 'government' | 'hospital' | 'network' | 'cro' | 'other' | 'unknown';

/** Migration 125. Does the owning company actually own the program? */
export type OwnershipStatus =
  | 'originator'
  | 'licensee'
  | 'co_developer'
  | 'comparator_or_background'
  | 'marketed_other'
  | 'unknown'
  /** Migration 181: another row of the same company and drug is the program's primary row. */
  | 'duplicate_program'
  /** Migration 183: website text a pipeline-page crawl stored as an asset. */
  | 'not_a_program';

/** Migration 125. The evidence class behind partnership_status. */
export type PartnershipBasis = 'deal_confirmed' | 'press' | 'trial_collaborator' | 'drug_owner' | 'filing' | 'no_evidence';

/** Migration 139. Where an asset row came from. */
export type AssetOrigin = 'registry' | 'filing' | 'pipeline_page' | 'press' | 'user';
export type StageDetail = 'discovery' | 'lead_optimization' | 'ind_enabling' | 'preclinical';

export interface PartnershipEvidence {
  type: 'deal' | 'trial_collaborator' | 'press_release' | 'drug_owner' | 'filing';
  id: string;
  url?: string;
  date?: string;
  note?: string;
}

/** What the partnership refresh searched for this asset, and how big the corpus was. */
export interface PartnershipSourcesChecked {
  deals?: number;
  trial_collaborators?: number;
  press?: number;
  drug_owners?: number;
  corpus?: { deals?: number; press?: number };
  checked_at?: string;
}

/** Why ownership_status is what it is (radar_apply_ownership / deriveOwnership). */
export interface OwnershipEvidence {
  rule?: string;
  drug_master_id?: string;
  originator_company_id?: string;
  originator_confidence?: number;
  max_phase?: string;
  owner_role?: string;
  arms?: { experimental?: number; comparator?: number; unknown?: number };
  matched_interventions?: number;
  /** Migration 143: the company's own code series decided ownership. */
  code_prefix?: string;
  code_prefix_originators?: number;
}

export interface ClinicalAssetRow {
  id: string;
  company_id: string | null;
  company_name: string;
  asset_name: string;
  asset_aliases: string[] | null;
  mechanism: string | null;
  target: string | null;
  modality: string | null;
  therapeutic_area: string | null;
  indication_category: string | null;
  indication_specific: string | null;
  indications_all: string[] | null;
  phase: string | null;
  phase_history: unknown[] | null;
  trial_status: string | null;
  lead_nct_id: string | null;
  nct_ids: string[] | null;
  trial_count: number | null;
  enrollment_total: number | null;
  first_posted_date: string | null;
  last_update_date: string | null;
  regulatory_designations: string[] | null;
  fda_approval_date: string | null;
  ema_approval_date: string | null;
  partnership_status: PartnershipStatus | null;
  partner_company_id: string | null;
  partner_company_name: string | null;
  deal_id: string | null;
  deal_ids: string[] | null;
  territory_rights_available: string[] | null;
  /** Honest availability atoms (migration 154): global | us | eu | japan | china | row | unconfirmed. */
  rights_available?: string[] | null;
  /** Migration 219 (rights by territory). NULL = no deal found for the program. */
  rights_open_territories?: string[] | null;
  rights_blocked_territories?: string[] | null;
  rights_confidence?: 'deal_evidence' | 'unknown_scope' | null;
  rights_as_of?: string | null;
  /** Migration 156: company x drug program this row belongs to, and counts across its rows. */
  program_key?: string | null;
  program_assets?: number | null;
  program_trials?: number | null;
  /** Migration 187: clean program label ("Ivonescimab (AK112)"); asset_name is the registry arm name. */
  program_name?: string | null;
  originator_country: string | null;
  originator_region: string | null;
  licensing_intent_score: number | null;
  competitive_heat: number | null;
  deal_readiness_score: number | null;
  /** Data completeness of the record (indexer). Not the score's confidence. */
  confidence_score: number | null;
  data_sources: string[] | null;
  last_enriched_at: string | null;
  enrichment_version: number | null;
  created_at: string | null;
  updated_at: string | null;
  last_scored_at: string | null;
  /** Share of scoring inputs with a dated source (evidence coverage). */
  score_confidence: number | null;
  partnership_evidence: PartnershipEvidence[];
  partnership_confidence: number;
  partnership_checked_at: string | null;
  drug_master_id: string | null;
  drug_resolution_status: DrugResolutionStatus;
  drug_resolution_confidence: number | null;
  drug_resolved_at: string | null;
  /** Added by migration 112 (classification pass). */
  classification_status?: ClassificationStatus;
  classified_at?: string | null;
  classification_confidence?: number | null;
  classification_model?: string | null;
  classification_evidence?: Record<string, unknown>;
  target_class?: string | null;
  moa_short?: string | null;
  /** Mirror of companies.owner_type (migration 125; trigger-maintained). */
  owner_type?: OwnerType | null;
  /** Added by migration 125 (ownership attribution). */
  ownership_status?: OwnershipStatus;
  ownership_evidence?: OwnershipEvidence;
  ownership_checked_at?: string | null;
  /** Added by migration 125 (partnership honesty). */
  partnership_basis?: PartnershipBasis | null;
  partnership_sources_checked?: PartnershipSourcesChecked;
  /** Added by migration 126 (score presentation). */
  score_probability?: number | null;
  /** Raw model logit; orders the feed (migration 186). */
  score_logit?: number | null;
  /** score_logit minus availability penalties; orders the default "Best fit" sort (migration 188). */
  score_rank?: number | null;
  /** Why the program is less available to license (migration 188); empty = no known obstacle. */
  availability_reasons?: string[] | null;
  score_pct_peer?: number | null;
  score_peer_n?: number | null;
  score_peer_key?: string | null;
  score_pct_universe?: number | null;
  score_base_rate?: number | null;
  score_interval?: ScoreInterval | null;
  score_top_drivers?: ScoreDriver[];
  score_low_power?: boolean;
  /** Added by migration 139 (company-disclosed programs). */
  asset_origin?: AssetOrigin;
  stage_detail?: StageDetail | null;
  disclosure_source_type?: string | null;
  disclosure_accession?: string | null;
  disclosure_url?: string | null;
  disclosure_date?: string | null;
  disclosure_excerpt?: string | null;
  disclosed_last_seen_at?: string | null;
}

/** One of the top contributions behind a score, with its evidence (migration 126). */
export interface ScoreDriver {
  factor: string;
  points: number;
  evidence: string | null;
  url: string | null;
  date: string | null;
}

/** 80% interval of the observed licensing rate in the asset's calibration bin. */
export interface ScoreInterval {
  lo: number;
  hi: number;
  n: number;
  bin: string;
}

/** The program's clean label when grouping produced one, else the registry arm name. */
export function programLabel(a: { program_name?: string | null; asset_name: string }): string {
  const name = a.program_name?.trim();
  return name ? name : a.asset_name;
}

/** Columns the feed/table needs; keep the select list in one place. */
export const ASSET_LIST_COLUMNS =
  'id, company_id, company_name, asset_name, modality, therapeutic_area, indication_category, indication_specific, target, mechanism, phase, trial_status, trial_count, enrollment_total, partnership_status, partner_company_name, territory_rights_available, program_key, program_name, program_assets, program_trials, rights_available, licensing_intent_score, score_confidence, competitive_heat, deal_readiness_score, confidence_score, originator_country, originator_region, first_posted_date, last_update_date, last_scored_at, nct_ids, drug_master_id, target_class, moa_short, classification_status, owner_type, ownership_status, partnership_basis, partnership_sources_checked, score_probability, score_logit, score_rank, availability_reasons, score_pct_peer, score_peer_n, score_peer_key, score_pct_universe, score_base_rate, score_top_drivers, score_low_power, asset_origin, stage_detail, disclosure_source_type, disclosure_url, disclosure_date, disclosed_last_seen_at';

export interface ScoreFactorContribution {
  factor: string;
  weight: number;
  score: number;
  /** weight × score, points toward the composite. */
  points: number;
  confidence: number;
  evidence_text: string | null;
  evidence_url: string | null;
  evidence_date: string | null;
  sources_checked: string[];
}

/** Shape written by the backtest harness (migration 115) and read by the methodology page. */
export interface ScoreBacktestSummary {
  id: string;
  model_version: string;
  run_at: string;
  train_window: { from: string; to: string };
  test_window: { from: string; to: string };
  n_train: number;
  n_test: number;
  positives_test: number;
  roc_auc: number;
  pr_auc: number;
  precision_at_50: number;
  precision_at_100: number;
  lift_top_decile: number;
  brier: number;
  calibration_bins: { bin: string; predicted: number; observed: number; n: number }[];
  factor_importance: { factor: string; importance: number }[];
  notes: string | null;
}
