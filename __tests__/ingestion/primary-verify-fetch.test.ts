import { FETCH_DEFERRAL_CAP, fetchDeferralExhausted, fetchDocumentDetailed, MIN_DOCUMENT_CHARS } from '@/lib/ingestion/flag-fixer';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-06T12:00:00Z');
const rows = (daysAgo: number[]) => daysAgo.map(d => ({ created_at: new Date(NOW - d * DAY).toISOString() }));

describe('fetchDeferralExhausted', () => {
  it('keeps deferring below the attempt cap', () => {
    expect(fetchDeferralExhausted(rows([5, 4, 3, 2]), NOW)).toBe(false); // this would be deferral 5 of 6
  });
  it('flags on the sixth deferral when the first was 3+ days ago', () => {
    expect(fetchDeferralExhausted(rows([3.5, 3, 2.5, 2, 1]), NOW)).toBe(true);
  });
  it('waits for the minimum span even after six attempts', () => {
    expect(fetchDeferralExhausted(rows([2, 1.5, 1, 0.5, 0.2]), NOW)).toBe(false);
  });
  it('ignores rows without a timestamp', () => {
    expect(fetchDeferralExhausted([{ created_at: null }, ...rows([4, 3, 2, 1])], NOW)).toBe(true);
    expect(fetchDeferralExhausted([1, 2, 3, 4, 5].map(() => ({ created_at: null })), NOW)).toBe(false);
  });
  it('uses the exported cap', () => {
    expect(FETCH_DEFERRAL_CAP).toEqual({ attempts: 6, minDays: 3 });
  });
});

describe('fetchDocumentDetailed', () => {
  const page = (body: string, status = 200, type = 'text/html') =>
    (async () => new Response(body, { status, headers: { 'content-type': type } })) as unknown as Parameters<typeof fetchDocumentDetailed>[1];
  const url = 'https://www.prnewswire.com/news-releases/x-302953018.html';

  it('returns the page text', async () => {
    const body = `<html><body><p>${'Espervita announces a collaboration with Novo Nordisk. '.repeat(12)}</p></body></html>`;
    const doc = await fetchDocumentDetailed(url, page(body));
    expect(doc.reason).toBeNull();
    expect(doc.text).toContain('Espervita announces');
  });
  it('reports the HTTP status', async () => {
    expect(await fetchDocumentDetailed(url, page('Access Denied', 403))).toEqual({ text: null, reason: 'HTTP 403' });
  });
  it('reports a short page', async () => {
    const doc = await fetchDocumentDetailed(url, page('<p>Please enable JavaScript</p>'));
    expect(doc.text).toBeNull();
    expect(doc.reason).toBe(`page text 24 chars (under ${MIN_DOCUMENT_CHARS})`);
  });
  it('reports a timeout', async () => {
    const abort = (async () => { const e = new Error('This operation was aborted'); e.name = 'AbortError'; throw e; }) as unknown as Parameters<typeof fetchDocumentDetailed>[1];
    expect(await fetchDocumentDetailed(url, abort)).toEqual({ text: null, reason: 'timeout after 20s' });
  });
  it('reports a network error', async () => {
    const fail = (async () => { throw new TypeError('fetch failed'); }) as unknown as Parameters<typeof fetchDocumentDetailed>[1];
    expect((await fetchDocumentDetailed(url, fail)).reason).toBe('network error (TypeError: fetch failed)');
  });
});
