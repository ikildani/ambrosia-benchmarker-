/**
 * Client-ready verification (migration 220). Admin only, signed-in person.
 *
 * GET  ?program_keys=k1,k2      -> { admin, items: { [program_key]: { status, verified_at, expires_at, reason } } }
 *                                  Non-admins get { admin: false, items: {} } (200) so the
 *                                  feed badge can ask without a console error.
 * GET  ?asset_id=UUID           -> current verification + history for the asset's program
 * POST { asset_id, status: 'verified'|'rejected', ... }
 *      'verified' is refused (422, with the missing items) unless the owner, the approval
 *      status and every confirmed territory cite at least one evidence item with a
 *      fetchable URL (or a deal record) and a quote. The database CHECK enforces the same.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createServiceClient } from '@/lib/supabase/server';
import { isUuid, uuidSchema } from '@/app/api/radar/_lib/radar-api';
import { activeTeamId } from '@/app/api/radar/_lib/team';
import { isAdminRequest, requireAdminUser } from '@/app/api/radar/_lib/buyside';
import { checkVerifiable, expiresAt, EVIDENCE_KINDS, type VerificationDraft } from '@/lib/radar/buyside/verification';
import { fetchCurrentVerifications } from '@/lib/radar/buyside/loader';
import { isTerritoryCode } from '@/lib/radar/buyside/territories';

export const dynamic = 'force-dynamic';

const territory = z.string().refine(isTerritoryCode, 'Unknown territory code').transform(s => s.toUpperCase());

const evidenceSchema = z.object({
  url: z.string().max(2000).nullable().optional(),
  deal_id: uuidSchema.nullable().optional(),
  kind: z.enum(EVIDENCE_KINDS),
  accessed_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  quote: z.string().max(2000),
  supports: z.array(z.string().regex(/^(owner|approval|territory:[A-Za-z]+)$/)).max(20),
  title: z.string().max(200).nullable().optional(),
});

const postSchema = z.object({
  asset_id: uuidSchema,
  status: z.enum(['verified', 'rejected']),
  owner_confirmed: z.string().max(200).nullable().default(null),
  owner_note: z.string().max(1000).nullable().optional(),
  approval_status: z.enum(['pipeline', 'approved', 'approved_some']).nullable().default(null),
  approved_in: z.array(territory).max(20).default([]),
  territories_confirmed_open: z.array(territory).max(20).default([]),
  territories_confirmed_held: z.array(z.object({ territory, holder: z.string().max(200), note: z.string().max(500).nullable().optional() })).max(20).default([]),
  evidence: z.array(evidenceSchema).max(40).default([]),
  notes: z.string().max(4000).nullable().optional(),
  ttl_days: z.number().int().min(7).max(180).default(90),
});

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const supabase = createServiceClient();

  const keysParam = params.get('program_keys');
  if (keysParam !== null) {
    if (!(await isAdminRequest(request))) return NextResponse.json({ admin: false, items: {} }, { headers: { 'Cache-Control': 'no-store' } });
    const keys = keysParam.split(',').map(k => k.trim()).filter(k => /^[A-Za-z0-9:_-]{1,120}$/.test(k)).slice(0, 200);
    const map = await fetchCurrentVerifications(supabase, keys);
    const items = Object.fromEntries([...map.entries()].map(([k, v]) => [k, { status: v.effective_status, verified_at: v.verified_at, expires_at: v.expires_at, reason: v.effective_stale_reason }]));
    return NextResponse.json({ admin: true, items }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const gate = await requireAdminUser(request);
  if (gate instanceof NextResponse) return gate;
  const assetId = params.get('asset_id');
  if (!isUuid(assetId)) return NextResponse.json({ error: 'asset_id required' }, { status: 400 });
  const { data: asset } = await supabase.from('clinical_assets').select('id, program_key').eq('id', assetId).maybeSingle();
  if (!asset) return NextResponse.json({ error: 'Asset not found' }, { status: 404 });
  const programKey = String(asset.program_key ?? `a:${asset.id}`);
  const [current, history] = await Promise.all([
    fetchCurrentVerifications(supabase, [programKey]),
    supabase.from('radar_asset_verifications')
      .select('id, status, verified_at, expires_at, verified_by, owner_confirmed, approval_status, territories_confirmed_open, notes, created_at')
      .eq('program_key', programKey).order('created_at', { ascending: false }).limit(20),
  ]);
  return NextResponse.json({
    program_key: programKey,
    current: current.get(programKey) ?? null,
    history: history.data ?? [],
    migration_applied: !history.error,
  }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest) {
  const gate = await requireAdminUser(request);
  if (gate instanceof NextResponse) return gate;
  const user = gate;

  let body: z.infer<typeof postSchema>;
  try {
    body = postSchema.parse(await request.json());
  } catch (err) {
    return NextResponse.json({ error: 'Invalid request', detail: err instanceof z.ZodError ? err.issues.slice(0, 5) : String(err) }, { status: 400 });
  }

  const draft: VerificationDraft = {
    owner_confirmed: body.owner_confirmed,
    owner_note: body.owner_note ?? null,
    approval_status: body.approval_status,
    approved_in: body.approved_in,
    territories_confirmed_open: body.territories_confirmed_open,
    territories_confirmed_held: body.territories_confirmed_held,
    evidence: body.evidence.map(e => ({ ...e, url: e.url ?? null, deal_id: e.deal_id ?? null, title: e.title ?? null })),
    notes: body.notes ?? null,
  };
  if (body.status === 'verified') {
    const check = checkVerifiable(draft);
    if (!check.ok) return NextResponse.json({ error: 'Not ready to verify', missing: check.missing, gaps: check.gaps }, { status: 422 });
  } else if (!(body.notes ?? '').trim()) {
    return NextResponse.json({ error: 'Say why the program is rejected for client use', missing: ['Notes'] }, { status: 422 });
  }

  const supabase = createServiceClient();
  const { data: asset } = await supabase.from('clinical_assets').select('id, program_key, company_id').eq('id', body.asset_id).maybeSingle();
  if (!asset) return NextResponse.json({ error: 'Asset not found' }, { status: 404 });
  const programKey = String(asset.program_key ?? `a:${asset.id}`);

  const { data: links } = await supabase.from('radar_deal_program_links').select('deal_id').eq('program_key', programKey);
  const now = new Date();
  const row = {
    program_key: programKey,
    asset_id: asset.id,
    team_id: await activeTeamId(supabase, user.id),
    status: body.status,
    verified_by: user.id,
    verified_at: now.toISOString(),
    expires_at: expiresAt(now, body.ttl_days).toISOString(),
    owner_confirmed: draft.owner_confirmed,
    owner_company_id: asset.company_id ?? null,
    owner_note: draft.owner_note,
    approval_status: draft.approval_status,
    approved_in: draft.approved_in,
    territories_confirmed_open: draft.territories_confirmed_open,
    territories_confirmed_held: draft.territories_confirmed_held,
    evidence: draft.evidence,
    linked_deal_ids: [...new Set(((links ?? []) as { deal_id: string }[]).map(l => l.deal_id))],
    notes: draft.notes,
  };
  const { data: inserted, error } = await supabase.from('radar_asset_verifications').insert(row).select('id').single();
  if (error) {
    const status = /violates check constraint/i.test(error.message) ? 422 : 500;
    return NextResponse.json({ error: status === 422 ? 'The database refused the verification: a claim lacks a cited source' : 'Could not save the verification', detail: error.message }, { status });
  }

  // Shortlist items follow the verification while they have not been sent.
  if (body.status === 'verified') {
    await supabase.from('radar_buyer_shortlist_items')
      .update({ status: 'verified', verification_id: inserted.id })
      .eq('program_key', programKey).eq('status', 'candidate');
  } else {
    await supabase.from('radar_buyer_shortlist_items')
      .update({ status: 'candidate', verification_id: inserted.id })
      .eq('program_key', programKey).eq('status', 'verified');
  }

  return NextResponse.json({ success: true, id: inserted.id, program_key: programKey, status: body.status, expires_at: row.expires_at });
}
