/**
 * One WHO ICTRP export row → RegistryRecord for the shared registry mapper
 * (lib/ingestion/registries/index.ts → registry_trials, company_trials,
 * trial_interventions → asset-universe → radar_refresh_programs).
 *
 * Skip rules, in order (first match wins, reported per registry by the importer):
 *   no_trial_id         TrialID empty
 *   ctgov               NCT… — our CT.gov sweep owns these
 *   euctr               EUCTR… / EudraCT numbers — our euctr adapter owns these
 *   ctis                CTIS / EU CT numbers — our ctis adapter owns these
 *   unknown_registry    a TrialID prefix we cannot key the way an adapter would
 *   registry_filter     excluded by --registry
 *   non_interventional  observational, diagnostic, epidemiological, … study types
 *   no_drug_intervention no non-placebo drug/biological intervention
 * The shared mapper then applies the same rules it applies to every adapter:
 * NCT bridge, no sponsor, CRO sponsor, company resolution (academic and
 * government sponsors become owner_type academic/government companies, exactly
 * as for direct registry fetches).
 */

import type { RecordProvenance, RegistryRecord } from '@/lib/ingestion/registries/types';
import {
  classifySponsorClass,
  compact,
  extractSecondaryIds,
  mapRegistryStatus,
  normalizeRegistryDate,
  toIso2List,
  truncate,
  uniq,
} from '@/lib/ingestion/registries/shared';
import type { IctrpRow } from './fields';
import { REGISTRY_HOME_COUNTRY, fallbackTrialUrl, routeTrialId, type IdSkipReason } from './ids';
import { hasDrugIntervention, parseIctrpInterventions } from './interventions';
import { normalizeIctrpPhase } from './phase';

export type IctrpSkipReason = IdSkipReason | 'registry_filter' | 'non_interventional' | 'no_drug_intervention';

export interface IctrpMapContext {
  /** ictrp_import_batches.id, when recorded. */
  batchId?: string | null;
  /** Fallback processed date (YYYY-MM-DD) when a row has neither Last_Refreshed_on nor Export_date. */
  processedDate?: string | null;
  /** Only keep these registries (RegistryId values). */
  registries?: Set<string> | null;
}

export type IctrpMapResult =
  | { ok: true; registry: string; record: RegistryRecord }
  | { ok: false; registry: string; reason: IctrpSkipReason; record?: RegistryRecord };

/** ICTRP dates: dd/mm/yyyy, yyyymmdd (Date_registration3), "29 May 2023", ISO, "June 2023". */
export function normalizeIctrpDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  let m: RegExpExecArray | null;
  if ((m = /^(\d{4})(\d{2})(\d{2})$/.exec(s))) return normalizeRegistryDate(`${m[1]}-${m[2]}-${m[3]}`);
  if ((m = /^([A-Za-z]+)\.?\s+(\d{4})$/.exec(s))) return normalizeRegistryDate(`1 ${m[1]} ${m[2]}`);
  return normalizeRegistryDate(s);
}

/** interventional | observational | expanded_access | null (unknown). */
export function normalizeIctrpStudyType(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.toLowerCase();
  if (/expanded access|compassionate/.test(s)) return 'expanded_access';
  if (/non-?interventional|observ|epidemi|cohort|case[- ]control|cross[- ]sectional|registry|diagnostic|basic science|health services|cause|relative factors|prognosis|screening|natural history|survey/.test(s)) return 'observational';
  if (/interven|treatment|prevention|therapeutic|supportive care|ba\/be|bioequivalence|pms|clinical trial/.test(s)) return 'interventional';
  if (/^other/.test(s)) return 'other';
  return s.slice(0, 40);
}

/** ICTRP "Not recruiting" means recruitment ended (completed when a completion date is given). */
export function normalizeIctrpStatus(raw: string | null | undefined, completedDate: string | null): RegistryRecord['status'] {
  if (!raw) return 'unknown';
  const s = raw.toLowerCase().replace(/\s+/g, ' ').trim();
  if (/^not recruiting$|^no longer recruiting$/.test(s)) return completedDate ? 'completed' : 'active_not_recruiting';
  return mapRegistryStatus(s);
}

function splitField(s: string | null | undefined): string[] {
  if (!s) return [];
  return compact(s.replace(/<br\s*\/?>/gi, '\n').split(/\s*(?:;|\n|；)\s*/));
}

/** Conditions: strip "Health Condition 1:" / "Disease:" labels and ICD codes kept separately. */
function parseConditions(s: string | null | undefined): string[] {
  return uniq(
    splitField(s)
      .map(c => c.replace(/^(health condition\s*\d*|condition\s*\d*|disease|target disease|ICD-?10|ICD-?11)\s*[:：]\s*/i, '').trim())
      .filter(c => c && !/^(nil|none|n\/?a|-)$/i.test(c)),
  ).slice(0, 20);
}

function processedDateOf(row: IctrpRow, ctx: IctrpMapContext): string | null {
  return normalizeIctrpDate(row.last_refreshed_on) ?? normalizeIctrpDate(row.export_date) ?? ctx.processedDate ?? null;
}

