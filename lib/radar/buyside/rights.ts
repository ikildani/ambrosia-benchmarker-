/**
 * Territory rights for one program in one buyer territory, from the best source
 * available (migration 220). Pure.
 *
 *   1. a current human verification (radar_asset_verifications_current)
 *   2. the per-territory ledger (radar_program_territory_rights, migration 219,
 *      when deployed; see fetchTerritoryLedger in loader.ts)
 *   3. our deals linked to the program (radar_deal_program_links -> deals_verified)
 *   4. the engine's rights_available buckets (inferred; never shown to a buyer as fact)
 */

import { dealCoversTerritory, territoryDef } from './territories';
import { monthYear } from './readiness';
import type { TerritoryRights } from './shortlist';
import type { EffectiveStatus, HeldTerritory } from './verification';

export interface LedgerEntry {
  territory: string;
  state: 'open' | 'held' | 'unknown';
  holder: string | null;
  url: string | null;
}

export interface LinkedDeal {
  id: string;
  licensee_name: string | null;
  licensor_name: string | null;
  territory: string | null;
  territories_included: string[] | null;
  announced_date: string | null;
  deal_type: string | null;
  source_url: string | null;
}

export interface RightsInputs {
  territory: string;
  verification: {
    status: EffectiveStatus;
    territories_confirmed_open: string[];
    territories_confirmed_held: HeldTerritory[];
    evidence?: { url?: string | null; supports: string[] }[];
  } | null;
  ledger: LedgerEntry[] | null;
  deals: LinkedDeal[];
  engine_rights: string[] | null;
}

const DEAL_TYPES = ['license', 'option', 'collaboration', 'acquisition'];

export function resolveTerritoryRights(r: RightsInputs): TerritoryRights {
  const code = r.territory.toUpperCase();
  const v = r.verification;
  if (v && v.status === 'verified') {
    const cite = v.evidence?.find(e => e.supports?.includes(`territory:${code}`))?.url ?? null;
    if (v.territories_confirmed_open.map(t => t.toUpperCase()).includes(code)) {
      return { state: 'open', source: 'verified', detail: null, url: cite };
    }
    const held = v.territories_confirmed_held.find(h => h.territory.toUpperCase() === code);
    if (held) return { state: 'held', source: 'verified', detail: held.holder, url: cite };
  }
  const here = (r.ledger ?? []).filter(l => l.territory.toUpperCase() === code);
  const led = here.find(l => l.state === 'held') ?? (here.some(l => l.state === 'unknown') ? undefined : here[0]);
  if (led) return { state: led.state, source: 'ledger', detail: led.holder, url: led.url };

  const covering = r.deals.find(d => DEAL_TYPES.includes(d.deal_type ?? 'license') && dealCoversTerritory(d, code) === 'yes');
  if (covering) {
    return {
      state: 'held',
      source: 'deal',
      detail: `${covering.licensee_name ?? 'Partner'} (${covering.deal_type ?? 'deal'}, ${monthYear(covering.announced_date)})`,
      url: covering.source_url,
    };
  }
  // A deal of unstated or partial scope: the territory may be taken, so it is never called open.
  const unclear = here.length > 0 || (r.ledger ?? []).some(l => l.territory === '*')
    || r.deals.some(d => DEAL_TYPES.includes(d.deal_type ?? 'license') && dealCoversTerritory(d, code) === 'unknown');
  if (unclear) return { state: 'unknown', source: 'deal', detail: null, url: null };
  const bucket = territoryDef(code)?.rightsBucket;
  const eng = r.engine_rights ?? [];
  if (eng.includes('unconfirmed') || eng.length === 0) return { state: 'unknown', source: 'none', detail: null, url: null };
  if (bucket && (eng.includes(bucket) || eng.includes('global'))) {
    return { state: 'open', source: r.deals.length ? 'deal' : 'engine', detail: null, url: null };
  }
  return { state: 'unknown', source: 'engine', detail: null, url: null };
}

/** Plain label for a rights cell; buyer-facing copy never calls an inferred answer "open". */
export function rightsLabel(t: TerritoryRights, buyerFacing = false): string {
  if (t.state === 'held') return t.detail ? `Licensed: ${t.detail}` : 'Licensed';
  if (t.state === 'open') {
    if (t.source === 'verified') return 'Available (verified)';
    if (buyerFacing) return 'Not licensed on public record; to be confirmed with the owner';
    if (t.source === 'ledger') return 'Open (territory ledger)';
    if (t.source === 'deal') return 'No recorded deal covers it';
    return 'Open per engine (unconfirmed)';
  }
  return buyerFacing ? 'To be confirmed with the owner' : 'Unknown';
}
