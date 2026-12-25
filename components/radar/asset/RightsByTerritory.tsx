'use client';

/**
 * "Rights by territory" panel on the asset brief: for every leaf territory,
 * who holds it (licensee, optionee, co-developer, acquirer), the deal and its
 * date, with a link to the source. Territories with no deal on file are listed
 * as "No deal found", never as available: absence of a deal in our data is not
 * confirmation that rights are open.
 */

import { useMemo, useState } from 'react';
import { TERRITORY_LEAVES, TERRITORY_LABELS, UNKNOWN_SCOPE, CLOSED_STATUSES } from '@/lib/radar/territory-rights';
import type { TerritoryRightsPanel, TerritoryRightsRow } from './types';
import { SectionCard, Pill, ExternalLink, btnGhost } from './ui';
import { fmtDate } from './format';

const STATUS_COPY: Record<string, { label: string; tone: 'rose' | 'amber' | 'sky' | 'neutral' | 'emerald' }> = {
  licensed_out: { label: 'Licensed out', tone: 'rose' },
  optioned: { label: 'Optioned', tone: 'amber' },
  co_development: { label: 'Co-development', tone: 'amber' },
  acquired: { label: 'Acquired', tone: 'rose' },
  non_exclusive: { label: 'Non-exclusive license', tone: 'sky' },
  retained_by_owner: { label: 'Returned to owner', tone: 'emerald' },
  unknown: { label: 'Unknown', tone: 'neutral' },
};

const SCOPE_COPY: Record<string, string> = {
  territories_included: 'territory list in the deal record',
  territory: 'territory field in the deal record',
  rights_retained: 'rights the licensor kept, per the deal record',
  deal_text: 'deal summary text',
  acquisition: 'acquisition (all territories)',
};

const CLOSED = new Set<string>(CLOSED_STATUSES);

function DealCell({ row }: { row: TerritoryRightsRow }) {
  const verified = (row.verification_status || '').toLowerCase() === 'verified';
  const kind = row.deal_type ? row.deal_type.replace(/_/g, ' ') : 'deal';
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {row.source_url ? <ExternalLink href={row.source_url}>{kind}</ExternalLink> : <span>{kind}</span>}
      {!verified && <Pill tone="neutral" title="Not yet verified against the source">unverified</Pill>}
    </span>
  );
}

export function RightsByTerritory({ rights }: { rights: TerritoryRightsPanel }) {
  const [showAll, setShowAll] = useState(false);
  const byTerritory = useMemo(() => new Map(rights.rows.map(r => [r.territory, r])), [rights.rows]);
  const unknownScope = byTerritory.get(UNKNOWN_SCOPE);
  const held = TERRITORY_LEAVES.filter(t => byTerritory.has(t));
  const noDeal = TERRITORY_LEAVES.filter(t => !byTerritory.has(t));
  const shown = showAll ? [...TERRITORY_LEAVES] : held;

  const meta = rights.as_of
    ? <span>Deal ledger as of {fmtDate(rights.as_of)}</span>
    : <span>From deals on file</span>;

  return (
    <SectionCard id="rights" title="Rights by territory" meta={meta}>
      {!rights.loaded ? (
        <p className="text-sm text-neutral-600 dark:text-neutral-300">The territory ledger is not available right now, so no territory is shown as open.</p>
      ) : (
        <div className="space-y-3">
          <p className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-300">
            {rights.confidence === 'no_deal_found' && <>No licensing, option or acquisition deal for this program is on file. <strong className="font-semibold">No deal found is not the same as confirmed available</strong>: regional deals, joint-venture rights and undisclosed agreements may be missing. Confirm with the owner.</>}
            {rights.confidence === 'deal_evidence' && <>Holders come from deals on file. Territories marked <em>No deal found</em> have no deal in our data, which is not the same as confirmed available.</>}
            {rights.confidence === 'unknown_scope' && <>A deal on file does not state its territory, so no territory can be called open. Read the deal before relying on any row below.</>}
          </p>

          {unknownScope && (
            <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
              <span className="font-semibold">{STATUS_COPY[unknownScope.status]?.label ?? unknownScope.status}</span>
              {unknownScope.holder_name ? <> to {unknownScope.holder_name}</> : null}
              {unknownScope.announced_date ? <> on {fmtDate(unknownScope.announced_date)}</> : null}, territory not stated.{' '}
              <DealCell row={unknownScope} />
            </div>
          )}

          {shown.length > 0 && (
            <div className="-mx-4 overflow-x-auto sm:mx-0">
              <table className="w-full min-w-[640px] text-xs">
                <caption className="sr-only">Rights holder by territory</caption>
                <thead>
                  <tr className="border-b border-neutral-200 text-left text-[10px] font-semibold uppercase tracking-wider text-neutral-500 dark:border-neutral-700 dark:text-neutral-400">
                    <th scope="col" className="py-2 pl-4 pr-3 sm:pl-0">Territory</th>
                    <th scope="col" className="py-2 pr-3">Status</th>
                    <th scope="col" className="py-2 pr-3">Holder</th>
                    <th scope="col" className="py-2 pr-3">Deal</th>
                    <th scope="col" className="py-2 pr-4 sm:pr-0">Announced</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map(t => {
                    const row = byTerritory.get(t);
                    const copy = row ? STATUS_COPY[row.status] ?? { label: row.status, tone: 'neutral' as const } : null;
                    return (
                      <tr key={t} className="border-b border-neutral-100 align-top last:border-0 dark:border-neutral-800">
                        <th scope="row" className="py-2 pl-4 pr-3 text-left font-medium text-neutral-800 dark:text-neutral-100 sm:pl-0" title={TERRITORY_LABELS[t].longLabel}>{TERRITORY_LABELS[t].label}</th>
                        <td className="py-2 pr-3">
                          {copy ? <Pill tone={copy.tone}>{copy.label}</Pill> : <span className="text-neutral-500 dark:text-neutral-400">No deal found</span>}
                        </td>
                        <td className="py-2 pr-3 text-neutral-700 dark:text-neutral-200">{row && CLOSED.has(row.status) ? row.holder_name ?? 'Undisclosed partner' : row?.holder_name ?? '—'}</td>
                        <td className="py-2 pr-3" title={row?.scope_source ? `Territory read from the ${SCOPE_COPY[row.scope_source] ?? row.scope_source}` : undefined}>{row ? <DealCell row={row} /> : '—'}</td>
                        <td className="py-2 pr-4 tabular-nums text-neutral-600 dark:text-neutral-300 sm:pr-0">{row?.announced_date ? fmtDate(row.announced_date) : '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {noDeal.length > 0 && !showAll && (
            <p className="text-xs text-neutral-600 dark:text-neutral-300">
              <span className="font-medium">No deal found</span> in {noDeal.map(t => TERRITORY_LABELS[t].label).join(', ')}.{' '}
              {held.length > 0 && <button type="button" className={btnGhost} onClick={() => setShowAll(true)}>Show all territories</button>}
            </p>
          )}
        </div>
      )}
    </SectionCard>
  );
}
