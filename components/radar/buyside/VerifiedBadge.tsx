'use client';

/**
 * "Verified · <date>" badge for programs verified for client use (migration 220),
 * and the hook that fetches statuses for a page of rows. Ambrosia admins only:
 * the API answers { admin: false } for everyone else, and the hook then stops
 * asking for the rest of the session.
 */

import { useEffect, useState } from 'react';

export interface VerificationBadgeInfo {
  status: 'verified' | 'stale' | 'rejected' | 'unverified';
  verified_at: string | null;
  expires_at: string | null;
  reason?: string | null;
}

const NOT_ADMIN_KEY = 'buyside-not-admin';

export function useVerificationBadges(programKeys: (string | null | undefined)[]): Record<string, VerificationBadgeInfo> {
  const [items, setItems] = useState<Record<string, VerificationBadgeInfo>>({});
  const key = programKeys.filter(Boolean).slice(0, 200).join(',');
  useEffect(() => {
    if (!key) return;
    if (typeof window !== 'undefined' && window.sessionStorage.getItem(NOT_ADMIN_KEY) === '1') return;
    const ctrl = new AbortController();
    fetch(`/api/radar/buyside/verifications?program_keys=${encodeURIComponent(key)}`, { signal: ctrl.signal, cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((j: { admin?: boolean; items?: Record<string, VerificationBadgeInfo> } | null) => {
        if (!j) return;
        if (j.admin === false) { window.sessionStorage.setItem(NOT_ADMIN_KEY, '1'); return; }
        setItems(j.items ?? {});
      })
      .catch(() => { /* badge is optional */ });
    return () => ctrl.abort();
  }, [key]);
  return items;
}

function shortDate(iso: string | null): string {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function VerifiedBadge({ info, className = '' }: { info: VerificationBadgeInfo | null | undefined; className?: string }) {
  if (!info || info.status === 'unverified') return null;
  if (info.status === 'verified') {
    return (
      <span className={`shrink-0 rounded-full bg-teal-50 px-1.5 text-[10px] font-semibold text-teal-700 ring-1 ring-teal-200 dark:bg-teal-950/60 dark:text-teal-300 dark:ring-teal-800 ${className}`} title={`Verified for client use. Expires ${shortDate(info.expires_at)}.`}>
        Verified · {shortDate(info.verified_at)}
      </span>
    );
  }
  const label = info.status === 'stale' ? (info.reason === 'new_deal_linked' ? 'Re-verify: new deal' : 'Re-verify: expired') : 'Rejected for client use';
  return (
    <span className={`shrink-0 rounded-full bg-amber-50 px-1.5 text-[10px] font-semibold text-amber-800 ring-1 ring-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:ring-amber-800 ${className}`} title={label}>
      {label}
    </span>
  );
}
