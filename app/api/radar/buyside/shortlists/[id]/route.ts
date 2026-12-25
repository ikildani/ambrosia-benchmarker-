/**
 * One buyer shortlist (migration 220). Admin only.
 *
 * GET                                   -> list + items, each with its live verification status
 * PATCH { item_id, status, reason? }    -> move an item through candidate -> verified -> sent ->
 *                                          interested | pass (or dropped); 'verified' and 'sent'
 *                                          need a current verification; 'pass' needs a reason
 * PATCH { archive: true }               -> archive the list
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createServiceClient } from '@/lib/supabase/server';
import { isUuid, uuidSchema } from '@/app/api/radar/_lib/radar-api';
import { activeTeamId } from '@/app/api/radar/_lib/team';
import { requireAdminUser } from '@/app/api/radar/_lib/buyside';
import { fetchCurrentVerifications } from '@/lib/radar/buyside/loader';
import { transitionError, type ItemStatus } from '@/lib/radar/buyside/shortlist';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

const patchSchema = z.union([
  z.object({ item_id: uuidSchema, status: z.enum(['candidate', 'verified', 'sent', 'interested', 'pass', 'dropped']), reason: z.string().max(1000).nullable().optional() }),
  z.object({ archive: z.literal(true) }),
]);

async function loadList(supabase: ReturnType<typeof createServiceClient>, id: string, userId: string) {
  const { data } = await supabase.from('radar_buyer_shortlists').select('*').eq('id', id).maybeSingle();
  if (!data) return null;
  if (data.user_id !== userId) {
    const team = await activeTeamId(supabase, userId);
    if (!team || data.team_id !== team) return null;
  }
  return data as Record<string, unknown>;
}

export async function GET(request: NextRequest, ctx: Ctx) {
  const gate = await requireAdminUser(request);
  if (gate instanceof NextResponse) return gate;
  const { id } = await ctx.params;
  if (!isUuid(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const supabase = createServiceClient();
  const list = await loadList(supabase, id, gate.id);
  if (!list) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const { data: items } = await supabase.from('radar_buyer_shortlist_items').select('*').eq('shortlist_id', id).order('rank', { ascending: true });
  const rows = (items ?? []) as Record<string, unknown>[];
  const assetIds = rows.map(r => r.asset_id as string).filter(Boolean);
  const [verifs, assets] = await Promise.all([
    fetchCurrentVerifications(supabase, rows.map(r => String(r.program_key))),
    assetIds.length
      ? supabase.from('clinical_assets').select('id, asset_name, display_name, program_name, company_name, phase, therapeutic_area, indication_specific, modality, originator_region').in('id', assetIds)
      : Promise.resolve({ data: [] as Record<string, unknown>[] }),
  ]);
  const assetById = new Map(((assets.data ?? []) as Record<string, unknown>[]).map(a => [String(a.id), a]));
  return NextResponse.json({
    shortlist: list,
    items: rows.map(r => {
      const v = verifs.get(String(r.program_key));
      return { ...r, asset: assetById.get(String(r.asset_id)) ?? null, verification: { status: v?.effective_status ?? 'unverified', verified_at: v?.verified_at ?? null, expires_at: v?.expires_at ?? null, reason: v?.effective_stale_reason ?? null } };
    }),
  }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function PATCH(request: NextRequest, ctx: Ctx) {
  const gate = await requireAdminUser(request);
  if (gate instanceof NextResponse) return gate;
  const { id } = await ctx.params;
  if (!isUuid(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  let body: z.infer<typeof patchSchema>;
  try {
    body = patchSchema.parse(await request.json());
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const supabase = createServiceClient();
  const list = await loadList(supabase, id, gate.id);
  if (!list) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  if ('archive' in body) {
    await supabase.from('radar_buyer_shortlists').update({ archived_at: new Date().toISOString() }).eq('id', id);
    return NextResponse.json({ success: true });
  }

  const { data: item } = await supabase.from('radar_buyer_shortlist_items').select('*').eq('id', body.item_id).eq('shortlist_id', id).maybeSingle();
  if (!item) return NextResponse.json({ error: 'Item not found' }, { status: 404 });
  const v = (await fetchCurrentVerifications(supabase, [String(item.program_key)])).get(String(item.program_key));
  const err = transitionError({ from: item.status as ItemStatus, to: body.status, verification: v?.effective_status ?? 'unverified', reason: body.reason ?? null });
  if (err) return NextResponse.json({ error: err }, { status: 422 });

  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { status: body.status };
  if (body.status === 'sent') { patch.sent_at = item.sent_at ?? now; patch.verification_id = v?.id ?? null; }
  if (body.status === 'interested' || body.status === 'pass') { patch.feedback_at = now; patch.feedback_reason = body.reason ?? null; }
  if (body.status === 'verified') patch.verification_id = v?.id ?? null;
  const { error } = await supabase.from('radar_buyer_shortlist_items').update(patch).eq('id', body.item_id).eq('shortlist_id', id);
  if (error) return NextResponse.json({ error: 'Could not update', detail: error.message }, { status: 500 });
  return NextResponse.json({ success: true, status: body.status });
}
