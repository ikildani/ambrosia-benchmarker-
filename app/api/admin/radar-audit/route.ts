/**
 * /api/admin/radar-audit — writes for the /admin/radar-audit queue (lib/radar/qa/audit.ts).
 *
 *   POST  { assetId, owner, availability, duplicate, comment? }   one review (three rows) + correction
 *   GET   ?q=<name>                                                company lookup for owner corrections
 *   GET   ?next=1&order=top|random&skip=<ids>                       the next program and its evidence (the page
 *                                                                  prefetches it so "all correct" moves on at once)
 *
 * Auth: admin email session or ADMIN_API_KEY bearer (lib/admin-auth), re-checked here because the
 * route is its own entry point.
 */

import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminAuth } from '@/lib/admin-auth';
import { getAuthenticatedUser } from '@/lib/auth-helpers';
import { createServiceClient } from '@/lib/supabase/server';
import {
  auditProgress,
  loadAuditEvidence,
  loadAuditQueue,
  parseAuditOrder,
  pickNext,
  recordAudit,
  searchCompanies,
  validateSubmission,
  type AuditSubmission,
} from '@/lib/radar/qa/audit';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const denied = await verifyAdminAuth(request);
  if (denied) return denied;
  let body: AuditSubmission;
  try {
    body = (await request.json()) as AuditSubmission;
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 });
  }
  const invalid = validateSubmission(body);
  if (invalid) return NextResponse.json({ error: invalid }, { status: 400 });
  const user = await getAuthenticatedUser(request);
  const reviewer = user?.email ?? 'admin-api';
  try {
    const result = await recordAudit(createServiceClient(), body, reviewer);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[radar-audit] ${message}`);
    return NextResponse.json({ error: message }, { status: message === 'program not found' ? 404 : 500 });
  }
}

export async function GET(request: NextRequest) {
  const denied = await verifyAdminAuth(request);
  if (denied) return denied;
  const params = request.nextUrl.searchParams;
  if (params.get('next') === '1') {
    try {
      const supabase = createServiceClient();
      const queue = await loadAuditQueue(supabase);
      const skip = new Set((params.get('skip') ?? '').split(',').filter(id => UUID_RE.test(id)).slice(0, 400));
      const target = pickNext(queue, skip, Math.random, parseAuditOrder(params.get('order')));
      const evidence = target ? await loadAuditEvidence(supabase, target.asset_id, target.rank) : null;
      return NextResponse.json({ evidence, progress: auditProgress(queue) });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
    }
  }
  const q = params.get('q') ?? '';
  try {
    return NextResponse.json({ companies: await searchCompanies(createServiceClient(), q) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
