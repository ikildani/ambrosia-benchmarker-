/**
 * Buyer-facing printable HTML (migration 220): a one-page program brief and a
 * multi-program shortlist view, in the Ambrosia house style.
 *
 * House rules this file must keep (memory notes, authoritative):
 *   - navy #151a3d, ink #3d4059, muted #656a9e, cream #F9F8F5, border #E5E2DB,
 *     teal #1a9b85; Cormorant Garamond headlines, Inter body; no italics anywhere;
 *   - no "Prepared for", no client names, no "Confidential", no "retained",
 *     no internal platform names, no fees or prices, US English, US dates,
 *     no em or en dashes used as dashes;
 *   - public information only; every fact dated and sourced; a verification
 *     stamp; programs whose rights are not verified are marked
 *     "Preliminary: rights not yet verified";
 *   - explicit page-break controls (cards, rows and sections never split; table
 *     headers repeat; running header and footer through thead/tfoot).
 *
 * Pure: views in, HTML string out. Fonts and the logo are embedded so the
 * serverless renderer needs no network.
 */

import { getEmbeddedFontStyles } from '@/lib/report/fonts';
import { logoFullColor } from '@/lib/report/logo';
import { territoryName } from './territories';
import { noDashes, usDate, usMonth, type BuyerAssetView } from './buyer-view';

export const PRELIMINARY_LABEL = 'Preliminary: rights not yet verified';
export const ENGINE_NAME = "Ambrosia's search and evaluation engine";
const CONTACT = 'info@ambrosiaventures.co';
const FIRM_LINE = '<b>Ambrosia Ventures LLC</b> · Detroit · New York · ambrosiaventures.co';

export interface RenderOptions {
  asOf: string;
  buyerTerritory: string;
  anonymize?: boolean;
  /** Internal preview: unverified programs present; stamp every page. */
  preview?: boolean;
}

export interface ShortlistRenderOptions extends RenderOptions {
  title?: string | null;
  /** Plain criteria lines, e.g. "Oncology or immunology", "Phase 2 to Phase 3". */
  criteria: string[];
  /** Programs left out because their rights are not verified yet (export guard). */
  withheld?: number;
}

