/**
 * Render a sample buyer shortlist and program brief from production data (READ ONLY).
 *
 *   npx tsx scripts/buyside-sample.ts --out /tmp/buyside-samples \
 *     [--territory JP] [--areas oncology,immunology] [--phase-min phase_2] [--phase-max phase_3] [--n 6] [--anonymize]
 *
 * Reads with the service key from .env.local; writes nothing to the database.
 * Programs without a current verification render as an internal preview, stamped
 * "Preliminary: rights not yet verified" and "Do not send". Also writes the ranked
 * list with readiness factors (JSON) and a page-height report for each PDF.
 */

import { mkdirSync, writeFileSync, existsSync } from 'fs';
import { join, resolve } from 'path';
import { config } from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { buildShortlistForProfile } from '@/lib/radar/buyside/loader';
import { loadBuyerViews } from '@/lib/radar/buyside/buyer-view-loader';
import { documentDate } from '@/lib/radar/buyside/buyer-view';
import { bannedPhrasesIn, renderAssetBriefHtml, renderShortlistHtml } from '@/lib/radar/buyside/buyer-html';
import { DEFAULT_PROFILE, exportableItems, type BuyerProfile } from '@/lib/radar/buyside/shortlist';
import { criteriaLines } from '@/app/api/radar/_lib/buyside';

// .env.local of this checkout, or BUYSIDE_ENV_FILE (a worktree has none of its own).
const envFile = process.env.BUYSIDE_ENV_FILE ?? '.env.local';
if (existsSync(envFile)) config({ path: envFile });

function arg(name: string, fallback: string | null = null): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] ?? fallback : fallback;
}

async function toPdf(htmlPath: string, pdfPath: string): Promise<{ pages: number }> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL ?? 'chrome' });
  try {
    const page = await browser.newPage();
    await page.goto(`file://${htmlPath}`, { waitUntil: 'load' });
    await page.evaluate(() => (document as unknown as { fonts: { ready: Promise<unknown> } }).fonts.ready);
    await page.pdf({ path: pdfPath, format: 'Letter', printBackground: true, preferCSSPageSize: true });
    const pages = await page.evaluate(() => Math.ceil(document.documentElement.scrollHeight / 1056));
    return { pages };
  } finally {
    await browser.close();
  }
}

async function main() {
  const out = resolve(arg('out') ?? 'scripts/output/buyside-samples');
  mkdirSync(out, { recursive: true });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing');
  const db = createClient(url, key, { auth: { persistSession: false } });

  const territory = (arg('territory') ?? 'JP').toUpperCase();
  const n = Number(arg('n') ?? '6');
  const anonymize = process.argv.includes('--anonymize');
  const profile: BuyerProfile = {
    ...DEFAULT_PROFILE,
    territory,
    therapeutic_areas: (arg('areas') ?? 'oncology,immunology').split(',').filter(Boolean),
    phase_min: arg('phase-min') ?? 'phase_2',
    phase_max: arg('phase-max') ?? 'phase_3',
    limit: 25,
  };
  const asOf = documentDate();

  console.log(`building ${territory} shortlist (read only)…`);
  const built = await buildShortlistForProfile(db, profile);
  writeFileSync(join(out, `shortlist-${territory.toLowerCase()}-ranked.json`), JSON.stringify({ profile, items: built.items, excluded: built.excluded.length }, null, 2));
  console.log(`${built.items.length} ranked, ${built.excluded.length} excluded`);

  const top = built.items.slice(0, n);
  const guard = exportableItems(top.map(i => ({ ...i, status: 'candidate' as const })), { includeUnverified: false });
  console.log(`export guard: ${guard.items.length} verified, ${guard.withheld} withheld; rendering an internal preview`);
  const preview = exportableItems(top.map(i => ({ ...i, status: 'candidate' as const })), { includeUnverified: true });

  const views = await loadBuyerViews(db, preview.items.map(i => i.asset_id), { buyerTerritory: territory, anonymize, asOf });
  const suffix = anonymize ? '-anonymized' : '';
  const shortlistHtml = renderShortlistHtml(views, { asOf, buyerTerritory: territory, anonymize, preview: preview.preview, criteria: criteriaLines(profile) });
  const briefHtml = renderAssetBriefHtml(views[0], { asOf, buyerTerritory: territory, anonymize });

  for (const [name, html] of [[`shortlist-${territory.toLowerCase()}${suffix}-PREVIEW`, shortlistHtml], [`program-brief-${territory.toLowerCase()}${suffix}-PRELIMINARY`, briefHtml]] as const) {
    const banned = bannedPhrasesIn(html);
    if (banned.length) console.warn(`${name}: banned phrases ${banned.join(', ')}`);
    const htmlPath = join(out, `${name}.html`);
    writeFileSync(htmlPath, html);
    const pdf = await toPdf(htmlPath, join(out, `${name}.pdf`));
    console.log(`${name}: ~${pdf.pages} page(s) -> ${join(out, `${name}.pdf`)}`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
