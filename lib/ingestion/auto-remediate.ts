import { SupabaseClient } from '@supabase/supabase-js';
import { appendVerificationNote } from './deal-verifier';
import Anthropic from '@anthropic-ai/sdk';
import { withSpendGuard } from '@/lib/ai/spend-guard';
import { reclassifyOtherDeals } from '@/lib/cron-utils';
import { REMEDIATION_THRESHOLDS } from '@/lib/config/remediation-thresholds';

const VALID_TAS = [
  'oncology', 'cardiovascular', 'neurology', 'immunology', 'metabolic',
  'infectiousDisease', 'rareDisease', 'hematology', 'ophthalmology',
  'dermatology', 'gastroenterology', 'womensHealth',
] as const;

export interface RemediationResult {
  fixed: number;
  skipped: number;
  errors: string[];
  details: Array<{ dealId: string; issueType: string; oldValue: string; newValue: string }>;
}

function emptyResult(): RemediationResult {
  return { fixed: 0, skipped: 0, errors: [], details: [] };
}

export async function logRemediation(
  supabase: SupabaseClient,
  entry: {
    cronSource: string;
    issueType: string;
    dealId?: string;
    fieldName?: string;
    oldValue?: string;
    newValue?: string;
    actionTaken: string;
    confidence?: number;
    autoFixed?: boolean;
    needsReview?: boolean;
  },
): Promise<void> {
  await supabase.from('remediation_log').insert({
    cron_source: entry.cronSource,
    issue_type: entry.issueType,
    deal_id: entry.dealId || null,
    field_name: entry.fieldName || null,
    old_value: entry.oldValue || null,
    new_value: entry.newValue || null,
    action_taken: entry.actionTaken,
    confidence: entry.confidence || null,
    auto_fixed: entry.autoFixed ?? true,
    needs_review: entry.needsReview ?? false,
  }).then(() => {}, () => {});
}

export async function fixNegativeDealValues(supabase: SupabaseClient): Promise<RemediationResult> {
  if (REMEDIATION_THRESHOLDS.DRY_RUN_MODE) return emptyResult();
  const result = emptyResult();

  for (const field of ['upfront_usd', 'total_deal_value_usd', 'milestones_total_usd']) {
    const { data: deals } = await supabase
      .from('deals')
      .select('id, upfront_usd, total_deal_value_usd, milestones_total_usd')
      .lt(field, 0)
      .eq('is_synthetic', false);

    for (const deal of (deals || []) as Array<{ id: string; upfront_usd: number | null; total_deal_value_usd: number | null; milestones_total_usd: number | null }>) {
      const oldVal = String((deal as Record<string, unknown>)[field]);
      const { error } = await supabase
        .from('deals')
        .update({ [field]: 0 })
        .eq('id', deal.id);

      if (!error) {
        result.fixed++;
        result.details.push({ dealId: deal.id, issueType: 'negative_value', oldValue: oldVal, newValue: '0' });
        await logRemediation(supabase, {
          cronSource: 'qa_health_check', issueType: 'negative_deal_value',
          dealId: deal.id, fieldName: field, oldValue: oldVal, newValue: '0',
          actionTaken: 'set_to_zero',
        });
      } else {
        result.errors.push(`Failed to fix ${field} for deal ${deal.id}: ${error.message}`);
      }
    }
  }
  return result;
}

