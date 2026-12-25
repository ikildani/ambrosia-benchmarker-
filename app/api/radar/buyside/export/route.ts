/**
 * Buyer-facing exports (migration 220). Admin only.
 *
 * GET ?kind=asset&asset_id=UUID&territory=JP[&anonymize=1][&format=pdf|html]
 *     One-page program brief. An unverified program renders, stamped
 *     "Preliminary: rights not yet verified".
 * GET ?kind=shortlist&id=UUID[&include_unverified=1][&anonymize=1][&format=pdf|html][&title=...]
 *     Shortlist product view. By default only programs with a current verification
 *     (exportableItems); include_unverified=1 is an internal preview, stamped on every page.
 *
 * Every render is checked against the house banned-phrase list before it leaves.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { isUuid } from '@/app/api/radar/_lib/radar-api';
import { activeTeamId } from '@/app/api/radar/_lib/team';
import { criteriaLines, requireAdminUser } from '@/app/api/radar/_lib/buyside';
import { renderPDFBuffer } from '@/lib/report/server-renderer';
import { loadBuyerViews } from '@/lib/radar/buyside/buyer-view-loader';
import { documentDate } from '@/lib/radar/buyside/buyer-view';
import { bannedPhrasesIn, renderAssetBriefHtml, renderShortlistHtml } from '@/lib/radar/buyside/buyer-html';
import { fetchCurrentVerifications } from '@/lib/radar/buyside/loader';
import { exportableItems, DEFAULT_PROFILE, type BuyerProfile, type ItemStatus } from '@/lib/radar/buyside/shortlist';
import { isTerritoryCode } from '@/lib/radar/buyside/territories';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function slugify(s: string): string {
  return s.replace(/[^a-zA-Z0-9-_]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 60) || 'export';
}

async function respond(html: string, format: string, filename: string): Promise<NextResponse> {
  const banned = bannedPhrasesIn(html);
  if (banned.length) {
    console.error('[buyside/export] banned phrases in render:', banned);
    return NextResponse.json({ error: 'Render failed the house-style check', banned }, { status: 500 });
  }
  if (format === 'html') {
    return new NextResponse(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  const pdf = await renderPDFBuffer(html, { format: 'Letter' });
  return new NextResponse(new Uint8Array(pdf), {
    headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${filename}.pdf"`, 'Cache-Control': 'no-store' },
  });
}

export async function GET(request: NextRequest) {
  const gate = await requireAdminUser(request);
  if (gate instanceof NextResponse) return gate;
  const p = request.nextUrl.searchParams;
  const format = p.get('format') === 'html' ? 'html' : 'pdf';
  const anonymize = p.get('anonymize') === '1';
  const asOf = documentDate();
  const supabase = createServiceClient();

  try {
    if (p.get('kind') === 'asset') {
      const assetId = p.get('asset_id');
      const territory = (p.get('territory') ?? '').toUpperCase();
      if (!isUuid(assetId) || !isTerritoryCode(territory)) return NextResponse.json({ error: 'asset_id and territory required' }, { status: 400 });
      const [view] = await loadBuyerViews(supabase, [assetId], { buyerTerritory: territory, anonymize, asOf });
      if (!view) return NextResponse.json({ error: 'Asset not found' }, { status: 404 });
      const html = renderAssetBriefHtml(view, { asOf, buyerTerritory: territory, anonymize });
      return respond(html, format, `program-brief-${slugify(view.title)}-${territory.toLowerCase()}`);
    }

    if (p.get('kind') === 'shortlist') {
      const id = p.get('id');
      if (!isUuid(id)) return NextResponse.json({ error: 'id required' }, { status: 400 });
      const { data: list } = await supabase.from('radar_buyer_shortlists').select('*').eq('id', id).maybeSingle();
      if (!list) return NextResponse.json({ error: 'Not found' }, { status: 404 });
      if (list.user_id !== gate.id) {
        const team = await activeTeamId(supabase, gate.id);
        if (!team || list.team_id !== team) return NextResponse.json({ error: 'Not found' }, { status: 404 });
      }
      const profile = { ...DEFAULT_PROFILE, ...(list.buyer_profile as Partial<BuyerProfile>) } as BuyerProfile;
      const { data: items } = await supabase.from('radar_buyer_shortlist_items').select('asset_id, program_key, status, rank').eq('shortlist_id', id).order('rank', { ascending: true });
      const rows = ((items ?? []) as { asset_id: string | null; program_key: string; status: ItemStatus }[]).filter(r => r.asset_id);
      const verifs = await fetchCurrentVerifications(supabase, rows.map(r => r.program_key));
      const guarded = exportableItems(
        rows.map(r => ({ ...r, verification: { status: verifs.get(r.program_key)?.effective_status ?? 'unverified' as const } })),
        { includeUnverified: p.get('include_unverified') === '1' },
      );
      if (!guarded.items.length) {
        return NextResponse.json({ error: 'No verified programs on this shortlist yet. Verify programs for client use, or export an internal preview with include_unverified=1.', withheld: guarded.withheld }, { status: 409 });
      }
      const views = await loadBuyerViews(supabase, guarded.items.map(i => i.asset_id as string), { buyerTerritory: profile.territory, anonymize, asOf });
      const html = renderShortlistHtml(views, {
        asOf, buyerTerritory: profile.territory, anonymize, preview: guarded.preview,
        title: p.get('title'), criteria: criteriaLines(profile), withheld: guarded.withheld,
      });
      return respond(html, format, `shortlist-${slugify(String(list.name))}${guarded.preview ? '-preview' : ''}`);
    }
    return NextResponse.json({ error: 'kind must be asset or shortlist' }, { status: 400 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[buyside/export]', message);
    return NextResponse.json({ error: 'Export failed', detail: message }, { status: 500 });
  }
}