function esc(v: unknown): string {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
const t = (s: string) => esc(noDashes(s));

function styles(): string {
  return `
${getEmbeddedFontStyles()}
*{margin:0;padding:0;box-sizing:border-box}
@page{size:letter;margin:0}
html,body{background:#F9F8F5}
body{font-family:'Inter',sans-serif;color:#3d4059;font-style:normal;-webkit-print-color-adjust:exact;print-color-adjust:exact;font-size:10px;line-height:1.5}
em,i,cite{font-style:normal}
a{color:#137a69;text-decoration:none}
table.doc{width:100%;border-collapse:collapse}
table.doc>thead>tr>td,table.doc>tfoot>tr>td,table.doc>tbody>tr>td{padding:0}
.head{padding:26px 56px 12px;display:flex;justify-content:space-between;align-items:center;border-bottom:3px solid #151a3d}
.head .meta{text-align:right;font-size:8px;line-height:1.6;color:#656a9e;letter-spacing:.03em}
.head .meta b{color:#151a3d;font-weight:600}
.head img{display:block}
.gap{height:14px}
.foot{margin:12px 56px 0;border-top:1px solid #E5E2DB;padding:8px 0 18px;display:flex;justify-content:space-between;font-size:7.4px;color:#8E8EA0;letter-spacing:.03em}
.foot b{color:#151a3d;font-weight:600}
.content{padding:2px 56px 0}
.kicker{font-size:8px;font-weight:600;letter-spacing:.18em;text-transform:uppercase;color:#1a9b85;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.stamp{display:inline-block;font-size:7.2px;font-weight:700;letter-spacing:.13em;text-transform:uppercase;padding:3px 8px;border-radius:2px}
.stamp.ok{background:#1a9b85;color:#fff}
.stamp.pre{background:#FDF3E1;color:#8a5a00;border:1px solid #E8C98A}
.preview{margin:0 56px 12px;padding:7px 12px;border:1px solid #E8C98A;background:#FDF3E1;color:#8a5a00;font-size:8.4px;font-weight:600;letter-spacing:.02em}
h1{font-family:'Cormorant Garamond',Georgia,serif;font-weight:700;font-size:27px;line-height:1.14;color:#151a3d;margin-top:6px}
.sub{font-size:10.4px;color:#656a9e;margin-top:4px}
.lede{font-size:10.4px;line-height:1.62;margin-top:10px;color:#3d4059}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:14px 0 4px}
.card{background:#fff;border:1px solid #E5E2DB;border-top:3px solid #1a9b85;padding:9px 11px;break-inside:avoid;page-break-inside:avoid}
.card .n{font-family:'Cormorant Garamond',Georgia,serif;font-size:19px;font-weight:700;color:#151a3d;line-height:1.1}
.card .l{font-size:7.8px;color:#656a9e;margin-top:3px;line-height:1.4}
h2{font-family:'Cormorant Garamond',Georgia,serif;font-weight:700;font-size:16px;color:#151a3d;margin:16px 0 6px;display:flex;gap:10px;align-items:baseline;break-after:avoid;page-break-after:avoid}
h2 .no{font-family:'Inter',sans-serif;font-size:8px;font-weight:600;letter-spacing:.14em;color:#1a9b85}
table.t{width:100%;border-collapse:collapse;font-size:8.8px;table-layout:fixed;background:#fff}
table.t thead{display:table-header-group}
table.t th{text-align:left;font-size:6.9px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:#656a9e;padding:5px 8px;border-bottom:1.5px solid #151a3d;background:#F9F8F5}
table.t td{padding:5px 8px;border-bottom:1px solid #E5E2DB;vertical-align:top;line-height:1.45;color:#3d4059}
table.t td b{color:#151a3d;font-weight:600}
table.t tr{break-inside:avoid;page-break-inside:avoid}
td.k{font-size:7px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:#656a9e;width:110px}
.ref{font-size:7px;color:#1a9b85;font-weight:600;vertical-align:super;margin-left:1px}
.date{color:#8E8EA0;font-size:7.6px}
.r-open{color:#137a69;font-weight:600}
.r-held{color:#151a3d;font-weight:600}
.r-unknown{color:#8a5a00}
ul.m{margin:2px 0 0 14px}
ul.m li{font-size:9.2px;line-height:1.55;margin-bottom:3px;break-inside:avoid}
.prog{background:#fff;border:1px solid #E5E2DB;margin:12px 0 0;break-inside:avoid;page-break-inside:avoid}
.prog .ph{background:#151a3d;color:#fff;padding:8px 12px;display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
.prog .ph .k{font-size:6.6px;font-weight:600;letter-spacing:.16em;text-transform:uppercase;color:#86CBB8}
.prog .ph .h{font-family:'Cormorant Garamond',Georgia,serif;font-size:15px;font-weight:700;line-height:1.15;margin-top:2px}
.prog .ph .o{font-size:8.2px;color:#C9CCE6;margin-top:2px}
.prog .body{display:grid;grid-template-columns:1.15fr 1fr;gap:12px;padding:9px 12px 10px}
.prog .body h4{font-size:6.8px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:#656a9e;margin:0 0 4px}
.prog table.t{font-size:8.2px}
.prog table.t td{padding:3px 6px}
.src{font-size:7.2px;color:#8E8EA0;line-height:1.5;margin-top:6px}
.src b{color:#656a9e;font-weight:600}
.src a{color:#656a9e}
.sources{margin-top:14px;break-inside:avoid;page-break-inside:avoid}
.sources ol{margin:4px 0 0 16px}
.sources li{font-size:7.4px;line-height:1.5;color:#656a9e;word-break:break-all;break-inside:avoid}
.note{margin-top:14px;padding:10px 12px;border-left:2px solid #1a9b85;background:#fff;font-size:8.6px;line-height:1.6;break-inside:avoid;page-break-inside:avoid}
.note b{color:#151a3d}
.pb{break-before:page;page-break-before:always}
.sp-bot{height:6mm}
`;
}

function header(): string {
  // As an image, not inline SVG: gradient ids do not resolve in the repeated header on later pages.
  const logo = `<img width="150" alt="Ambrosia Ventures" src="data:image/svg+xml;base64,${Buffer.from(logoFullColor(150)).toString('base64')}">`;
  return `<thead><tr><td><div class="head">${logo}<div class="meta">${FIRM_LINE}<br>${CONTACT}</div></div><div class="gap"></div></td></tr></thead>`;
}

function footer(opts: RenderOptions): string {
  const left = opts.preview ? 'Preview with unverified programs. Not for distribution.' : `Public information as of ${usDate(opts.asOf)}`;
  return `<tfoot><tr><td><div class="foot"><span>${esc(left)}</span><span>${FIRM_LINE}</span></div><div class="sp-bot"></div></td></tr></tfoot>`;
}

function stamp(v: BuyerAssetView): string {
  if (v.verification.status === 'verified' && v.verification.verified_at) {
    return `<span class="stamp ok">Rights verified ${esc(usDate(v.verification.verified_at))}</span>`;
  }
  return `<span class="stamp pre">${esc(PRELIMINARY_LABEL)}</span>`;
}

function ref(n: number | null): string {
  return n == null ? '' : `<span class="ref">[${n}]</span>`;
}

function rightsTable(v: BuyerAssetView): string {
  const rows = v.rights.map(r => `<tr><td><b>${esc(r.name)}</b></td><td class="r-${r.state}">${t(r.label)}${ref(r.source)}</td></tr>`).join('');
  return `<table class="t"><thead><tr><th style="width:38%">Territory</th><th>Rights</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function factsTable(v: BuyerAssetView): string {
  const rows = v.facts.map(f => `<tr><td class="k">${esc(f.label)}</td><td>${t(f.value)}${ref(f.source)}${f.date ? ` <span class="date">${esc(usMonth(f.date))}</span>` : ''}</td></tr>`).join('');
  return `<table class="t"><tbody>${rows}</tbody></table>`;
}

function sourceList(v: BuyerAssetView, anonymize: boolean): string {
  if (!v.sources.length) return '';
  const items = v.sources.map(s => anonymize
    ? `<li>${esc(publicSourceKind(s.url))}${s.date ? `, ${esc(usDate(s.date))}` : ''}</li>`
    : `<li>${t(s.title)}${s.date ? `, ${esc(usDate(s.date))}` : ''}. <a href="${esc(s.url)}">${esc(s.url)}</a></li>`).join('');
  const tail = anonymize ? '<p class="src">Names and links are withheld because we approach owners only on a client\'s behalf, and never circulate their programs.</p>' : '';
  return `<div class="sources"><div class="src"><b>Sources</b></div><ol>${items}</ol>${tail}</div>`;
}

/** Generic source label for anonymized output (no names, no links). */
export function publicSourceKind(url: string): string {
  if (/clinicaltrials\.gov/i.test(url)) return 'ClinicalTrials.gov registry record';
  if (/sec\.gov/i.test(url)) return 'SEC filing';
  if (/hkexnews|hkex/i.test(url)) return 'Hong Kong Exchange filing';
  if (/prnewswire|businesswire|globenewswire/i.test(url)) return 'Company press release';
  return 'Public company or regulator source';
}

function momentumList(v: BuyerAssetView): string {
  if (!v.momentum.length && !v.deals.length) return '';
  const m = v.momentum.map(x => `<li>${t(x.text)}${ref(x.source)}</li>`).join('');
  const d = v.deals.map(x => `<li>${t(x.text)}${ref(x.source)}${x.date ? ` <span class="date">${esc(usMonth(x.date))}</span>` : ''}</li>`).join('');
  return `${m ? `<h4>Track record and timing</h4><ul class="m">${m}</ul>` : ''}${d ? `<h4 style="margin-top:6px">Recorded transactions</h4><ul class="m">${d}</ul>` : ''}`;
}

function doc(title: string, body: string, opts: RenderOptions): string {
  const banner = opts.preview ? `<div class="preview">Preview: includes programs whose territory rights are not yet verified. Do not send.</div>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${styles()}</style></head><body>
<table class="doc">${header()}${footer(opts)}<tbody><tr><td>${banner}<div class="content">${body}</div></td></tr></tbody></table>
</body></html>`;
}

/** One-page program brief. */
export function renderAssetBriefHtml(v: BuyerAssetView, opts: RenderOptions): string {
  const where = territoryName(opts.buyerTerritory);
  const buyerRow = v.rights.find(r => r.territory === opts.buyerTerritory.toUpperCase());
  const cards = [
    { n: v.stage, l: 'Development stage' },
    { n: v.area || 'Not classified', l: 'Therapeutic area' },
    { n: buyerRow ? (buyerRow.state === 'open' && buyerRow.verified ? 'Available' : buyerRow.state === 'held' ? 'Licensed' : 'To confirm') : 'To confirm', l: `${where} rights` },
    { n: v.verification.status === 'verified' ? usMonth(v.verification.verified_at) : 'Pending', l: 'Rights verification' },
  ].map(c => `<div class="card"><div class="n">${t(c.n)}</div><div class="l">${t(c.l)}</div></div>`).join('');
  const momentum = momentumList(v);
  const body = `
<div class="kicker"><span>Program brief · Public information only</span>${stamp(v)}</div>
<h1>${t(v.title)}</h1>
<div class="sub">${t(v.owner_line)}</div>
<div class="cards">${cards}</div>
<h2><span class="no">01</span>The program</h2>
${factsTable(v)}
<h2><span class="no">02</span>Rights by territory</h2>
${rightsTable(v)}
${momentum ? `<h2><span class="no">03</span>Timing</h2><div>${momentum}</div>` : ''}
${sourceList(v, !!opts.anonymize)}
<div class="note">${noteText(v.verification.status === 'verified', opts.asOf)}</div>`;
  return doc(`${noDashes(v.title)} · Program brief`, body, opts);
}

function noteText(verified: boolean, asOf: string): string {
  const base = `Prepared by Ambrosia Ventures from public sources as of ${esc(usDate(asOf))}, using ${esc(ENGINE_NAME)}. Each fact carries its source and date.`;
  return verified
    ? `${base} Territory rights were checked by our team against the cited sources on the verification date shown, and are confirmed with the owner before any approach.`
    : `${base} <b>${esc(PRELIMINARY_LABEL)}.</b> We confirm ownership, approval status and territory rights against primary sources, then with the owner, before any approach.`;
}

/** Shortlist product view: summary table, then one card per program. */
export function renderShortlistHtml(views: BuyerAssetView[], opts: ShortlistRenderOptions): string {
  const where = territoryName(opts.buyerTerritory);
  const verified = views.filter(v => v.verification.status === 'verified').length;
  const heading = opts.title?.trim() || defaultShortlistTitle(views.length, where, verified === views.length && views.length > 0);
  const cards = [
    { n: String(views.length), l: `programs that fit the brief, as of ${usDate(opts.asOf)}` },
    { n: `${verified} of ${views.length}`, l: `with ${where} rights verified against public sources` },
    { n: String(new Set(views.map(v => v.owner_line.split(/[(,]/).pop()?.replace(')', '').trim())).size), l: 'owner regions represented' },
    { n: String(views.filter(v => v.momentum.length > 0).length), l: 'with a regional license or dated catalyst on record' },
  ].map(c => `<div class="card"><div class="n">${t(c.n)}</div><div class="l">${t(c.l)}</div></div>`).join('');

  const summary = views.map((v, i) => {
    const r = v.rights.find(x => x.territory === opts.buyerTerritory.toUpperCase());
    const status = v.verification.status === 'verified' ? `Verified ${usMonth(v.verification.verified_at)}` : 'Preliminary';
    return `<tr><td>${i + 1}</td><td><b>${t(v.title)}</b><br><span class="date">${t(v.owner_line)}</span></td><td>${t(v.stage)}</td><td>${t(v.facts.find(f => f.label === 'Indication')?.value ?? v.area)}</td><td class="r-${r?.state ?? 'unknown'}">${t(r?.label ?? 'To be confirmed with the owner')}</td><td>${esc(status)}</td></tr>`;
  }).join('');

  const progCards = views.map((v, i) => `
<div class="prog">
  <div class="ph"><div><div class="k">${esc(String(i + 1).padStart(2, '0'))} · ${t(v.area || 'Program')}</div><div class="h">${t(v.title)}</div><div class="o">${t(v.owner_line)} · ${t(v.stage)}</div></div><div>${stamp(v)}</div></div>
  <div class="body">
    <div>${v.facts.length ? `<h4>The program</h4>${factsTable(v)}` : ''}${momentumList(v) ? `<div style="margin-top:6px">${momentumList(v)}</div>` : ''}</div>
    <div><h4>Rights by territory</h4>${rightsTable(v)}${sourceList(v, !!opts.anonymize)}</div>
  </div>
</div>`).join('');

  const criteria = opts.criteria.length ? `<ul class="m">${opts.criteria.map(c => `<li>${t(c)}</li>`).join('')}</ul>` : '';
  const withheld = opts.withheld && !opts.preview
    ? `<p class="lede">${opts.withheld} further program${opts.withheld > 1 ? 's' : ''} met the brief and ${opts.withheld > 1 ? 'are' : 'is'} being verified; we add ${opts.withheld > 1 ? 'them' : 'it'} once ownership and ${esc(where)} rights are confirmed.</p>`
    : '';
  const body = `
<div class="kicker"><span>Shortlist · ${esc(where)} rights · Public information only</span></div>
<h1>${t(heading)}</h1>
<p class="lede">We screened the programs in ${esc(ENGINE_NAME)} against the brief below and kept programs whose owner is likely to license ${esc(where)} on its own. Each program shows its development stage, who holds which territory on record, and the owner's licensing history, with a dated source for every fact.</p>
${criteria}
${withheld}
<div class="cards">${cards}</div>
<h2><span class="no">01</span>At a glance</h2>
<table class="t"><thead><tr><th style="width:5%">#</th><th style="width:31%">Program</th><th style="width:13%">Stage</th><th style="width:19%">Indication</th><th style="width:19%">${esc(where)} rights</th><th style="width:13%">Verification</th></tr></thead><tbody>${summary}</tbody></table>
<div class="note">${noteText(verified === views.length && views.length > 0, opts.asOf)}</div>
<div class="pb"></div>
<h2><span class="no">02</span>The programs</h2>
${progCards}`;
  return doc(`${noDashes(heading)} · Shortlist`, body, opts);
}

export function defaultShortlistTitle(n: number, where: string, allVerified: boolean): string {
  const word = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'][n] ?? String(n);
  return `${word} Program${n === 1 ? '' : 's'} with ${where} Rights ${allVerified ? 'Open' : 'to Confirm'}`;
}

/** Phrases a buyer-facing document must never contain (tests and the export route check). */
export const BANNED_BUYER_PHRASES: RegExp[] = [
  /prepared for/i, /confidential/i, /\bretain(ed|er)\b/i, /solidus/i, /terrain/i, /programme/i, /licence/i,
  /[—–]/, /\$\s?\d[\d,.]*\s?(k|m|million)?\s*(fee|retainer|per month)/i, /\bfees?\b/i, /<i>|<em>|font-style:\s*italic/i,
];

export function bannedPhrasesIn(html: string): string[] {
  // The embedded font CSS and logo are ours; check the visible document only.
  const body = html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '');
  return BANNED_BUYER_PHRASES.filter(re => re.test(body)).map(re => re.source);
}
