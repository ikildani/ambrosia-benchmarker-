/**
 * Buyer shortlists (migration 220). Admin only.
 *
 * GET                                   -> the caller's and their team's shortlists with item counts by status
 * POST { action: 'preview', profile | mandate_id + territory }  -> ranked list, not saved
 * POST { action: 'save', name, profile | mandate_id + territory, asset_ids? }
 *      -> saves the list (or only the chosen asset_ids from it) with status
 *         'verified' for programs with a current verification, else 'candidate'
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createServiceClient } from '@/lib/supabase/server';
import { uuidSchema } from '@/app/api/radar/_lib/radar-api';
import { activeTeamId } from '@/app/api/radar/_lib/team';
import { buyerProfileSchema, profileFromMandate, requireAdminUser } from '@/app/api/radar/_lib/buyside';
import { buildShortlistForProfile } from '@/lib/radar/buyside/loader';
import { isTerritoryCode } from '@/lib/radar/buyside/territories';
import type { BuyerProfile } from '@/lib/radar/buyside/shortlist';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const source = z.union([
  z.object({ profile: buyerProfileSchema }),
  z.object({ mandate_id: uuidSchema, territory: z.string().refine(isTerritoryCode), limit: z.number().int().min(1).max(100).optional() }),
]);
const postSchema = z.intersection(
  z.object({ action: z.enum(['preview', 'save']), name: z.string().min(1).max(160).optional(), asset_ids: z.array(uuidSchema).max(100).optional() }),
  source,
);

export async function GET(request: NextRequest) {
  const gate = await requireAdminUser(request);
  if (gate instanceof NextResponse) return gate;
  const supabase = createServiceClient();
  const teamId = await activeTeamId(supabase, gate.id);
  let q = supabase.from('radar_buyer_shortlists').select('id, name, mandate_id, buyer_profile, created_at, updated_at, archived_at, user_id, team_id').is('archived_at', null).order('updated_at', { ascending: false }).limit(100);
  q = teamId ? q.or(`user_id.eq.${gate.id},team_id.eq.${teamId}`) : q.eq('user_id', gate.id);
  const { data, error } = await q;
  if (error) return NextResponse.json({ error: 'Could not load shortlists', detail: error.message }, { status: 500 });
  const ids = (data ?? []).map(s => s.id as string);
  const counts: Record<string, Record<string, number>> = {};
  if (ids.length) {
    const { data: items } = await supabase.from('radar_buyer_shortlist_items').select('shortlist_id, status').in('shortlist_id', ids);
    for (const it of (items ?? []) as { shortlist_id: string; status: string }[]) {
      counts[it.shortlist_id] ??= {};
      counts[it.shortlist_id][it.status] = (counts[it.shortlist_id][it.status] ?? 0) + 1;
    }
  }
  return NextResponse.json({ shortlists: (data ?? []).map(s => ({ ...s, counts: counts[s.id as string] ?? {} })) }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest) {
  const gate = await requireAdminUser(request);
  if (gate instanceof NextResponse) return gate;
  let body: z.infer<typeof postSchema>;
  try {
    body = postSchema.parse(await request.json());
  } catch (err) {
    return NextResponse.json({ error: 'Invalid request', detail: err instanceof z.ZodError ? err.issues.slice(0, 5) : String(err) }, { status: 400 });
  }
  const supabase = createServiceClient();

  let profile: BuyerProfile;
  let mandateId: string | null = null;
  if ('profile' in body) {
    profile = body.profile as BuyerProfile;
  } else {
    const { data: m } = await supabase.from('radar_user_mandates').select('*').eq('id', body.mandate_id).maybeSingle();
    if (!m) return NextResponse.json({ error: 'Mandate not found' }, { status: 404 });
    mandateId = body.mandate_id;
    profile = profileFromMandate(m as Record<string, unknown>, body.territory, body.limit ? { limit: body.limit } : {});
  }

  const built = await buildShortlistForProfile(supabase, profile);
  if (body.action === 'preview') {
    return NextResponse.json({ profile, items: built.items, excluded_count: built.excluded.length, excluded_reasons: tally(built.excluded.map(e => e.reason)) }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const chosen = body.asset_ids?.length ? built.items.filter(i => body.asset_ids!.includes(i.asset_id)) : built.items;
  const { data: list, error } = await supabase.from('radar_buyer_shortlists').insert({
    user_id: gate.id,
    team_id: await activeTeamId(supabase, gate.id),
    name: body.name ?? `${profile.territory} shortlist ${new Date().toISOString().slice(0, 10)}`,
    mandate_id: mandateId,
    buyer_profile: profile,
  }).select('id').single();
  if (error || !list) return NextResponse.json({ error: 'Could not save the shortlist', detail: error?.message }, { status: 500 });

  if (chosen.length) {
    const rows = chosen.map((c, i) => ({
      shortlist_id: list.id,
      program_key: c.program_key,
      asset_id: c.asset_id,
      rank: i + 1,
      status: c.verification.status === 'verified' ? 'verified' : 'candidate',
      verification_id: c.verification.status === 'verified' ? c.verification.id : null,
      match_reasons: c.match_reasons,
      snapshot: { rank_score: c.rank_score, flags: c.flags, rights: c.rights, readiness: c.readiness, terms: c.terms, built_at: new Date().toISOString() },
      added_by: gate.id,
    }));
    const { error: itemErr } = await supabase.from('radar_buyer_shortlist_items').insert(rows);
    if (itemErr) return NextResponse.json({ error: 'Saved the list but not its programs', detail: itemErr.message, id: list.id }, { status: 500 });
  }
  return NextResponse.json({ success: true, id: list.id, items: chosen.length });
}

function tally(xs: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return out;
}