export async function fixMissingTherapeuticArea(supabase: SupabaseClient): Promise<RemediationResult> {
  if (REMEDIATION_THRESHOLDS.DRY_RUN_MODE) return emptyResult();
  const result = emptyResult();

  // Phase 1: Deterministic reclassification from indication_category mapping
  const reclassified = await reclassifyOtherDeals(supabase);
  result.fixed += reclassified;

  if (reclassified > 0) {
    await logRemediation(supabase, {
      cronSource: 'deal_data_health', issueType: 'missing_therapeutic_area',
      actionTaken: 'reclassified_from_indication',
      newValue: `${reclassified} deals reclassified (deterministic)`,
    });
  }

  // Phase 2: AI-powered classification for remaining deals
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (!anthropicKey) return result;

  const { data: remaining } = await supabase
    .from('deals')
    .select('id, asset_name, indication_specific, indication_category, modality, licensor_name, licensee_name')
    .or('therapeutic_area.is.null,therapeutic_area.eq.other')
    .eq('is_synthetic', false)
    .limit(30);

  if (!remaining || remaining.length === 0) return result;

  const anthropic = new Anthropic(withSpendGuard('auto-remediate', { apiKey: anthropicKey, timeout: 30_000 }));

  const dealDescriptions = remaining.map((d, i) =>
    `${i + 1}. asset="${d.asset_name || 'unknown'}" indication="${d.indication_specific || d.indication_category || 'unknown'}" modality="${d.modality || 'unknown'}" licensor="${d.licensor_name}" licensee="${d.licensee_name}"`
  ).join('\n');

  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 2000,
      messages: [{
        role: 'user',
        content: `Classify each deal into exactly one therapeutic area. Return ONLY a JSON array of objects with "index" (1-based) and "ta" fields.

Valid therapeutic areas: ${VALID_TAS.join(', ')}

If you cannot determine the TA with reasonable confidence, use "unknown".

Deals:
${dealDescriptions}

Return format: [{"index":1,"ta":"oncology"},{"index":2,"ta":"neurology"}]`,
      }],
    });

    const text = response.content[0]?.type === 'text' ? response.content[0].text : '';
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return result;

    const classifications = JSON.parse(jsonMatch[0]) as Array<{ index: number; ta: string }>;

    for (const cls of classifications) {
      const deal = remaining[cls.index - 1];
      if (!deal) continue;
      if (!VALID_TAS.includes(cls.ta as typeof VALID_TAS[number])) continue;
      if (cls.ta === 'unknown') { result.skipped++; continue; }

      const { error } = await supabase
        .from('deals')
        .update({
          therapeutic_area: cls.ta,
          verification_notes: `TA auto-classified by AI from: asset="${deal.asset_name}", indication="${deal.indication_specific || deal.indication_category}", modality="${deal.modality}"`,
        })
        .eq('id', deal.id);

      if (!error) {
        result.fixed++;
        result.details.push({
          dealId: deal.id, issueType: 'missing_ta_ai_classified',
          oldValue: 'other', newValue: cls.ta,
        });
        await logRemediation(supabase, {
          cronSource: 'deal_data_health', issueType: 'missing_therapeutic_area',
          dealId: deal.id, fieldName: 'therapeutic_area',
          oldValue: 'other', newValue: cls.ta,
          actionTaken: 'ai_classified',
          confidence: 85,
        });
      } else {
        result.errors.push(`AI reclassify failed for ${deal.id}: ${error.message}`);
      }
    }
  } catch (err) {
    result.errors.push(`AI classification failed: ${String(err)}`);
  }

  return result;
}

export async function fixUpfrontExceedsTdv(supabase: SupabaseClient): Promise<RemediationResult> {
  if (!REMEDIATION_THRESHOLDS.UPFRONT_TDV_SWAP_ENABLED || REMEDIATION_THRESHOLDS.DRY_RUN_MODE) {
    return emptyResult();
  }
  const result = emptyResult();

  const { data: deals } = await supabase
    .from('deals')
    .select('id, upfront_usd, total_deal_value_usd')
    .not('upfront_usd', 'is', null)
    .not('total_deal_value_usd', 'is', null)
    .eq('is_synthetic', false)
    .limit(50);

  for (const deal of deals || []) {
    if (deal.upfront_usd <= deal.total_deal_value_usd) continue;

    const { error } = await supabase
      .from('deals')
      .update({
        upfront_usd: deal.total_deal_value_usd,
        total_deal_value_usd: deal.upfront_usd,
        verification_notes: `Auto-swapped upfront/TDV (was: upfront=${deal.upfront_usd}, tdv=${deal.total_deal_value_usd})`,
      })
      .eq('id', deal.id);

    if (!error) {
      result.fixed++;
      result.details.push({
        dealId: deal.id, issueType: 'upfront_exceeds_tdv',
        oldValue: `upfront=${deal.upfront_usd}, tdv=${deal.total_deal_value_usd}`,
        newValue: `upfront=${deal.total_deal_value_usd}, tdv=${deal.upfront_usd}`,
      });
      await logRemediation(supabase, {
        cronSource: 'deal_data_health', issueType: 'upfront_exceeds_tdv',
        dealId: deal.id, fieldName: 'upfront_usd,total_deal_value_usd',
        oldValue: `${deal.upfront_usd}/${deal.total_deal_value_usd}`,
        newValue: `${deal.total_deal_value_usd}/${deal.upfront_usd}`,
        actionTaken: 'swapped_values', confidence: 80, needsReview: true,
      });
    } else {
      result.errors.push(`Failed to swap for deal ${deal.id}: ${error.message}`);
    }
  }
  return result;
}