export function mapIctrpRow(row: IctrpRow, ctx: IctrpMapContext = {}): IctrpMapResult {
  const routed = routeTrialId(row.trial_id, row.source_register);
  if (routed.skip) return { ok: false, registry: routed.skip === 'no_trial_id' || routed.skip === 'unknown_registry' ? 'unknown' : routed.skip, reason: routed.skip };
  const registry = routed.registry;
  if (ctx.registries && ctx.registries.size > 0 && !ctx.registries.has(registry)) {
    return { ok: false, registry, reason: 'registry_filter' };
  }

  const registryId = routed.registryId;
  const sponsor = row.primary_sponsor ? row.primary_sponsor.replace(/\s+/g, ' ').trim() : null;
  const secondarySponsors = splitField(row.secondary_sponsor);
  const funders = splitField(row.source_support);
  let sponsorName = sponsor && !/^(nil|none|n\/?a|-)$/i.test(sponsor) ? sponsor.slice(0, 300) : null;
  let sponsorType = classifySponsorClass(sponsorName);
  const collaborators = compact([...secondarySponsors, ...funders]).filter(c => c !== sponsorName && !/^(nil|none|n\/?a|-)$/i.test(c));
  // CRiS: a pharmaceutical funder of an academic responsible organisation owns the asset
  // (same rule as lib/ingestion/registries/cris.ts).
  if (registry === 'cris' && sponsorType !== 'INDUSTRY') {
    const industryFunder = funders.find(f => classifySponsorClass(f) === 'INDUSTRY');
    if (industryFunder) {
      if (sponsorName) collaborators.unshift(sponsorName);
      sponsorName = industryFunder;
      sponsorType = 'INDUSTRY';
    }
  }

  const completedDate = normalizeIctrpDate(row.results_date_completed);
  const secondaryIds = uniq([
    ...splitField(row.secondary_ids).flatMap(s => s.split(/\s*,\s*/)),
    ...extractSecondaryIds([row.secondary_ids, row.other_records, row.bridged_type].filter(Boolean).join(' ')),
  ])
    .filter(s => s && s.length <= 80 && !/^(nil|none|n\/?a|-|no)$/i.test(s))
    .filter(s => s.toUpperCase() !== registryId.toUpperCase() && s.toUpperCase() !== (row.trial_id ?? '').toUpperCase());

  const interventions = parseIctrpInterventions(row.intervention);
  const countries = toIso2List(splitField(row.countries).flatMap(c => c.split(/\s*,\s*(?![^()]*\))/)).map(c => c.replace(/\s*\(.*\)\s*$/, '')));
  const home = REGISTRY_HOME_COUNTRY[registry];
  const webAddress = row.web_address && /^https?:\/\//i.test(row.web_address.trim()) ? row.web_address.trim() : null;
  const provenance: RecordProvenance = {
    source: 'ictrp',
    source_register: row.source_register ?? null,
    processed_date: processedDateOf(row, ctx),
    batch_id: ctx.batchId ?? null,
  };

  const record: RegistryRecord = {
    registry,
    registry_id: registryId,
    secondary_ids: secondaryIds,
    title: truncate(row.scientific_title ?? row.public_title ?? null, 1000),
    sponsor_name: sponsorName,
    sponsor_type: sponsorType,
    collaborators: collaborators.slice(0, 20),
    interventions,
    conditions: parseConditions(row.condition),
    phase_raw: truncate(row.phase ?? null, 300),
    phase: normalizeIctrpPhase(row.phase),
    status_raw: row.recruitment_status ?? null,
    status: normalizeIctrpStatus(row.recruitment_status, completedDate),
    study_type: normalizeIctrpStudyType(row.study_type),
    countries: countries.length > 0 ? countries : home ? [home] : [],
    start_date: normalizeIctrpDate(row.date_enrollment),
    primary_completion_date: completedDate,
    first_registered: normalizeIctrpDate(row.date_registration3) ?? normalizeIctrpDate(row.date_registration),
    last_updated: normalizeIctrpDate(row.last_refreshed_on),
    source_url: webAddress ?? fallbackTrialUrl(registry, registryId, row.trial_id ?? registryId),
    // Field-level only: no contacts, no eligibility text, no outcome text.
    raw: {
      format: 'ictrp_export',
      trial_id: row.trial_id ?? null,
      source_register: row.source_register ?? null,
      web_address: webAddress,
      last_refreshed_on: row.last_refreshed_on ?? null,
      export_date: row.export_date ?? null,
      study_type: row.study_type ?? null,
      phase: row.phase ?? null,
      intervention: truncate(row.intervention ?? null, 2000),
      target_size: row.target_size ?? null,
      retrospective_flag: row.retrospective_flag ?? null,
      bridging_flag: row.bridging_flag ?? null,
      bridged_type: row.bridged_type ?? null,
      results_url_link: row.results_url_link ?? null,
    },
    provenance,
  };

  if (record.study_type && record.study_type !== 'interventional') {
    return { ok: false, registry, reason: 'non_interventional', record };
  }
  if (!hasDrugIntervention(interventions)) {
    return { ok: false, registry, reason: 'no_drug_intervention', record };
  }
  return { ok: true, registry, record };
}
