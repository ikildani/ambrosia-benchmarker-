/**
 * Buy-side route helpers (migration 220): the admin-person gate, the buyer
 * profile schema and mandate -> profile conversion.
 *
 * Every /api/radar/buyside/* route is Ambrosia-internal: an ADMIN_EMAILS user
 * signed in as a person. The ADMIN_API_KEY bearer token is not accepted here,
 * because a verification must name the human who made it.
 */

import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@supabase/supabase-js';
import { z } from 'zod';
import { getAuthenticatedUser } from '@/lib/auth-helpers';
import { isAdminEmail } from '@/lib/config/authorized-emails';
import { radarPhaseToDb } from '@/lib/radar/deal-thesis';
import { DEFAULT_PROFILE, type BuyerProfile } from '@/lib/radar/buyside/shortlist';
import { isTerritoryCode } from '@/lib/radar/buyside/territories';

export async function requireAdminUser(request: NextRequest): Promise<User | NextResponse> {
  const user = await getAuthenticatedUser(request);
  if (!user?.email || !isAdminEmail(user.email)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  return user;
}

/** True when the caller is a signed-in admin; never throws. */
export async function isAdminRequest(request: NextRequest): Promise<boolean> {
  try {
    const user = await getAuthenticatedUser(request);
    return !!user?.email && isAdminEmail(user.email);
  } catch {
    return false;
  }
}

const slug = z.string().regex(/^[a-z0-9_]{1,40}$/);

export const buyerProfileSchema = z.object({
  territory: z.string().refine(isTerritoryCode, 'Unknown territory code').transform(s => s.toUpperCase()),
  therapeutic_areas: z.array(slug).max(15).default([]),
  modalities: z.array(slug).max(15).default([]),
  phase_min: slug.nullable().default(null),
  phase_max: slug.nullable().default(null),
  max_competitive_heat: z.number().min(0).max(100).nullable().default(null),
  owner_regions: z.array(slug).max(12).default([]),
  owner_types: z.array(slug).max(8).default([]),
  exclude_large_owners: z.boolean().default(true),
  min_deal_readiness: z.number().min(0).max(100).default(0),
  include_unconfirmed_rights: z.boolean().default(true),
  limit: z.number().int().min(1).max(100).default(25),
});

export type BuyerProfileInput = z.input<typeof buyerProfileSchema>;

/** A saved mandate as a buyer profile for one territory. */
export function profileFromMandate(m: Record<string, unknown>, territory: string, overrides: Partial<BuyerProfile> = {}): BuyerProfile {
  const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    ...DEFAULT_PROFILE,
    territory: territory.toUpperCase(),
    therapeutic_areas: arr(m.therapeutic_areas),
    modalities: arr(m.modalities),
    phase_min: radarPhaseToDb(m.phase_min as string) ?? null,
    phase_max: radarPhaseToDb(m.phase_max as string) ?? null,
    owner_regions: arr(m.regions),
    owner_types: arr(m.owner_types),
    min_deal_readiness: Number(m.min_deal_readiness ?? 0) || 0,
    ...overrides,
  };
}

/** Plain criteria lines for the buyer-facing shortlist (no client names). */
export function criteriaLines(p: BuyerProfile): string[] {
  const words = (xs: string[]) => xs.map(x => x.replace(/_/g, ' ')).join(', ');
  const phase = (s: string | null) => (s ?? '').replace('phase_', 'Phase ').replace('_', '/').replace('preclinical', 'Preclinical');
  const out: string[] = [];
  if (p.therapeutic_areas.length) out.push(`Therapeutic areas: ${words(p.therapeutic_areas)}`);
  if (p.modalities.length) out.push(`Modalities: ${words(p.modalities)}`);
  if (p.phase_min || p.phase_max) out.push(`Stage: ${p.phase_min ? phase(p.phase_min) : 'any'} to ${p.phase_max ? phase(p.phase_max) : 'approval'}`);
  if (p.owner_regions.length) out.push(`Owner based in: ${words(p.owner_regions)}`);
  if (p.exclude_large_owners) out.push('Owner: small or mid-size company that licenses by region');
  if (p.max_competitive_heat != null) out.push('Excludes the most crowded drug classes');
  return out;
}