export async function flagDuplicatesForReview(
  supabase: SupabaseClient,
  duplicatePairs: Array<{ dealIds: string[]; licensor: string; licensee: string }>,
): Promise<RemediationResult> {
  const result = emptyResult();

  for (const pair of duplicatePairs) {
    if (pair.dealIds.length < 2) continue;

    const { data: deals } = await supabase
      .from('deals')
      .select('id, confidence_score')
      .in('id', pair.dealIds)
      .order('confidence_score', { ascending: false });

    if (!deals || deals.length < 2) continue;

    for (let i = 1; i < deals.length; i++) {
      // Append, never overwrite, the row's history; the flag-fixer resolves it (retire as
      // duplicate of the cited keeper, or correct and verify). Nobody is asked to merge.
      const { data: cur } = await supabase.from('deals').select('verification_notes').eq('id', deals[i].id).maybeSingle();
      const stamp = new Date().toISOString().slice(0, 10);
      await supabase
        .from('deals')
        .update({
          verification_notes: `${cur?.verification_notes ? `${cur.verification_notes} ` : ''}[${stamp} data-health] potential duplicate of ${deals[0].id} (${pair.licensor} / ${pair.licensee}); sent to the flag-fixer.`,
          verification_status: 'flagged',
        })
        .eq('id', deals[i].id);

      await logRemediation(supabase, {
        cronSource: 'deal_data_health', issueType: 'potential_duplicate',
        dealId: deals[i].id,
        actionTaken: 'sent_to_flag_fixer',
        oldValue: `duplicate of ${deals[0].id}`,
        needsReview: false,
      });
      result.fixed++;
    }
  }
  return result;
}

export async function autoAcceptVerifiedDeals(
  supabase: SupabaseClient,
  minConfidence: number = REMEDIATION_THRESHOLDS.AUTO_ACCEPT_MIN_CONFIDENCE,
): Promise<RemediationResult> {
  if (REMEDIATION_THRESHOLDS.DRY_RUN_MODE) return emptyResult();
  const result = emptyResult();

  const { data: deals } = await supabase
    .from('deals')
    .select('id, confidence_score')
    .eq('verification_status', 'verified')
    .eq('verified', false)
    .gte('confidence_score', minConfidence)
    .eq('is_synthetic', false)
    .limit(100);

  for (const deal of deals || []) {
    const { error } = await supabase
      .from('deals')
      .update({ verified: true })
      .eq('id', deal.id);

    if (!error) {
      result.fixed++;
      await logRemediation(supabase, {
        cronSource: 'deal_verification', issueType: 'auto_accept',
        dealId: deal.id, actionTaken: 'auto_accepted_verified',
        confidence: deal.confidence_score,
      });
    }
  }
  return result;
}

export async function autoRejectLowConfidenceDeals(
  supabase: SupabaseClient,
  maxConfidence: number = REMEDIATION_THRESHOLDS.AUTO_REJECT_MAX_CONFIDENCE,
): Promise<RemediationResult> {
  if (REMEDIATION_THRESHOLDS.DRY_RUN_MODE) return emptyResult();
  const result = emptyResult();

  const { data: deals } = await supabase
    .from('deals')
    .select('id, confidence_score')
    .eq('verification_status', 'flagged')
    .lt('confidence_score', maxConfidence)
    .eq('is_synthetic', false)
    .limit(50);

  for (const deal of deals || []) {
    const { error } = await supabase
      .from('deals')
      .update({
        is_synthetic: true,
        verification_status: 'rejected',
        verification_notes: `Auto-rejected: confidence ${deal.confidence_score} below threshold ${maxConfidence}`,
      })
      .eq('id', deal.id);

    if (!error) {
      result.fixed++;
      await logRemediation(supabase, {
        cronSource: 'deal_verification', issueType: 'auto_reject',
        dealId: deal.id, actionTaken: 'auto_rejected_low_confidence',
        confidence: deal.confidence_score, needsReview: true,
      });
    }
  }
  return result;
}

