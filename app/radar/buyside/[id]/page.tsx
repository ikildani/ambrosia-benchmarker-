/**
 * /radar/buyside/[id] — one buyer shortlist and its pipeline (migration 220).
 * Ambrosia admins only; everyone else gets a 404. noindex.
 */

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { resolveUserTier } from '@/lib/auth/tier-check';
import { isAdminEmail } from '@/lib/config/authorized-emails';
import { isUuid } from '@/app/api/radar/_lib/radar-api';
import { RadarPageFrame } from '@/components/radar/RadarPageFrame';
import { ShortlistDetail } from '@/components/radar/buyside/ShortlistDetail';

export const metadata: Metadata = {
  title: 'Buyer shortlist | Search & Evaluation',
  robots: { index: false, follow: false },
};

export const dynamic = 'force-dynamic';

export default async function BuysideShortlistPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const auth = await resolveUserTier();
  if (!auth.isAuthenticated || !isAdminEmail(auth.email)) notFound();
  return (
    <RadarPageFrame>
      <ShortlistDetail id={id} />
    </RadarPageFrame>
  );
}
