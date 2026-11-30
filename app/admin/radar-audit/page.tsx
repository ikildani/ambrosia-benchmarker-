/**
 * Admin: Search & Evaluation top-of-list audit — /admin/radar-audit
 *
 * One program per screen from the top 500 of the default feed ("Best fit", the scorecard's population)
 * that nobody has reviewed in the last 60 days: highest rank first by default (the programs users see
 * first), or uniformly at random with ?order=random. The next program is prefetched while the reviewer
 * reads (components/admin/RadarAuditSession.tsx), so a save moves on without a page load. The reviewer confirms or
 * corrects owner, availability and duplicate status; each review writes three
 * radar_qa_human_reviews rows (the scorecard's audit_owner / audit_availability / duplicate
 * measures) and, for a correction, an override or a company relation (lib/radar/qa/audit.ts).
 *
 * Keyboard: Y all correct and next · 1 owner wrong · 2 availability wrong · 3 duplicate ·
 * Enter save and next · S skip.
 *
 * ?id=<asset id> opens a specific program; ?skip=<ids> excludes programs skipped this session;
 * ?order=random samples instead of walking from the top.
 */

import type { Metadata } from 'next';
import { createServiceClient } from '@/lib/supabase/server';
import { requireAdminPage } from '@/lib/auth/require-admin-page';
import { auditProgress, loadAuditEvidence, loadAuditQueue, parseAuditOrder, pickNext } from '@/lib/radar/qa/audit';
import { RadarAuditSession } from '@/components/admin/RadarAuditSession';

export const metadata: Metadata = {
  title: 'Search & Evaluation audit | Admin',
  robots: { index: false, follow: false },
};

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function RadarAuditPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string; skip?: string; order?: string }>;
}) {
  await requireAdminPage();
  const params = await searchParams;
  const supabase = createServiceClient();
  const queue = await loadAuditQueue(supabase);
  const progress = auditProgress(queue);
  const skip = (params.skip ?? '').split(',').filter(id => UUID_RE.test(id)).slice(0, 200);
  const order = parseAuditOrder(params.order);
  const requested = params.id && UUID_RE.test(params.id) ? params.id : null;
  const target = requested
    ? { asset_id: requested, rank: queue.find(r => r.asset_id === requested)?.rank ?? null }
    : pickNext(queue, new Set(skip), Math.random, order);
  const evidence = target ? await loadAuditEvidence(supabase, target.asset_id, target.rank) : null;

  return (
    <div className="max-w-6xl mx-auto px-4 py-6">
      <RadarAuditSession
        initial={evidence}
        initialProgress={progress}
        initialSkip={skip}
        order={order}
        emptyMessage={target ? 'That program no longer exists.' : 'Every program in the top 500 has a review from the last 60 days.'}
      />
    </div>
  );
}
