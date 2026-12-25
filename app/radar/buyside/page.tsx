/**
 * /radar/buyside — buyer shortlists (migration 220). Ambrosia admins only;
 * everyone else gets a 404. noindex.
 */

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { resolveUserTier } from '@/lib/auth/tier-check';
import { isAdminEmail } from '@/lib/config/authorized-emails';
import { RadarPageFrame } from '@/components/radar/RadarPageFrame';
import { ShortlistBuilder } from '@/components/radar/buyside/ShortlistBuilder';

export const metadata: Metadata = {
  title: 'Buyer shortlists | Search & Evaluation',
  robots: { index: false, follow: false },
};

export const dynamic = 'force-dynamic';

export default async function BuysidePage() {
  const auth = await resolveUserTier();
  if (!auth.isAuthenticated || !isAdminEmail(auth.email)) notFound();
  return (
    <RadarPageFrame>
      <ShortlistBuilder />
    </RadarPageFrame>
  );
}
