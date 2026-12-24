import {
  ADVISORY_HANDOFF_COPY,
  DISMISS_TTL_MS,
  buildSampleViewUrl,
  emailDomain,
  isDismissed,
  isInternalEmail,
} from '@/lib/advisory-handoff';

describe('advisory handoff', () => {
  it('builds the sample-view link with UTM params per placement', () => {
    const url = new URL(buildSampleViewUrl('radar_feed'));
    expect(url.origin + url.pathname).toBe('https://ambrosiaventures.co/sample-view');
    expect(url.searchParams.get('utm_source')).toBe('solidus');
    expect(url.searchParams.get('utm_medium')).toBe('app');
    expect(url.searchParams.get('utm_campaign')).toBe('advisory_handoff');
    expect(url.searchParams.get('utm_content')).toBe('radar_feed');
  });

  it('treats staff and allowlisted emails as internal', () => {
    expect(isInternalEmail('Someone@AmbrosiaVentures.co', '')).toBe(true);
    expect(isInternalEmail('a@mail.ambrosiaventures.co', '')).toBe(true);
    expect(isInternalEmail('tester@gmail.com', 'tester@gmail.com, x@y.com')).toBe(true);
    expect(isInternalEmail('bd@pharma.com', '')).toBe(false);
    expect(isInternalEmail('bd@notambrosiaventures.co', '')).toBe(false);
    expect(isInternalEmail(null, '')).toBe(false);
  });

  it('keeps a dismissal for 30 days only', () => {
    const now = 1_800_000_000_000;
    expect(isDismissed(null, now)).toBe(false);
    expect(isDismissed('garbage', now)).toBe(false);
    expect(isDismissed(String(now - 1000), now)).toBe(true);
    expect(isDismissed(String(now - DISMISS_TTL_MS + 1), now)).toBe(true);
    expect(isDismissed(String(now - DISMISS_TTL_MS), now)).toBe(false);
  });

  it('extracts the email domain', () => {
    expect(emailDomain('BD@Pharma.com')).toBe('pharma.com');
    expect(emailDomain(undefined)).toBeUndefined();
  });

  it('copy avoids banned words and fee talk', () => {
    const banned = /unlock|empower|leverage|landscape|retained|fee|price|\u2014/i;
    for (const c of Object.values(ADVISORY_HANDOFF_COPY)) {
      expect(`${c.heading} ${c.body} ${c.cta}`).not.toMatch(banned);
    }
  });
});
