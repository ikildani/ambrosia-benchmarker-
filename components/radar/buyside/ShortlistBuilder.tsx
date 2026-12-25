'use client';

/**
 * Buyer shortlist builder (migration 220). Build from a saved mandate or an
 * ad-hoc buyer profile (territory, areas, modalities, phases, crowding, owner
 * region), preview the ranked list with its reasons, rights status, verification
 * and quick-deal readiness factors, then save the programs worth pursuing.
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { RadarSubNav } from '@/components/radar/RadarSubNav';
import { BUYSIDE_TERRITORIES } from '@/lib/radar/buyside/territories';
import { RADAR_MODALITY_OPTIONS, RADAR_PHASE_OPTIONS, RADAR_REGION_OPTIONS, RADAR_TA_OPTIONS } from '@/lib/radar/vocab';
import type { RankedCandidate } from '@/lib/radar/buyside/shortlist';
import { VerifiedBadge } from './VerifiedBadge';

const pill = (active: boolean) =>
  `text-xs font-semibold px-3.5 py-1.5 rounded-full transition-all ${active ? 'bg-teal-500 text-white shadow-sm shadow-teal-500/20' : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200'}`;
const label = 'text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400';

interface SavedList { id: string; name: string; updated_at: string; buyer_profile: { territory?: string }; counts: Record<string, number> }
interface Mandate { id: string; name: string }

export function ShortlistBuilder() {
  const router = useRouter();
  const [territory, setTerritory] = useState('JP');
  const [tas, setTas] = useState<string[]>(['oncology', 'immunology']);
  const [modalities, setModalities] = useState<string[]>([]);
  const [phaseMin, setPhaseMin] = useState<string | null>('phase_2');
  const [phaseMax, setPhaseMax] = useState<string | null>('phase_3');
  const [regions, setRegions] = useState<string[]>([]);
  const [maxHeat, setMaxHeat] = useState<number | null>(null);
  const [excludeLarge, setExcludeLarge] = useState(true);
  const [unconfirmed, setUnconfirmed] = useState(true);
  const [mandateId, setMandateId] = useState<string | null>(null);
  const [mandates, setMandates] = useState<Mandate[]>([]);
  const [saved, setSaved] = useState<SavedList[]>([]);

  const [items, setItems] = useState<RankedCandidate[] | null>(null);
  const [excluded, setExcluded] = useState<Record<string, number>>({});
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/radar/buyside/shortlists', { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).then(j => j && setSaved(j.shortlists ?? [])).catch(() => {});
    fetch('/api/radar/mandates', { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).then(j => j && setMandates((j.mandates ?? []).map((m: Mandate) => ({ id: m.id, name: m.name })))).catch(() => {});
  }, []);

  const toggle = (list: string[], set: (v: string[]) => void, v: string) => set(list.includes(v) ? list.filter(x => x !== v) : [...list, v]);

  function requestBody(action: 'preview' | 'save') {
    const base = mandateId
      ? { mandate_id: mandateId, territory }
      : { profile: { territory, therapeutic_areas: tas, modalities, phase_min: phaseMin, phase_max: phaseMax, owner_regions: regions, max_competitive_heat: maxHeat, exclude_large_owners: excludeLarge, include_unconfirmed_rights: unconfirmed, limit: 30 } };
    return action === 'save' ? { action, name: name || undefined, asset_ids: [...chosen], ...base } : { action, ...base };
  }

  async function preview() {
    setBusy(true); setError(null);
    try {
      const r = await fetch('/api/radar/buyside/shortlists', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(requestBody('preview')) });
      const j = await r.json();
      if (!r.ok) { setError(j.error ?? 'Could not build the list'); return; }
      setItems(j.items); setExcluded(j.excluded_reasons ?? {});
      setChosen(new Set((j.items as RankedCandidate[]).map(i => i.asset_id)));
    } finally { setBusy(false); }
  }

  async function save() {
    setBusy(true); setError(null);
    try {
      const r = await fetch('/api/radar/buyside/shortlists', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(requestBody('save')) });
      const j = await r.json();
      if (!r.ok) { setError(j.error ?? 'Could not save'); return; }
      router.push(`/radar/buyside/${j.id}`);
    } finally { setBusy(false); }
  }

  const tName = BUYSIDE_TERRITORIES.find(t => t.code === territory)?.label ?? territory;

  return (
    <main className="min-h-screen bg-white pt-16 text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100 sm:pt-20 lg:pt-24">
      <div className="mx-auto max-w-7xl px-4 pb-16 pt-6 sm:px-6 lg:px-8">
        <RadarSubNav className="mb-3" />
        <h1 className="text-xl font-semibold">Buyer shortlists</h1>
        <p className="mt-1 max-w-3xl text-sm text-neutral-600 dark:text-neutral-400">
          Build a ranked list for a regional buyer. Only verified programs go into a buyer export; everything else is a candidate until someone verifies the owner, approval status and territory rights against public sources.
        </p>

        {saved.length > 0 && (
          <div className="mt-5">
            <div className={label}>Saved</div>
            <ul className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {saved.map(s => (
                <li key={s.id}>
                  <Link href={`/radar/buyside/${s.id}`} className="block rounded-lg border border-neutral-200 p-3 hover:border-teal-400 dark:border-neutral-800">
                    <div className="text-sm font-semibold">{s.name}</div>
                    <div className="mt-1 text-xs text-neutral-500">{s.buyer_profile?.territory ?? ''} · {Object.entries(s.counts).map(([k, v]) => `${v} ${k}`).join(' · ') || 'empty'}</div>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}

        <section className="mt-6 space-y-4 rounded-lg border border-neutral-200 p-4 dark:border-neutral-800">
          <div>
            <div className={label}>Buyer territory</div>
            <div className="mt-1 flex flex-wrap gap-1.5">{BUYSIDE_TERRITORIES.map(t => <button key={t.code} type="button" className={pill(territory === t.code)} onClick={() => setTerritory(t.code)}>{t.label}</button>)}</div>
          </div>
          {mandates.length > 0 && (
            <div>
              <div className={label}>From a saved mandate (optional)</div>
              <div className="mt-1 flex flex-wrap gap-1.5">
                <button type="button" className={pill(mandateId === null)} onClick={() => setMandateId(null)}>Ad-hoc profile</button>
                {mandates.map(m => <button key={m.id} type="button" className={pill(mandateId === m.id)} onClick={() => setMandateId(m.id)}>{m.name}</button>)}
              </div>
            </div>
          )}
          {!mandateId && (
            <>
              <div>
                <div className={label}>Therapeutic areas</div>
                <div className="mt-1 flex flex-wrap gap-1.5">{RADAR_TA_OPTIONS.map(o => <button key={o.value} type="button" className={pill(tas.includes(o.value))} onClick={() => toggle(tas, setTas, o.value)}>{o.longLabel ?? o.label}</button>)}</div>
              </div>
              <div>
                <div className={label}>Modalities (any when none picked)</div>
                <div className="mt-1 flex flex-wrap gap-1.5">{RADAR_MODALITY_OPTIONS.map(o => <button key={o.value} type="button" className={pill(modalities.includes(o.value))} onClick={() => toggle(modalities, setModalities, o.value)}>{o.label}</button>)}</div>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <div className={label}>Earliest stage</div>
                  <div className="mt-1 flex flex-wrap gap-1.5">{RADAR_PHASE_OPTIONS.map(o => <button key={o.value} type="button" className={pill(phaseMin === o.value)} onClick={() => setPhaseMin(phaseMin === o.value ? null : o.value)}>{o.label}</button>)}</div>
                </div>
                <div>
                  <div className={label}>Latest stage</div>
                  <div className="mt-1 flex flex-wrap gap-1.5">{RADAR_PHASE_OPTIONS.map(o => <button key={o.value} type="button" className={pill(phaseMax === o.value)} onClick={() => setPhaseMax(phaseMax === o.value ? null : o.value)}>{o.label}</button>)}</div>
                </div>
              </div>
              <div>
                <div className={label}>Owner based in (any when none picked)</div>
                <div className="mt-1 flex flex-wrap gap-1.5">{RADAR_REGION_OPTIONS.map(o => <button key={o.value} type="button" className={pill(regions.includes(o.value))} onClick={() => toggle(regions, setRegions, o.value)}>{o.label}</button>)}</div>
              </div>
              <div className="flex flex-wrap gap-6">
                <div>
                  <div className={label}>Max crowding</div>
                  <div className="mt-1 flex gap-1.5">{[null, 70, 50].map(v => <button key={String(v)} type="button" className={pill(maxHeat === v)} onClick={() => setMaxHeat(v)}>{v == null ? 'Any' : `≤ ${v}`}</button>)}</div>
                </div>
                <div>
                  <div className={label}>Owner size</div>
                  <div className="mt-1 flex gap-1.5">
                    <button type="button" className={pill(excludeLarge)} onClick={() => setExcludeLarge(true)}>Small / mid only</button>
                    <button type="button" className={pill(!excludeLarge)} onClick={() => setExcludeLarge(false)}>Include large</button>
                  </div>
                </div>
                <div>
                  <div className={label}>Rights</div>
                  <div className="mt-1 flex gap-1.5">
                    <button type="button" className={pill(unconfirmed)} onClick={() => setUnconfirmed(true)}>Include unconfirmed</button>
                    <button type="button" className={pill(!unconfirmed)} onClick={() => setUnconfirmed(false)}>Confirmed only</button>
                  </div>
                </div>
              </div>
            </>
          )}
          <button type="button" disabled={busy} onClick={preview} className="rounded-full bg-neutral-900 px-5 py-2 text-sm font-semibold text-white disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900">
            {busy ? 'Building…' : `Build ${tName} shortlist`}
          </button>
          {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
        </section>

        {items && (
          <section className="mt-6">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold">{items.length} programs</h2>
                {Object.keys(excluded).length > 0 && (
                  <p className="text-xs text-neutral-500">Left out: {Object.entries(excluded).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`).join(' · ')}</p>
                )}
              </div>
              <div className="flex items-center gap-2">
                <input value={name} onChange={e => setName(e.target.value)} placeholder={`${territory} shortlist`} aria-label="Shortlist name" className="rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-900" />
                <button type="button" disabled={busy || chosen.size === 0} onClick={save} className="rounded-full bg-teal-500 px-4 py-1.5 text-xs font-semibold text-white shadow-sm shadow-teal-500/20 disabled:opacity-50">Save {chosen.size}</button>
              </div>
            </div>
            <div className="mt-3 overflow-x-auto rounded-lg border border-neutral-200 dark:border-neutral-800">
              <table className="w-full text-left text-sm">
                <thead className="bg-neutral-50 text-[11px] uppercase tracking-wide text-neutral-500 dark:bg-neutral-900">
                  <tr><th className="p-2" /><th className="p-2">#</th><th className="p-2">Program</th><th className="p-2">Stage</th><th className="p-2">{territory} rights</th><th className="p-2">Readiness</th><th className="p-2">Global license band</th><th className="p-2">Why</th></tr>
                </thead>
                <tbody>
                  {items.map(it => (
                    <ShortlistRow key={it.asset_id} it={it} checked={chosen.has(it.asset_id)} expanded={expanded === it.asset_id}
                      onCheck={() => setChosen(s => { const n = new Set(s); if (n.has(it.asset_id)) n.delete(it.asset_id); else n.add(it.asset_id); return n; })}
                      onExpand={() => setExpanded(expanded === it.asset_id ? null : it.asset_id)} />
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-[11px] text-neutral-500">Readiness orders the list; read the factors, not the number. The license band comes from global comparable licenses, not a {tName} price, and never goes into a buyer export.</p>
          </section>
        )}
      </div>
    </main>
  );
}

function rightsText(it: RankedCandidate): string {
  const r = it.rights;
  if (r.state === 'held') return `Held${r.detail ? `: ${r.detail}` : ''}`;
  if (r.state === 'open') return r.source === 'verified' ? 'Open (verified)' : r.source === 'ledger' ? 'Open (ledger)' : r.source === 'deal' ? 'No deal covers it' : 'Open per engine';
  return 'Unknown';
}

function ShortlistRow({ it, checked, expanded, onCheck, onExpand }: { it: RankedCandidate; checked: boolean; expanded: boolean; onCheck: () => void; onExpand: () => void }) {
  const t = it.terms;
  return (
    <>
      <tr className="border-t border-neutral-200 align-top dark:border-neutral-800">
        <td className="p-2"><input type="checkbox" checked={checked} onChange={onCheck} aria-label={`Include ${it.asset_name}`} className="h-4 w-4 rounded border-neutral-300 text-teal-600" /></td>
        <td className="p-2 text-neutral-500">{it.rank}</td>
        <td className="p-2">
          <Link href={`/radar/${it.asset_id}`} className="font-semibold hover:text-teal-700">{it.asset_name}</Link>
          <div className="text-xs text-neutral-500">{it.company_name} · {(it.originator_region ?? '').replace(/_/g, ' ')}</div>
          <div className="mt-0.5 flex flex-wrap gap-1"><VerifiedBadge info={{ status: it.verification.status, verified_at: it.verification.verified_at, expires_at: null }} />{it.flags.map(f => <span key={f} className="rounded bg-neutral-100 px-1 text-[10px] text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">{f}</span>)}</div>
        </td>
        <td className="p-2 text-xs">{(it.phase ?? '').replace(/_/g, ' ')}</td>
        <td className="p-2 text-xs">{rightsText(it)}{it.rights.url && <a href={it.rights.url} target="_blank" rel="noreferrer noopener" className="ml-1 text-teal-700 underline">source</a>}</td>
        <td className="p-2 text-xs">
          <button type="button" onClick={onExpand} className="font-semibold underline decoration-dotted" aria-expanded={expanded}>{it.readiness ? `${it.readiness.score} · ${it.readiness.band}` : 'n/a'}</button>
        </td>
        <td className="p-2 text-xs">{t && t.upfront_mid != null ? `US$${t.upfront_low ?? '?'}M to ${t.upfront_high ?? '?'}M upfront (${t.comp_count ?? 0} comps)` : 'n/a'}</td>
        <td className="p-2 text-xs text-neutral-600 dark:text-neutral-400">{it.match_reasons.slice(-2).join(' · ')}</td>
      </tr>
      {expanded && it.readiness && (
        <tr className="bg-neutral-50 dark:bg-neutral-900/50">
          <td colSpan={8} className="p-3">
            <ul className="grid gap-1.5 text-xs sm:grid-cols-2">
              {it.readiness.factors.map(f => (
                <li key={f.key}>
                  <b>{f.label}</b> {f.points}/{f.max}: {f.detail}
                  {f.sources.filter(s => s.url).slice(0, 2).map((s, i) => <a key={i} href={s.url!} target="_blank" rel="noreferrer noopener" className="ml-1 text-teal-700 underline">[{i + 1}]</a>)}
                </li>
              ))}
            </ul>
          </td>
        </tr>
      )}
    </>
  );
}
