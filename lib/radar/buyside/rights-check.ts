/**
 * AI-assisted rights check: a DRAFT for a human, never a verification (migration 220).
 *
 * 1. assembleRightsEvidence (free, no model): gathers what we already hold with a
 *    source: deals linked to the program (deals_verified, with the filing/release
 *    URL and, when stored, the verbatim excerpt), trial-registry sponsors and
 *    collaborators, the program's own disclosure (filing or pipeline page excerpt),
 *    asset_disclosures rows and partnership evidence. Each item gets an id (E1, E2...).
 * 2. deterministicSuggestions (free): owner, approval and per-territory hints read
 *    straight off that evidence.
 * 3. summarizeWithModel (opt-in per click, one call, small max_tokens, through the
 *    spend guard on the 'radar-rights-check' source): the model may only cite the
 *    evidence ids it was given. sanitizeModelDraft drops any citation that is not in
 *    the pack, and any claim left without a citation is labeled
 *    "unverified — needs source". Nothing here writes a verification.
 */

import Anthropic from '@anthropic-ai/sdk';
import type { SupabaseClient } from '@supabase/supabase-js';
import { withSpendGuard, aiBudgetAvailable } from '@/lib/ai/spend-guard';
import { budgetModel } from '@/lib/ai/budget';
import { noThinking, replyText } from '@/lib/ai/response-text';
import { fetchProgramDeals } from './loader';
import { buildDeterministicDraft, sanitizeModelDraft, type EvidenceCandidate, type RightsDraft } from './rights-draft';
import { BUYSIDE_TERRITORIES } from './territories';

export const RIGHTS_CHECK_SOURCE = 'radar-rights-check';
export const RIGHTS_CHECK_MAX_TOKENS = 700;
const MAX_EVIDENCE = 24;
const MAX_QUOTE = 600;

function clip(s: string | null | undefined, n = MAX_QUOTE): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}
function day(s: string | null | undefined): string {
  return (s ?? new Date().toISOString()).slice(0, 10);
}

