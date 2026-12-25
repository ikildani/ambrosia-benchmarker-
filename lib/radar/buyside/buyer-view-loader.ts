/**
 * Server loader for buyer-facing views (migration 220). Service client only,
 * behind the admin gate.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { assembleBuyerView, type BuyerAssetView } from './buyer-view';
import { fetchCurrentVerifications, fetchProgramDeals, fetchTerritoryLedger, loadReadiness } from './loader';

const ASSET_SELECT = 'id, program_key, asset_name, program_name, display_name, company_id, company_name, therapeutic_area, indication_specific, indication_category, modality, mechanism, moa_short, target, phase, lead_nct_id, trial_count, last_update_date, originator_region, owner_type, rights_available, deal_readiness_score, disclosure_url, disclosure_date';

export async function loadBuyerViews(
  db: SupabaseClient,
  assetIds: string[],
  opts: { buyerTerritory: string; territories?: string[]; anonymize?: boolean; asOf: string; now?: Date },
): Promise<BuyerAssetView[]> {
  if (!assetIds.length) return [];
  const { data, error } = await db.from('clinical_assets').select(ASSET_SELECT).in('id', assetIds);
  if (error) throw new Error(`asset read failed: ${error.message}`);
  const byId = new Map(((data ?? []) as Record<string, unknown>[]).map(r => [String(r.id), r]));
  const rows = assetIds.map(id => byId.get(id)).filter((r): r is Record<string, unknown> => !!r);
  const keys = rows.map(r => String(r.program_key ?? `a:${r.id}`));
  const companyIds = [...new Set(rows.map(r => r.company_id as string).filter(Boolean))];

  const [verifs, ledger, deals, readiness, companies] = await Promise.all([
    fetchCurrentVerifications(db, keys),
    fetchTerritoryLedger(db, keys),
    fetchProgramDeals(db, keys),
    loadReadiness(db, rows.map(r => ({
      id: String(r.id), company_id: (r.company_id as string) ?? null, phase: (r.phase as string) ?? null,
      owner_type: (r.owner_type as string) ?? null, originator_region: (r.originator_region as string) ?? null,
      deal_readiness_score: r.deal_readiness_score == null ? null : Number(r.deal_readiness_score),
    })), opts.buyerTerritory, opts.now),
    companyIds.length
      ? db.from('companies').select('id, name, company_type, headquarters_region, headquarters_country').in('id', companyIds)
      : Promise.resolve({ data: [] as Record<string, unknown>[] }),
  ]);
  const companyById = new Map(((companies.data ?? []) as Record<string, unknown>[]).map(c => [String(c.id), c]));

  return rows.map((r, i) => {
    const key = keys[i];
    const v = verifs.get(key);
    return assembleBuyerView({
      asset: r,
      company: r.company_id ? companyById.get(String(r.company_id)) ?? null : null,
      verification: v ? {
        status: v.effective_status, verified_at: v.verified_at, expires_at: v.expires_at,
        owner_confirmed: v.owner_confirmed, approval_status: v.approval_status, approved_in: v.approved_in ?? [],
        territories_confirmed_open: v.territories_confirmed_open ?? [], territories_confirmed_held: v.territories_confirmed_held ?? [],
        evidence: v.evidence ?? [],
      } : null,
      ledger: ledger?.get(key) ?? null,
      deals: deals.get(key) ?? [],
      readiness: readiness.get(String(r.id)) ?? null,
    }, { buyerTerritory: opts.buyerTerritory, territories: opts.territories, anonymize: opts.anonymize, index: i, asOf: opts.asOf });
  });
}
