'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useTracking } from '@/components/TrackingProvider';
import { ga4Event } from '@/lib/ga4';
import {
  ADVISORY_HANDOFF_COPY,
  buildSampleViewUrl,
  dismissKey,
  emailDomain,
  isDismissed,
  isInternalEmail,
  viewedKey,
  type AdvisoryHandoffPlacement,
} from '@/lib/advisory-handoff';

interface AdvisoryHandoffProps {
  placement: AdvisoryHandoffPlacement;
  /** `inline` sits under a results block; `card` stacks for a sidebar column. */
  variant?: 'inline' | 'card';
  className?: string;
}

/**
 * Quiet pointer from Solidus to the Ambrosia Ventures sample product view.
 * Signed-in, non-staff users only; dismissible per placement for 30 days.
 * Renders nothing on the server and until auth and localStorage are read, so
 * there is no hydration flash.
 */
export function AdvisoryHandoff({ placement, variant = 'inline', className = '' }: AdvisoryHandoffProps) {
  const { isAuthenticated, isLoading, user, tier } = useAuth();
  const { track } = useTracking();
  const [visible, setVisible] = useState(false);

  const eligible =
    !isLoading && isAuthenticated && !!user && !isInternalEmail(user.email) && tier !== 'portfolio';

  useEffect(() => {
    if (!eligible) {
      setVisible(false);
      return;
    }
    let dismissed = false;
    try {
      dismissed = isDismissed(localStorage.getItem(dismissKey(placement)));
    } catch {
      // storage blocked: show it, dismissal just won't persist
    }
    setVisible(!dismissed);
  }, [eligible, placement]);

  const baseData = useCallback(
    () => ({ placement, tier, email_domain: emailDomain(user?.email) }),
    [placement, tier, user?.email],
  );

  // One impression per placement per browser session, for click-through rate.
  useEffect(() => {
    if (!visible) return;
    try {
      if (sessionStorage.getItem(viewedKey(placement))) return;
      sessionStorage.setItem(viewedKey(placement), '1');
    } catch {
      return;
    }
    track('advisory_handoff_viewed', baseData());
  }, [visible, placement, track, baseData]);

  const onClick = () => {
    track('advisory_handoff_click', baseData(), { immediate: true });
    ga4Event('advisory_handoff_click', { placement, event_category: 'advisory' });
  };

  const onDismiss = () => {
    try {
      localStorage.setItem(dismissKey(placement), String(Date.now()));
    } catch {
      // ignore
    }
    setVisible(false);
    track('advisory_handoff_dismissed', baseData());
  };

  if (!visible) return null;

  const copy = ADVISORY_HANDOFF_COPY[placement];
  const isCard = variant === 'card';

  return (
    <aside
      aria-label="Ambrosia Ventures advisory"
      className={[
        'relative rounded-xl border border-teal-500/20 bg-teal-50/60 dark:border-teal-400/15 dark:bg-teal-500/[0.06]',
        isCard ? 'p-5' : 'p-4 sm:px-5 sm:py-4',
        className,
      ].join(' ')}
    >
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Hide this for 30 days"
        title="Hide for 30 days"
        className="absolute right-2 top-2 rounded-full p-1.5 text-slate-400 transition-colors hover:bg-slate-200/60 hover:text-slate-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 dark:hover:bg-slate-700/60 dark:hover:text-slate-200"
      >
        <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
          <path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z" />
        </svg>
      </button>

      <div className={isCard ? 'flex flex-col gap-4' : 'flex flex-col gap-3 pr-6 sm:flex-row sm:items-center sm:justify-between sm:gap-6'}>
        <div className={isCard ? 'pr-6' : 'min-w-0'}>
          <p className="text-sm font-semibold text-slate-900 dark:text-white">{copy.heading}</p>
          <p className="mt-1 text-[13px] leading-relaxed text-slate-600 dark:text-slate-300">{copy.body}</p>
        </div>
        <a
          href={buildSampleViewUrl(placement)}
          target="_blank"
          rel="noopener"
          onClick={onClick}
          className={[
            'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-teal-600 px-4 py-2 text-xs font-semibold text-white shadow-sm shadow-teal-600/20 transition-colors hover:bg-teal-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-slate-900',
            isCard ? 'self-start' : '',
          ].join(' ')}
        >
          {copy.cta}
          <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
            <path fillRule="evenodd" d="M4.25 5.5a.75.75 0 0 0-.75.75v8.5c0 .414.336.75.75.75h8.5a.75.75 0 0 0 .75-.75v-4a.75.75 0 0 1 1.5 0v4A2.25 2.25 0 0 1 12.75 17h-8.5A2.25 2.25 0 0 1 2 14.75v-8.5A2.25 2.25 0 0 1 4.25 4h5a.75.75 0 0 1 0 1.5h-5Zm7.25-.75a.75.75 0 0 1 .75-.75h3.5a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0V6.56l-5.22 5.22a.75.75 0 1 1-1.06-1.06l5.22-5.22h-1.69a.75.75 0 0 1-.75-.75Z" clipRule="evenodd" />
          </svg>
          <span className="sr-only">(opens in a new tab)</span>
        </a>
      </div>
    </aside>
  );
}

export default AdvisoryHandoff;
