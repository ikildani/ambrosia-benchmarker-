/**
 * POST /api/radar/buyside/rights-check  { asset_id, territories?: string[], summarize?: boolean }
 *
 * Draft only. Assembles the evidence we already hold for the program (linked deals,
 * registry sponsors and collaborators, stored filings and pipeline pages) and, when
 * `summarize` is true (one click, opt-in), asks the model once, through the spend
 * guard, to suggest answers citing only that evidence. Uncited suggestions come back
 * labeled "unverified — needs source". Nothing is written; a person verifies.
 * Admin only; 6 checks a minute per user.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createServiceClient } from '@/lib/supabase/server';
import { uuidSchema } from '@/app/api/radar/_lib/radar-api';
import { requireAdminUser } from '@/app/api/radar/_lib/buyside';
import { checkRateLimit, getRateLimitHeaders } from '@/lib/rate-limit';
import { runRightsCheck } from '@/lib/radar/buyside/rights-check';
import { isTerritoryCode } from '@/lib/radar/buyside/territories';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const schema = z.object({
  asset_id: uuidSchema,
  territories: z.array(z.string().refine(isTerritoryCode)).max(8).default([]),
  summarize: z.boolean().default(false),
});

export async function POST(request: NextRequest) {
  const gate = await requireAdminUser(request);
  if (gate instanceof NextResponse) return gate;

  let body: z.infer<typeof schema>;
  try {
    body = schema.parse(await request.json());
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const rl = await checkRateLimit(gate.id, 'radar-rights-check', { limit: 6, windowSeconds: 60 });
  if (!rl.success) return NextResponse.json({ error: 'Too many checks. Try again in a minute.' }, { status: 429, headers: getRateLimitHeaders(rl) });

  const result = await runRightsCheck(createServiceClient(), body.asset_id, {
    territories: body.territories.map(t => t.toUpperCase()),
    summarize: body.summarize,
  });
  if (!result) return NextResponse.json({ error: 'Asset not found' }, { status: 404 });
  return NextResponse.json({ success: true, draft_only: true, ...result }, { headers: { 'Cache-Control': 'no-store' } });
}
