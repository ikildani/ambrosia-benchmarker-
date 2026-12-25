/**
 * Rights-check draft: pure pieces (migration 220). See rights-check.ts.
 *
 * A draft is a set of suggested answers, each with the evidence ids behind it.
 * An answer with no evidence id is labeled UNCITED_LABEL and can never be used
 * as verification evidence; the human must find and cite a source.
 */

import { dealCoversTerritory } from './territories';
import type { ApprovalStatus, EvidenceKind } from './verification';

export const UNCITED_LABEL = 'unverified — needs source';

export interface EvidenceCandidate {
  id: string;
  kind: EvidenceKind;
  url: string | null;
  deal_id: string | null;
  accessed_at: string;
  /** Text shown to the human; verbatim when `verbatim` is true. */
  quote: string;
  /** False when the text is our record summary, not words from the source. */
  verbatim: boolean;
  title: string;
  hints: ('owner' | 'approval' | 'territory')[];
  deal?: { territory: string | null; territories_included: string[] | null; licensee_name: string | null; deal_type: string | null };
}

export interface DraftClaim<T> {
  value: T | null;
  cites: string[];
  label: 'cited' | typeof UNCITED_LABEL;
  origin: 'evidence' | 'model' | 'engine';
}

export interface TerritoryClaim extends DraftClaim<'open' | 'held' | 'unknown'> {
  code: string;
  holder: string | null;
}

export interface RightsDraft {
  owner: DraftClaim<string>;
  approval: DraftClaim<ApprovalStatus> & { approved_in: string[] };
  territories: TerritoryClaim[];
  notes: string | null;
  /** Plain list of claims without a source, for the UI banner. */
  uncited: string[];
}

function claim<T>(value: T | null, cites: string[], origin: DraftClaim<T>['origin']): DraftClaim<T> {
  return { value, cites, origin, label: value != null && cites.length === 0 ? UNCITED_LABEL : 'cited' };
}

function uncitedList(d: Omit<RightsDraft, 'uncited'>): string[] {
  const out: string[] = [];
  if (d.owner.value != null && d.owner.label === UNCITED_LABEL) out.push(`Owner: ${d.owner.value}`);
  if (d.approval.value != null && d.approval.label === UNCITED_LABEL) out.push(`Approval: ${d.approval.value}`);
  for (const t of d.territories) if (t.value && t.value !== 'unknown' && t.label === UNCITED_LABEL) out.push(`${t.code}: ${t.value}`);
  return out;
}

/** Suggestions read straight off the evidence pack; no model. */
export function buildDeterministicDraft(asset: Record<string, unknown>, evidence: EvidenceCandidate[], territories: string[]): RightsDraft {
  const company = String(asset.company_name ?? '').trim();
  const token = company.split(/\s+/)[0]?.toLowerCase() ?? '';
  const ownerCites = token.length >= 3
    ? evidence.filter(e => e.hints.includes('owner') && e.quote.toLowerCase().includes(token)).map(e => e.id)
    : [];
  const owner = claim<string>(company || null, ownerCites, ownerCites.length ? 'evidence' : 'engine');

  const approvedIn: string[] = [];
  if (asset.fda_approval_date) approvedIn.push('US');
  if (asset.ema_approval_date) approvedIn.push('EU');
  let approval: RightsDraft['approval'];
  if (approvedIn.length || asset.phase === 'phase_4') {
    // Engine fields with no document behind them in the pack: never cited.
    approval = { ...claim<ApprovalStatus>('approved_some', [], 'engine'), approved_in: approvedIn };
  } else {
    const cites = evidence.filter(e => e.kind === 'company_pipeline' || e.kind === 'sec_filing' || e.kind === 'registry').map(e => e.id).slice(0, 3);
    approval = { ...claim<ApprovalStatus>('pipeline', cites, cites.length ? 'evidence' : 'engine'), approved_in: [] };
  }

  const terr: TerritoryClaim[] = territories.map(code => {
    const deal = evidence.find(e => e.kind === 'deal_record' && e.deal && dealCoversTerritory(e.deal, code) === 'yes');
    if (deal) return { code, holder: deal.deal?.licensee_name ?? null, ...claim<'open' | 'held' | 'unknown'>('held', [deal.id], 'evidence') };
    return { code, holder: null, value: 'unknown', cites: [], label: 'cited', origin: 'evidence' };
  });
  const base = { owner, approval, territories: terr, notes: null };
  return { ...base, uncited: uncitedList(base) };
}

function extractJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(text.slice(start, end + 1));
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const APPROVALS = new Set(['pipeline', 'approved', 'approved_some']);

/**
 * Turn model output into a draft the UI can show. Citations not in the evidence
 * pack are dropped; claims left without one are labeled UNCITED_LABEL; territories
 * outside the requested list are ignored. Unparseable output returns the
 * deterministic draft with a note.
 */
export function sanitizeModelDraft(text: string, evidence: EvidenceCandidate[], territories: string[], fallback: RightsDraft): RightsDraft {
  const json = extractJson(text);
  if (!json) return { ...fallback, notes: 'The model reply could not be read; showing the evidence-only draft.' };
  const ids = new Set(evidence.map(e => e.id));
  const cites = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && ids.has(x)))] : []);
  const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

  const o = obj(json.owner);
  const ownerVal = typeof o.value === 'string' && o.value.trim() ? o.value.trim().slice(0, 200) : null;
  const owner = claim<string>(ownerVal, cites(o.cites), 'model');

  const a = obj(json.approval);
  const approvalVal = typeof a.value === 'string' && APPROVALS.has(a.value) ? (a.value as ApprovalStatus) : null;
  const approvedIn = Array.isArray(a.approved_in) ? a.approved_in.filter((x): x is string => typeof x === 'string').slice(0, 12) : [];
  const approval = { ...claim<ApprovalStatus>(approvalVal, cites(a.cites), 'model'), approved_in: approvedIn };

  const wanted = new Set(territories.map(t => t.toUpperCase()));
  const byCode = new Map<string, TerritoryClaim>();
  for (const raw of Array.isArray(json.territories) ? json.territories : []) {
    const t = obj(raw);
    const code = typeof t.code === 'string' ? t.code.toUpperCase() : '';
    if (!wanted.has(code) || byCode.has(code)) continue;
    const state = t.state === 'open' || t.state === 'held' ? t.state : 'unknown';
    const c = cites(t.cites);
    byCode.set(code, {
      code,
      holder: typeof t.holder === 'string' ? t.holder.slice(0, 160) : null,
      value: state,
      cites: c,
      origin: 'model',
      label: state !== 'unknown' && c.length === 0 ? UNCITED_LABEL : 'cited',
    });
  }
  const terr = territories.map(code => byCode.get(code.toUpperCase()) ?? fallback.territories.find(t => t.code === code) ?? { code, holder: null, value: 'unknown' as const, cites: [], label: 'cited' as const, origin: 'model' as const });
  const notes = typeof json.notes === 'string' ? json.notes.slice(0, 600) : null;
  const base = { owner, approval, territories: terr, notes };
  return { ...base, uncited: uncitedList(base) };
}
