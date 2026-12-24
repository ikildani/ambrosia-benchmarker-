/**
 * Advisory handoff: a quiet prompt inside Solidus that points signed-in BD
 * users at Ambrosia Ventures' free sample product view. Pure helpers live here
 * so the rules (who sees it, how long a dismissal lasts, what the link carries)
 * are testable without a DOM.
 */

export type AdvisoryHandoffPlacement = 'calculator_results' | 'radar_feed' | 'dashboard';

export const ADVISORY_SAMPLE_VIEW_URL = 'https://ambrosiaventures.co/sample-view';

/** A dismissal hides the prompt in that placement for 30 days. */
export const DISMISS_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const DISMISS_KEY_PREFIX = 'solidus_advisory_handoff_dismissed:';
const VIEWED_KEY_PREFIX = 'solidus_advisory_handoff_viewed:';

/** Staff accounts never see the prompt. ADMIN_EMAILS is server-only, so the
 * client check is the company domain plus an optional public allowlist. */
const INTERNAL_DOMAINS = ['ambrosiaventures.co'];

export function isInternalEmail(
  email: string | null | undefined,
  extraAllowlist: string = process.env.NEXT_PUBLIC_INTERNAL_EMAILS || '',
): boolean {
  if (!email) return false;
  const e = email.trim().toLowerCase();
  const domain = e.split('@')[1] || '';
  if (INTERNAL_DOMAINS.some(d => domain === d || domain.endsWith(`.${d}`))) return true;
  return extraAllowlist
    .split(',')
    .map(x => x.trim().toLowerCase())
    .filter(Boolean)
    .includes(e);
}

export function emailDomain(email: string | null | undefined): string | undefined {
  const d = email?.split('@')[1]?.trim().toLowerCase();
  return d || undefined;
}

export function buildSampleViewUrl(placement: AdvisoryHandoffPlacement): string {
  const url = new URL(ADVISORY_SAMPLE_VIEW_URL);
  url.searchParams.set('utm_source', 'solidus');
  url.searchParams.set('utm_medium', 'app');
  url.searchParams.set('utm_campaign', 'advisory_handoff');
  url.searchParams.set('utm_content', placement);
  return url.toString();
}

export const dismissKey = (p: AdvisoryHandoffPlacement) => `${DISMISS_KEY_PREFIX}${p}`;
export const viewedKey = (p: AdvisoryHandoffPlacement) => `${VIEWED_KEY_PREFIX}${p}`;

/** True while a stored dismissal timestamp is younger than the TTL. */
export function isDismissed(stored: string | null, now: number = Date.now()): boolean {
  if (!stored) return false;
  const at = Number(stored);
  if (!Number.isFinite(at) || at <= 0) return false;
  return now - at < DISMISS_TTL_MS;
}

export interface AdvisoryHandoffCopy {
  heading: string;
  body: string;
  cta: string;
}

const BODY =
  'Ambrosia Ventures, the advisory practice behind Solidus, will build a sample product view for your market within 24 hours, at no cost.';

export const ADVISORY_HANDOFF_COPY: Record<AdvisoryHandoffPlacement, AdvisoryHandoffCopy> = {
  calculator_results: {
    heading: 'Preparing to out-license, or looking to in-license in this area?',
    body: BODY,
    cta: 'Request a sample view',
  },
  radar_feed: {
    heading: 'Screening assets for an in-licensing mandate?',
    body: 'Ambrosia Ventures, the advisory practice behind Solidus, will build a sample product view for your target market within 24 hours, at no cost.',
    cta: 'Request a sample view',
  },
  dashboard: {
    heading: 'Have an asset to place or a portfolio gap to fill?',
    body: BODY,
    cta: 'Request a sample view',
  },
};