/**
 * Dec 24 2026: a drift outlier is flagged only when nothing already settles its value. A large deal is
 * an outlier by nature; one verified against its own filing or issuer release is not an error, and a
 * rejected or retired-duplicate row is off every surface. The old filter could flag any of them, which
 * re-opened settled rows and overwrote their notes; 27 rows flagged this way were still flagged on
 * Dec 24 2026. Pure; unit-tested.
 */
export function driftFlagEligible(d: {
  verification_status?: string | null; duplicate_of?: string | null; source_filing_id?: string | null;
  press_release_url?: string | null; source_url?: string | null; source_type?: string | null;
}): boolean {
  if (d.duplicate_of) return false;
  if (d.verification_status === 'rejected' || d.verification_status === 'flagged') return false;
  const primary = !!(d.source_filing_id || d.press_release_url
    || (d.source_url && ['sec_8k', 'sec_6k', 'sec_10k', 'sec_10q', 'hkex', 'tdnet', 'asx', 'cninfo', 'mfn', 'dart', 'press_release'].includes(d.source_type ?? '')));
  if (d.verification_status === 'verified' && primary) return false;
  return true;
}

export async function investigateDriftCause(
  supabase: SupabaseClient,
  ta: string,
  phase: string,
): Promise<{ suspectDealIds: string[]; summary: string }> {
  const windowDays = REMEDIATION_THRESHOLDS.DRIFT_INVESTIGATION_WINDOW_DAYS;
  const cutoff = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();

  const { data: recentDeals } = await supabase
    .from('deals')
    .select('id, licensor_name, licensee_name, total_deal_value_usd, upfront_usd, created_at, verification_status, duplicate_of, source_filing_id, press_release_url, source_url, source_type, verification_notes')
    .eq('therapeutic_area', ta)
    .eq('is_synthetic', false)
    .gte('created_at', cutoff)
    .not('total_deal_value_usd', 'is', null)
    .order('total_deal_value_usd', { ascending: false })
    .limit(50);

  if (!recentDeals || recentDeals.length < 3) {
    return { suspectDealIds: [], summary: 'Insufficient recent deals for analysis' };
  }

  const values = recentDeals.map(d => d.total_deal_value_usd as number);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const stdDev = Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length);
  const threshold = REMEDIATION_THRESHOLDS.OUTLIER_STDDEV_THRESHOLD;

  const suspects = recentDeals.filter(d => {
    const val = d.total_deal_value_usd as number;
    return Math.abs(val - mean) > threshold * stdDev && driftFlagEligible(d);
  });

  const suspectIds = suspects.map(d => d.id);

  for (const deal of suspects) {
    await supabase
      .from('deals')
      .update({
        verification_status: 'flagged',
        // Appended, not overwritten: the row's verification history stays readable.
        verification_notes: appendVerificationNote(deal.verification_notes as string | null,
          `Auto-flagged: outlier causing ${ta}/${phase} distribution drift (TDV=${deal.total_deal_value_usd}, mean=${Math.round(mean)}, ${threshold}σ threshold)`),
      })
      .eq('id', deal.id);

    await logRemediation(supabase, {
      cronSource: 'distribution_monitor', issueType: 'drift_outlier',
      dealId: deal.id, fieldName: 'total_deal_value_usd',
      oldValue: String(deal.total_deal_value_usd),
      actionTaken: 'flagged_as_drift_outlier', needsReview: true,
    });
  }

  const summary = suspects.length > 0
    ? `${suspects.length} outlier deal(s) flagged: ${suspects.map(d => `${d.licensor_name}/${d.licensee_name} ($${Math.round((d.total_deal_value_usd as number) / 1e6)}M)`).join(', ')}`
    : 'No outlier deals found — drift may be caused by calibration changes';

  return { suspectDealIds: suspectIds, summary };
}
