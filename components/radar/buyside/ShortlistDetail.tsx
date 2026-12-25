'use client';

/**
 * One buyer shortlist and its pipeline (migration 220): each program moves
 * candidate -> verified -> sent -> interested | pass (or dropped). Verification
 * happens on the asset page; "Sent" needs a current one. Exports: the buyer PDF
 * holds verified programs only; the internal preview includes the rest, stamped.
 */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { RadarSubNav } from '@/components/radar/RadarSubNav';
import { VerifiedBadge, type VerificationBadgeInfo } from './VerifiedBadge';

const pill = (active: boolean) =>
  `text-xs font-semibold px-3.5 py-1.5 rounded-full transition-all ${active ? 'bg-teal-500 text-white shadow-sm shadow-teal-500/20' : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200'}`;

type Status = 'candidate' | 'verified' | 'sent' | 'interested' | 'pass' | 'dropped';
interface Item {
  id: string; asset_id: string | null; program_key: string; rank: number | null; status: Status; match_reasons: string[];
  sent_at: string | null; feedback_at: string | null; feedback_reason: string | null;
  asset: { asset_name?: string; display_name?: string; program_name?: string; company_name?: string; phase?: string } | null;
  verification: VerificationBadgeInfo;
  snapshot: { flags?: string[] } | null;
}

const NEXT: Record<Status, { to: Status; label: string }[]> = {
  candidate: [{ to: 'verified', label: 'Mark verified' }, { to: 'dropped', label: 'Drop' }],
  verified: [{ to: 'sent', label: 'Sent to buyer' }, { to: 'dropped', label: 'Drop' }],
  sent: [{ to: 'interested', label: 'Buyer interested' }, { to: 'pass', label: 'Buyer passed' }, { to: 'dropped', label: 'Drop' }],
  interested: [{ to: 'pass', label: 'Buyer passed' }, { to: 'dropped', label: 'Drop' }],
  pass: [{ to: 'interested', label: 'Back to interested' }],
  dropped: [{ to: 'candidate', label: 'Restore' }],
};

export function ShortlistDetail({ id }: { id: string }) {
  const [list, setList] = useState<{ name: string; buyer_profile: { territory?: string } } | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [anonymize, setAnonymize] = useState(false);

  const load = useCallback(async () => {
    const r = await fetch(`/api/radar/buyside/shortlists/${id}`, { cache: 'no-store' });
    const j = await r.json();
    if (!r.ok) { setError(j.error ?? 'Could not load'); return; }
    setList(j.shortlist); setItems(j.items);
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  async function move(item: Item, to: Status) {
    let reason: string | null = null;
    if (to === 'pass' || to === 'interested') {
      reason = window.prompt(to === 'pass' ? 'Why did the buyer pass?' : 'Buyer notes (optional)') ?? null;
      if (to === 'pass' && !reason?.trim()) return;
    }
    setError(null);
    const r = await fetch(`/api/radar/buyside/shortlists/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item_id: item.id, status: to, reason }) });
    const j = await r.json();
    if (!r.ok) { setError(j.error ?? 'Could not update'); return; }
    await load();
  }

  const territory = list?.buyer_profile?.territory ?? '';
  const verified = items.filter(i => i.verification.status === 'verified' && i.status !== 'dropped').length;
  const exportUrl = (extra: string) => `/api/radar/buyside/export?kind=shortlist&id=${id}${anonymize ? '&anonymize=1' : ''}${extra}`;

  return (
    <main className="min-h-screen bg-white pt-16 text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100 sm:pt-20 lg:pt-24">
      <div className="mx-auto max-w-6xl px-4 pb-16 pt-6 sm:px-6 lg:px-8">
        <RadarSubNav className="mb-3" />
        <nav className="mb-2 text-xs text-neutral-500"><Link href="/radar/buyside" className="hover:text-neutral-900">Buyer shortlists</Link> / {list?.name ?? '…'}</nav>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">{list?.name ?? 'Shortlist'}</h1>
            <p className="text-sm text-neutral-500">{territory} rights · {items.length} programs · {verified} verified for client use</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" className={pill(!anonymize)} onClick={() => setAnonymize(false)}>Named</button>
            <button type="button" className={pill(anonymize)} onClick={() => setAnonymize(true)}>Anonymized (Program A, B…)</button>
            <a className={`${pill(false)} ${verified === 0 ? 'pointer-events-none opacity-50' : ''}`} href={exportUrl('&format=pdf')} aria-disabled={verified === 0}>Buyer PDF (verified only)</a>
            <a className={pill(false)} href={exportUrl('&format=html')} target="_blank" rel="noreferrer">Buyer HTML</a>
            <a className={pill(false)} href={exportUrl('&include_unverified=1&format=pdf')}>Internal preview PDF</a>
          </div>
        </div>
        {error && <p className="mt-3 text-sm text-red-600" role="alert">{error}</p>}

        <div className="mt-5 overflow-x-auto rounded-lg border border-neutral-200 dark:border-neutral-800">
          <table className="w-full text-left text-sm">
            <thead className="bg-neutral-50 text-[11px] uppercase tracking-wide text-neutral-500 dark:bg-neutral-900">
              <tr><th className="p-2">#</th><th className="p-2">Program</th><th className="p-2">Verification</th><th className="p-2">Status</th><th className="p-2">Next</th></tr>
            </thead>
            <tbody>
              {items.map(it => {
                const name = it.asset?.display_name ?? it.asset?.program_name ?? it.asset?.asset_name ?? it.program_key;
                return (
                  <tr key={it.id} className="border-t border-neutral-200 align-top dark:border-neutral-800">
                    <td className="p-2 text-neutral-500">{it.rank}</td>
                    <td className="p-2">
                      {it.asset_id ? <Link href={`/radar/${it.asset_id}`} className="font-semibold hover:text-teal-700">{name}</Link> : <span className="font-semibold">{name}</span>}
                      <div className="text-xs text-neutral-500">{it.asset?.company_name} · {(it.asset?.phase ?? '').replace(/_/g, ' ')}</div>
                      {it.match_reasons?.length > 0 && <div className="mt-0.5 text-xs text-neutral-500">{it.match_reasons.slice(-2).join(' · ')}</div>}
                    </td>
                    <td className="p-2">
                      {it.verification.status === 'unverified'
                        ? <Link href={`/radar/${it.asset_id}#overview`} className="text-xs font-semibold text-teal-700 underline">Verify on asset page</Link>
                        : <VerifiedBadge info={it.verification} />}
                    </td>
                    <td className="p-2 text-xs">
                      <span className="font-semibold capitalize">{it.status}</span>
                      {it.sent_at && <div className="text-neutral-500">Sent {new Date(it.sent_at).toLocaleDateString('en-US')}</div>}
                      {it.feedback_reason && <div className="text-neutral-500">{it.feedback_reason}</div>}
                    </td>
                    <td className="p-2">
                      <div className="flex flex-wrap gap-1">
                        {NEXT[it.status].map(n => <button key={n.to} type="button" className={pill(false)} onClick={() => move(it, n.to)}>{n.label}</button>)}
                        {it.asset_id && <a className={pill(false)} href={`/api/radar/buyside/export?kind=asset&asset_id=${it.asset_id}&territory=${territory}&format=pdf${anonymize ? '&anonymize=1' : ''}`}>Brief</a>}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </main>
  );
}