export async function assembleRightsEvidence(db: SupabaseClient, assetId: string): Promise<{ asset: Record<string, unknown> | null; evidence: EvidenceCandidate[] }> {
  const { data: asset } = await db.from('clinical_assets')
    .select('id, program_key, asset_name, display_name, company_id, company_name, phase, nct_ids, fda_approval_date, ema_approval_date, disclosure_url, disclosure_date, disclosure_excerpt, disclosure_source_type, partnership_evidence, partnership_status, partner_company_name, rights_available, ownership_status')
    .eq('id', assetId).maybeSingle();
  if (!asset) return { asset: null, evidence: [] };
  const a = asset as Record<string, unknown>;
  const programKey = String(a.program_key ?? `a:${a.id}`);
  const out: EvidenceCandidate[] = [];
  const push = (e: Omit<EvidenceCandidate, 'id'>) => { if (out.length < MAX_EVIDENCE) out.push({ ...e, id: `E${out.length + 1}` }); };

  // Program disclosure (filing / pipeline page), verbatim excerpt.
  if (a.disclosure_url && a.disclosure_excerpt) {
    push({
      kind: a.disclosure_source_type === 'pipeline_page' ? 'company_pipeline' : 'sec_filing',
      url: String(a.disclosure_url), deal_id: null, accessed_at: day(a.disclosure_date as string),
      quote: clip(a.disclosure_excerpt as string), verbatim: true,
      title: `${String(a.company_name)} disclosure`, hints: ['owner', 'approval'],
    });
  }

  // Deals linked to the program.
  const deals = (await fetchProgramDeals(db, [programKey])).get(programKey) ?? [];
  if (deals.length) {
    const { data: excerpts } = await db.from('deals_verified').select('id, raw_text_excerpt').in('id', deals.map(d => d.id));
    const ex = new Map(((excerpts ?? []) as { id: string; raw_text_excerpt: string | null }[]).map(r => [r.id, r.raw_text_excerpt]));
    for (const d of deals.slice(0, 8)) {
      const verbatim = ex.get(d.id);
      push({
        kind: 'deal_record', url: d.source_url, deal_id: d.id, accessed_at: day(d.announced_date),
        quote: verbatim ? clip(verbatim) : `${d.licensor_name ?? 'Licensor'} and ${d.licensee_name ?? 'licensee'}: ${d.deal_type ?? 'deal'}, territory "${d.territory ?? 'not recorded'}", announced ${d.announced_date ?? 'n/a'}`,
        verbatim: !!verbatim,
        title: `${d.deal_type ?? 'Deal'}: ${d.licensor_name ?? '?'} → ${d.licensee_name ?? '?'} (${d.announced_date?.slice(0, 7) ?? 'n/a'})`,
        hints: ['owner', 'territory'],
        deal: { territory: d.territory, territories_included: d.territories_included, licensee_name: d.licensee_name, deal_type: d.deal_type },
      });
    }
  }

  // Registry sponsors and collaborators.
  const ncts = ((a.nct_ids as string[]) ?? []).slice(0, 10);
  if (ncts.length) {
    const { data: trials } = await db.from('company_trials')
      .select('nct_id, lead_sponsor_name, collaborator_names, registry, last_update_posted, phase, status, locations_countries')
      .in('nct_id', ncts).order('last_update_posted', { ascending: false }).limit(6);
    for (const t of (trials ?? []) as Record<string, unknown>[]) {
      const id = String(t.nct_id);
      const url = /^NCT\d{8}$/.test(id) ? `https://clinicaltrials.gov/study/${id}` : null;
      if (!url) continue;
      const collab = ((t.collaborator_names as string[]) ?? []).join('; ');
      push({
        kind: 'registry', url, deal_id: null, accessed_at: day(t.last_update_posted as string),
        quote: `Sponsor: ${t.lead_sponsor_name ?? 'n/a'}${collab ? `. Collaborators: ${collab}` : ''}. Phase: ${t.phase ?? 'n/a'}. Status: ${t.status ?? 'n/a'}.`,
        verbatim: true, title: `${id} registry record`, hints: ['owner'],
      });
    }
  }

  // Disclosures by the program key (pipeline pages, filings, HKEX reports).
  const { data: disc } = await db.from('asset_disclosures')
    .select('source_type, source_url, disclosed_at, excerpt, partnered, partner_name')
    .eq('program_key', programKey).not('source_url', 'is', null).order('disclosed_at', { ascending: false }).limit(4);
  for (const d of (disc ?? []) as Record<string, unknown>[]) {
    if (!d.excerpt) continue;
    push({
      kind: d.source_type === 'pipeline_page' ? 'company_pipeline' : 'sec_filing',
      url: String(d.source_url), deal_id: null, accessed_at: day(d.disclosed_at as string),
      quote: clip(d.excerpt as string), verbatim: true,
      title: `${String(d.source_type ?? 'disclosure').replace(/_/g, ' ')}${d.partner_name ? ` (partner: ${d.partner_name})` : ''}`,
      hints: ['owner', 'territory', 'approval'],
    });
  }

  // Partnership evidence the engine recorded (registry collaborator notes, press).
  for (const p of ((a.partnership_evidence as Record<string, unknown>[]) ?? []).slice(0, 4)) {
    if (typeof p?.url !== 'string' || !/^https?:\/\//.test(p.url)) continue;
    if (out.some(e => e.url === p.url)) continue;
    push({
      kind: String(p.type ?? '').includes('trial') ? 'registry' : 'other',
      url: p.url, deal_id: null, accessed_at: day(null),
      quote: clip(String(p.note ?? '')), verbatim: false, title: 'Partnership evidence (engine note)', hints: ['owner', 'territory'],
    });
  }
  return { asset: a, evidence: out };
}

export interface RightsCheckResult {
  draft: RightsDraft;
  evidence: EvidenceCandidate[];
  model: { used: boolean; model: string | null; reason: string | null };
}

export async function runRightsCheck(
  db: SupabaseClient,
  assetId: string,
  opts: { territories: string[]; summarize: boolean },
): Promise<RightsCheckResult | null> {
  const { asset, evidence } = await assembleRightsEvidence(db, assetId);
  if (!asset) return null;
  const territories = opts.territories.length ? opts.territories : ['JP', 'KR', 'CN', 'EU', 'US'];
  const base = buildDeterministicDraft(asset, evidence, territories);
  if (!opts.summarize) return { draft: base, evidence, model: { used: false, model: null, reason: 'not requested' } };
  if (!process.env.ANTHROPIC_API_KEY) return { draft: base, evidence, model: { used: false, model: null, reason: 'no API key' } };
  if (evidence.length === 0) return { draft: base, evidence, model: { used: false, model: null, reason: 'no evidence to summarize' } };

  const budget = await aiBudgetAvailable(RIGHTS_CHECK_SOURCE);
  if (!budget.ok) return { draft: base, evidence, model: { used: false, model: null, reason: `daily AI budget reached (${budget.reason})` } };

  const model = budgetModel(process.env.RADAR_RIGHTS_CHECK_MODEL, 'claude-sonnet-5', 'claude-haiku-4-5');
  const client = new Anthropic(withSpendGuard(RIGHTS_CHECK_SOURCE, { maxRetries: 0, timeout: 45_000 }));
  try {
    const res = await client.messages.create({
      model,
      max_tokens: RIGHTS_CHECK_MAX_TOKENS,
      ...noThinking(model),
      system: RIGHTS_CHECK_SYSTEM,
      messages: [{ role: 'user', content: rightsCheckPrompt(asset, evidence, territories) }],
    });
    const text = replyText(res.content as { type: string; text?: string }[]);
    const draft = sanitizeModelDraft(text, evidence, territories, base);
    return { draft, evidence, model: { used: true, model, reason: null } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { draft: base, evidence, model: { used: false, model, reason: message.slice(0, 200) } };
  }
}

const RIGHTS_CHECK_SYSTEM = [
  'You help a licensing analyst check who owns a drug program, whether it is approved, and which territories are already licensed.',
  'Use ONLY the numbered evidence items you are given. Do not use outside knowledge.',
  'Every claim must cite one or more evidence ids (E1, E2...). If the evidence does not support a claim, set the value to null and cite nothing.',
  'Reply with JSON only, no prose, in this shape:',
  '{"owner":{"value":string|null,"cites":["E1"]},"approval":{"value":"pipeline"|"approved"|"approved_some"|null,"approved_in":[string],"cites":[]},',
  '"territories":[{"code":string,"state":"open"|"held"|"unknown","holder":string|null,"cites":[]}],"notes":string}',
  '"open" needs positive evidence (for example the owner states it retains those rights); absence of a deal is "unknown", not "open".',
].join('\n');

function rightsCheckPrompt(asset: Record<string, unknown>, evidence: EvidenceCandidate[], territories: string[]): string {
  const terr = territories.map(c => `${c} (${BUYSIDE_TERRITORIES.find(t => t.code === c)?.label ?? c})`).join(', ');
  const items = evidence.map(e => `${e.id} [${e.kind}] ${e.title}\n${e.url ?? `deal ${e.deal_id}`}\n"${e.quote}"`).join('\n\n');
  return `Program: ${asset.display_name ?? asset.asset_name} (listed owner: ${asset.company_name}; phase: ${asset.phase ?? 'n/a'})\nTerritories to check: ${terr}\n\nEvidence:\n${items}`;
}
