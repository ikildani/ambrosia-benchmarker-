'use client';

/**
 * "Verify for client use" checklist on the asset page (Ambrosia admins only;
 * migration 220).
 *
 * The person confirms the owner, the approval status and each territory, and
 * cites a public source for every one of those claims: a link (or one of our
 * deal records) plus the exact sentence. "Mark verified" stays disabled until
 * the same rule the database enforces passes (checkVerifiable). The rights
 * check gathers the evidence we already hold; "Draft with AI" is one opt-in
 * model call whose suggestions cite only that evidence, and anything uncited is
 * labeled "unverified — needs source". Nothing is verified automatically.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { BUYSIDE_TERRITORIES } from '@/lib/radar/buyside/territories';
import { checkVerifiable, evidenceProblem, EVIDENCE_KINDS, EVIDENCE_KIND_LABELS, type ApprovalStatus, type EvidenceItem, type EvidenceKind, type HeldTerritory } from '@/lib/radar/buyside/verification';
import type { EvidenceCandidate, RightsDraft } from '@/lib/radar/buyside/rights-draft';
import { VerifiedBadge, type VerificationBadgeInfo } from './VerifiedBadge';

const pill = (active: boolean) =>
  `text-xs font-semibold px-3.5 py-1.5 rounded-full transition-all ${active ? 'bg-teal-500 text-white shadow-sm shadow-teal-500/20' : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200'}`;
const input = 'w-full rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-900';
const label = 'text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400';
const btn = 'rounded-full px-4 py-1.5 text-xs font-semibold transition-all disabled:cursor-not-allowed disabled:opacity-50';

const today = () => new Date().toISOString().slice(0, 10);
const emptyEvidence = (): EvidenceItem => ({ url: '', deal_id: null, kind: 'press_release', accessed_at: today(), quote: '', supports: [], title: '' });

interface Props {
  assetId: string;
  companyName: string;
}

export function VerificationPanel({ assetId, companyName }: Props) {
  const [loading, setLoading] = useState(true);
  const [current, setCurrent] = useState<(VerificationBadgeInfo & { owner_confirmed?: string | null }) | null>(null);
  const [migrationApplied, setMigrationApplied] = useState(true);
  const [open, setOpen] = useState(false);

  const [owner, setOwner] = useState(companyName);
  const [ownerNote, setOwnerNote] = useState('');
  const [approval, setApproval] = useState<ApprovalStatus | null>(null);
  const [approvedIn, setApprovedIn] = useState<string[]>([]);
  const [openTerr, setOpenTerr] = useState<string[]>([]);
  const [held, setHeld] = useState<HeldTerritory[]>([]);
  const [evidence, setEvidence] = useState<EvidenceItem[]>([emptyEvidence()]);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const [checkTerr, setCheckTerr] = useState<string[]>(['JP', 'KR', 'CN']);
  const [draft, setDraft] = useState<{ draft: RightsDraft; evidence: EvidenceCandidate[]; model: { used: boolean; reason: string | null } } | null>(null);
  const [checking, setChecking] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await fetch(`/api/radar/buyside/verifications?asset_id=${assetId}`, { cache: 'no-store' });
      if (!r.ok) { setCurrent(null); return; }
      const j = await r.json();
      setMigrationApplied(j.migration_applied !== false);
      setCurrent(j.current ? { status: j.current.effective_status, verified_at: j.current.verified_at, expires_at: j.current.expires_at, reason: j.current.effective_stale_reason, owner_confirmed: j.current.owner_confirmed } : null);
    } finally {
      setLoading(false);
    }
  }, [assetId]);
  useEffect(() => { void load(); }, [load]);

  const draftInput = useMemo(() => ({
    owner_confirmed: owner, owner_note: ownerNote, approval_status: approval, approved_in: approvedIn,
    territories_confirmed_open: openTerr, territories_confirmed_held: held, evidence, notes,
  }), [owner, ownerNote, approval, approvedIn, openTerr, held, evidence, notes]);
  const check = useMemo(() => checkVerifiable(draftInput), [draftInput]);
  const claimTags = useMemo(() => ['owner', 'approval', ...openTerr.map(t => `territory:${t}`), ...held.map(h => `territory:${h.territory}`)], [openTerr, held]);

  const toggle = (list: string[], set: (v: string[]) => void, v: string) => set(list.includes(v) ? list.filter(x => x !== v) : [...list, v]);
  const updateEvidence = (i: number, patch: Partial<EvidenceItem>) => setEvidence(ev => ev.map((e, j) => (j === i ? { ...e, ...patch } : e)));

  async function runCheck(summarize: boolean) {
    setChecking(true);
    setMessage(null);
    try {
      const r = await fetch('/api/radar/buyside/rights-check', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ asset_id: assetId, territories: checkTerr, summarize }),
      });
      const j = await r.json();
      if (!r.ok) { setMessage(j.error ?? 'Rights check failed'); return; }
      setDraft({ draft: j.draft, evidence: j.evidence, model: j.model });
    } finally {
      setChecking(false);
    }
  }

  function addCandidate(c: EvidenceCandidate) {
    // The human still ticks what it supports and checks the quote is verbatim.
    setEvidence(ev => [...ev.filter(e => e.url || e.quote), {
      url: c.url ?? '', deal_id: c.kind === 'deal_record' ? c.deal_id : null, kind: c.kind, accessed_at: today(),
      quote: c.verbatim ? c.quote : '', supports: [], title: c.title,
    }]);
  }

  async function save(status: 'verified' | 'rejected') {
    setSaving(true);
    setMessage(null);
    try {
      const body = {
        asset_id: assetId, status, ...draftInput,
        evidence: evidence.filter(e => (e.url ?? '').trim() || e.deal_id || e.quote.trim()).map(e => ({ ...e, url: (e.url ?? '').trim() || null })),
      };
      const r = await fetch('/api/radar/buyside/verifications', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) { setMessage([j.error, ...(j.missing ?? [])].filter(Boolean).join(' · ')); return; }
      setMessage(status === 'verified' ? 'Verified for client use.' : 'Rejected for client use.');
      setOpen(false);
      await load();
    } finally {
      setSaving(false);
    }
  }

  if (loading) return null;

  return (
    <section aria-labelledby="client-use-heading" className="rounded-lg border border-neutral-200 p-4 dark:border-neutral-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 id="client-use-heading" className="text-sm font-semibold text-neutral-900 dark:text-neutral-50">Client use</h2>
          {current ? <VerifiedBadge info={current} /> : <span className="text-xs text-neutral-500">Not verified</span>}
          <span className="text-[11px] text-neutral-500">Ambrosia team only</span>
        </div>
        <div className="flex flex-wrap gap-2">
          {BUYSIDE_TERRITORIES.slice(0, 3).map(t => (
            <a key={t.code} className={pill(false)} href={`/api/radar/buyside/export?kind=asset&asset_id=${assetId}&territory=${t.code}&format=pdf`}>Brief · {t.code}</a>
          ))}
          <button type="button" className={`${btn} bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900`} onClick={() => setOpen(o => !o)} aria-expanded={open}>
            {open ? 'Close checklist' : current?.status === 'verified' ? 'Re-verify' : 'Verify for client use'}
          </button>
        </div>
      </div>
      {!migrationApplied && <p className="mt-2 text-xs text-amber-700">Migration 220 is not applied yet; verifications cannot be saved.</p>}
      {message && <p className="mt-2 text-xs text-neutral-700 dark:text-neutral-300" role="status">{message}</p>}

      {open && (
        <div className="mt-4 space-y-5">
          {/* Evidence assistant */}
          <div className="rounded-md bg-neutral-50 p-3 dark:bg-neutral-900/60">
            <div className={label}>Rights check (draft only)</div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {BUYSIDE_TERRITORIES.map(t => (
                <button key={t.code} type="button" className={pill(checkTerr.includes(t.code))} onClick={() => toggle(checkTerr, setCheckTerr, t.code)}>{t.code}</button>
              ))}
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className={`${btn} bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100`} disabled={checking} onClick={() => runCheck(false)}>Gather evidence</button>
              <button type="button" className={`${btn} bg-teal-500 text-white`} disabled={checking} onClick={() => runCheck(true)} title="One model call, small budget; suggestions cite only the gathered evidence">Draft with AI (1 call)</button>
            </div>
            {draft && (
              <div className="mt-3 space-y-2 text-xs">
                {draft.model.reason && !draft.model.used && <p className="text-neutral-500">Model not used: {draft.model.reason}</p>}
                {draft.draft.uncited.length > 0 && (
                  <p className="rounded bg-amber-50 p-2 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
                    Unverified — needs source: {draft.draft.uncited.join('; ')}
                  </p>
                )}
                <ul className="space-y-1">
                  <li><b>Owner:</b> {draft.draft.owner.value ?? 'n/a'} <Cites c={draft.draft.owner} /></li>
                  <li><b>Approval:</b> {draft.draft.approval.value ?? 'n/a'}{draft.draft.approval.approved_in.length ? ` (${draft.draft.approval.approved_in.join(', ')})` : ''} <Cites c={draft.draft.approval} /></li>
                  {draft.draft.territories.map(t => (
                    <li key={t.code}><b>{t.code}:</b> {t.value}{t.holder ? ` (${t.holder})` : ''} <Cites c={t} /></li>
                  ))}
                </ul>
                {draft.draft.notes && <p className="text-neutral-600 dark:text-neutral-400">{draft.draft.notes}</p>}
                <div className={label}>Evidence we hold</div>
                <ul className="space-y-1.5">
                  {draft.evidence.map(e => (
                    <li key={e.id} className="rounded border border-neutral-200 p-2 dark:border-neutral-800">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-semibold">{e.id}</span> · {EVIDENCE_KIND_LABELS[e.kind]} · {e.title}
                          {e.url && <a href={e.url} target="_blank" rel="noreferrer noopener" className="ml-1 break-all text-teal-700 underline dark:text-teal-300">{e.url}</a>}
                          <div className="mt-1 text-neutral-600 dark:text-neutral-400">{e.verbatim ? `“${e.quote}”` : `Our record (not a quote): ${e.quote}`}</div>
                        </div>
                        <button type="button" className={pill(false)} onClick={() => addCandidate(e)}>Use</button>
                      </div>
                    </li>
                  ))}
                  {draft.evidence.length === 0 && <li className="text-neutral-500">Nothing on file. Find the owner&apos;s pipeline page, filing or press release.</li>}
                </ul>
              </div>
            )}
          </div>

          {/* 1. Owner */}
          <div>
            <div className={label}>1 · Current owner (rights holder)</div>
            <input className={`${input} mt-1`} value={owner} onChange={e => setOwner(e.target.value)} aria-label="Owner" />
            <input className={`${input} mt-1`} value={ownerNote} onChange={e => setOwnerNote(e.target.value)} placeholder="Note (in-licensed from, acquired by, JV...)" aria-label="Owner note" />
          </div>

          {/* 2. Approval */}
          <div>
            <div className={label}>2 · Approval status</div>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {(['pipeline', 'approved_some', 'approved'] as ApprovalStatus[]).map(a => (
                <button key={a} type="button" className={pill(approval === a)} onClick={() => setApproval(a)}>
                  {a === 'pipeline' ? 'In development, not approved' : a === 'approved' ? 'Approved' : 'Approved in some markets'}
                </button>
              ))}
            </div>
            {approval && approval !== 'pipeline' && (
              <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Approved in">
                {BUYSIDE_TERRITORIES.map(t => <button key={t.code} type="button" className={pill(approvedIn.includes(t.code))} onClick={() => toggle(approvedIn, setApprovedIn, t.code)}>{t.code}</button>)}
              </div>
            )}
          </div>

          {/* 3. Territories */}
          <div>
            <div className={label}>3 · Territories confirmed open</div>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {BUYSIDE_TERRITORIES.map(t => <button key={t.code} type="button" className={pill(openTerr.includes(t.code))} onClick={() => toggle(openTerr, setOpenTerr, t.code)} title={t.label}>{t.code}</button>)}
            </div>
            <div className={`${label} mt-3`}>Territories held by someone else</div>
            {held.map((h, i) => (
              <div key={i} className="mt-2 space-y-1.5 rounded-md border border-neutral-200 p-2 dark:border-neutral-800">
                <div className="flex flex-wrap gap-1" role="group" aria-label="Held territory">
                  {BUYSIDE_TERRITORIES.map(t => <button key={t.code} type="button" className={pill(h.territory === t.code)} onClick={() => setHeld(hs => hs.map((x, j) => (j === i ? { ...x, territory: t.code } : x)))}>{t.code}</button>)}
                </div>
                <input className={input} value={h.holder} onChange={e => setHeld(hs => hs.map((x, j) => (j === i ? { ...x, holder: e.target.value } : x)))} placeholder="Holder" aria-label="Holder" />
                <button type="button" className={pill(false)} onClick={() => setHeld(hs => hs.filter((_, j) => j !== i))}>Remove</button>
              </div>
            ))}
            <button type="button" className={`${pill(false)} mt-1`} onClick={() => setHeld(hs => [...hs, { territory: 'CN', holder: '' }])}>Add held territory</button>
          </div>

          {/* 4. Evidence */}
          <div>
            <div className={label}>4 · Evidence (a link or deal record, plus the exact sentence)</div>
            <div className="mt-1 space-y-3">
              {evidence.map((e, i) => {
                const problem = evidenceProblem(e);
                return (
                  <div key={i} className="rounded-md border border-neutral-200 p-2.5 dark:border-neutral-800">
                    <div className="flex flex-wrap gap-1.5">
                      {EVIDENCE_KINDS.map(k => <button key={k} type="button" className={pill(e.kind === k)} onClick={() => updateEvidence(i, { kind: k as EvidenceKind })}>{EVIDENCE_KIND_LABELS[k as EvidenceKind]}</button>)}
                    </div>
                    <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_140px]">
                      <input className={input} value={e.url ?? ''} onChange={ev => updateEvidence(i, { url: ev.target.value })} placeholder="https://..." aria-label="Source URL" />
                      <input className={input} type="date" value={e.accessed_at} onChange={ev => updateEvidence(i, { accessed_at: ev.target.value })} aria-label="Date read" />
                    </div>
                    <input className={`${input} mt-2`} value={e.title ?? ''} onChange={ev => updateEvidence(i, { title: ev.target.value })} placeholder="Source title (Q3 2026 10-Q, pipeline page...)" aria-label="Source title" />
                    <textarea className={`${input} mt-2`} rows={2} value={e.quote} onChange={ev => updateEvidence(i, { quote: ev.target.value })} placeholder="Paste the exact sentence from the source" aria-label="Quote" />
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-neutral-500">Supports:</span>
                      {claimTags.map(tag => (
                        <button key={tag} type="button" className={pill(e.supports.includes(tag))} onClick={() => updateEvidence(i, { supports: e.supports.includes(tag) ? e.supports.filter(s => s !== tag) : [...e.supports, tag] })}>
                          {tag.replace('territory:', '')}
                        </button>
                      ))}
                      <button type="button" className="ml-auto text-[11px] text-neutral-500 underline" onClick={() => setEvidence(ev => ev.filter((_, j) => j !== i))}>Remove</button>
                    </div>
                    {problem && <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-400">{problem}</p>}
                  </div>
                );
              })}
              <button type="button" className={pill(false)} onClick={() => setEvidence(ev => [...ev, emptyEvidence()])}>Add source</button>
            </div>
          </div>

          <div>
            <div className={label}>Notes</div>
            <textarea className={`${input} mt-1`} rows={2} value={notes} onChange={e => setNotes(e.target.value)} placeholder="What you checked; for a rejection, why" aria-label="Notes" />
          </div>

          {!check.ok && (
            <ul className="list-disc pl-5 text-xs text-amber-800 dark:text-amber-300" aria-label="Still missing">
              {check.missing.map(m => <li key={m}>{m}</li>)}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={`${btn} bg-teal-500 text-white shadow-sm shadow-teal-500/20`} disabled={!check.ok || saving || !migrationApplied} onClick={() => save('verified')}>Mark verified (90 days)</button>
            <button type="button" className={`${btn} bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100`} disabled={!notes.trim() || saving || !migrationApplied} onClick={() => save('rejected')}>Reject for client use</button>
          </div>
        </div>
      )}
    </section>
  );
}

function Cites({ c }: { c: { cites: string[]; label: string } }) {
  if (c.label !== 'cited') return <span className="font-semibold text-amber-700 dark:text-amber-400">({c.label})</span>;
  return c.cites.length ? <span className="text-neutral-500">[{c.cites.join(', ')}]</span> : null;
}
