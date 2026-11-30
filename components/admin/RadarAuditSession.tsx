'use client';

/**
 * The /admin/radar-audit review loop. Holds the current program, prefetches the next one from
 * GET /api/admin/radar-audit?next=1 while the reviewer reads, and swaps it in the moment a review is
 * saved or skipped, so "Y" (all correct) moves on without a page load. The URL follows the current
 * program (?id=…&order=…&skip=…), so a reload lands on the same screen.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AUDIT_MIN_SAMPLE, reviewsToMeasure, type AuditEvidence, type AuditOrder, type AuditProgress } from '@/lib/radar/qa/audit';
import { RadarAuditCard } from '@/components/admin/RadarAuditCard';

interface Props {
  initial: AuditEvidence | null;
  initialProgress: AuditProgress;
  initialSkip: string[];
  order: AuditOrder;
  /** Shown when there is no program left (or the requested one is gone). */
  emptyMessage: string;
}

type Next = { evidence: AuditEvidence | null; progress: AuditProgress };

/** Seconds per review the progress estimate assumes (the card's design target). */
const SECONDS_PER_REVIEW = 30;

function hrefFor(id: string | null, order: AuditOrder, skip: string[]): string {
  const qs = new URLSearchParams();
  if (id) qs.set('id', id);
  if (order !== 'top') qs.set('order', order);
  if (skip.length) qs.set('skip', skip.slice(-200).join(','));
  const s = qs.toString();
  return `/admin/radar-audit${s ? `?${s}` : ''}`;
}

export function RadarAuditSession({ initial, initialProgress, initialSkip, order, emptyMessage }: Props) {
  const [current, setCurrent] = useState<AuditEvidence | null>(initial);
  const [progress, setProgress] = useState<AuditProgress>(initialProgress);
  const [skip, setSkip] = useState<string[]>(initialSkip);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [finished, setFinished] = useState(false);
  const prefetched = useRef<{ forId: string | null; promise: Promise<Next> } | null>(null);

  const fetchNext = useCallback((exclude: string[]): Promise<Next> => {
    const qs = new URLSearchParams({ next: '1', order });
    if (exclude.length) qs.set('skip', exclude.slice(-400).join(','));
    return fetch(`/api/admin/radar-audit?${qs.toString()}`, { cache: 'no-store' }).then(async r => {
      const j = (await r.json().catch(() => ({}))) as Partial<Next> & { error?: string };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      return { evidence: j.evidence ?? null, progress: j.progress ?? initialProgress };
    });
  }, [order, initialProgress]);

  // Prefetch the program after the current one (the current id is excluded: it is being reviewed now).
  useEffect(() => {
    if (!current) return;
    const exclude = [...skip, current.asset.id];
    const promise = fetchNext(exclude);
    promise.catch(() => {});
    prefetched.current = { forId: current.asset.id, promise };
  }, [current, skip, fetchNext]);

  const onDone = useCallback(async (kind: 'saved' | 'skipped') => {
    if (!current) return;
    const doneId = current.asset.id;
    const nextSkip = kind === 'skipped' ? [...skip, doneId] : skip;
    if (kind === 'saved') {
      setProgress(p => ({
        ...p,
        reviewed: p.reviewed + 1,
        byField: { owner: p.byField.owner + 1, availability: p.byField.availability + 1, duplicate: p.byField.duplicate + 1 },
      }));
    }
    setLoading(true);
    setError(null);
    try {
      const pending = prefetched.current?.forId === doneId ? prefetched.current.promise : fetchNext([...nextSkip, doneId]);
      let next = await pending.catch(() => fetchNext([...nextSkip, doneId]));
      // A prefetched pick can collide with a program skipped meanwhile; ask again in that case.
      if (next.evidence && nextSkip.includes(next.evidence.asset.id)) next = await fetchNext([...nextSkip, doneId]);
      // The prefetched counts predate this save; keep the local increment for saves, take the server's for skips.
      if (kind === 'skipped') setProgress(next.progress);
      if (!next.evidence) setFinished(true);
      setSkip(nextSkip);
      setCurrent(next.evidence);
      window.history.replaceState(null, '', hrefFor(next.evidence?.asset.id ?? null, order, nextSkip));
      window.scrollTo({ top: 0 });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [current, skip, order, fetchNext]);

  const left = reviewsToMeasure(progress);
  const minutes = Math.ceil((left * SECONDS_PER_REVIEW) / 60);

  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
        <h1 className="text-xl font-semibold text-slate-900">Search &amp; Evaluation audit</h1>
        <div className="text-sm text-slate-600 text-right">
          <div>
            Top {progress.total} of the default feed · reviewed {progress.reviewed} ·
            owner {progress.byField.owner}/{AUDIT_MIN_SAMPLE} · availability {progress.byField.availability}/{AUDIT_MIN_SAMPLE} ·
            duplicate {progress.byField.duplicate}/{AUDIT_MIN_SAMPLE}
          </div>
          <div className={left > 0 ? 'text-slate-900 font-medium' : 'text-emerald-700 font-medium'}>
            {left > 0
              ? `${left} more review${left === 1 ? '' : 's'} until the owner and availability scores count (about ${minutes} min)`
              : 'Owner and availability scores are measured; every further review sharpens them'}
            {' · '}
            <a className="underline" href={hrefFor(null, order === 'top' ? 'random' : 'top', [])}>
              {order === 'top' ? 'switch to random sample' : 'switch to top of feed first'}
            </a>
          </div>
        </div>
      </div>
      {error && <div className="mb-3 text-sm text-red-700">{error}</div>}
      {current ? (
        <div className={loading ? 'opacity-60 pointer-events-none' : undefined}>
          <RadarAuditCard key={current.asset.id} evidence={current} onDone={onDone} />
        </div>
      ) : (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-slate-700">{loading ? 'Loading…' : finished ? 'Every program in the top 500 has a review from the last 60 days.' : emptyMessage}</div>
      )}
    </>
  );
}
