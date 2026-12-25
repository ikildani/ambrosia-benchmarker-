/**
 * Client-ready verification rules (migration 220), pure.
 *
 * A program may be shown to a buyer as "verified" only after a person confirmed:
 *   - the owner (who holds the rights today),
 *   - the approval status (pipeline, or approved where),
 *   - every territory they mark open or held,
 * and each of those claims cites at least one evidence item that is a fetchable
 * http(s) URL (or one of our deal records, by deal_id) plus a verbatim quote.
 * Model output is never evidence, and an uncited claim is never accepted.
 *
 * The database enforces the same rule (radar_verification_evidence_gaps in the
 * CHECK on radar_asset_verifications); this module mirrors it so the UI can show
 * what is missing before the insert, and so tests pin the behavior.
 */

import { isTerritoryCode } from './territories';

export const EVIDENCE_KINDS = ['company_pipeline', 'sec_filing', 'press_release', 'registry', 'deal_record', 'other'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const EVIDENCE_KIND_LABELS: Record<EvidenceKind, string> = {
  company_pipeline: 'Company pipeline page',
  sec_filing: 'Regulatory or exchange filing',
  press_release: 'Company press release',
  registry: 'Trial registry or regulator database',
  deal_record: 'Deal record (cited filing or release)',
  other: 'Other public source',
};

export interface EvidenceItem {
  url?: string | null;
  deal_id?: string | null;
  kind: EvidenceKind;
  /** YYYY-MM-DD the source was read. */
  accessed_at: string;
  /** Verbatim text from the source. */
  quote: string;
  /** Claims this item supports: 'owner', 'approval', 'territory:<CODE>'. */
  supports: string[];
  /** Optional human title for the source ("Q3 2026 10-Q", "Pipeline page"). */
  title?: string | null;
}

export type ApprovalStatus = 'pipeline' | 'approved' | 'approved_some';

export interface HeldTerritory {
  territory: string;
  holder: string;
  note?: string | null;
}

export interface VerificationDraft {
  owner_confirmed: string | null;
  owner_note?: string | null;
  approval_status: ApprovalStatus | null;
  approved_in: string[];
  territories_confirmed_open: string[];
  territories_confirmed_held: HeldTerritory[];
  evidence: EvidenceItem[];
  notes?: string | null;
}

export type VerificationStatus = 'verified' | 'rejected' | 'stale';
export type EffectiveStatus = VerificationStatus | 'unverified';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URL_RE = /^https?:\/\/[^\s/]+\.[^\s]+/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}/;
const MIN_QUOTE = 8;

/** Mirrors radar_verification_evidence_valid (migration 220). */
export function isValidEvidence(item: Partial<EvidenceItem> | null | undefined): boolean {
  if (!item || typeof item !== 'object') return false;
  if (!item.kind || !(EVIDENCE_KINDS as readonly string[]).includes(item.kind)) return false;
  if ((item.quote ?? '').trim().length < MIN_QUOTE) return false;
  if (!DATE_RE.test(item.accessed_at ?? '')) return false;
  if (URL_RE.test(item.url ?? '')) return true;
  return item.kind === 'deal_record' && UUID_RE.test(item.deal_id ?? '');
}

/** Why an evidence item cannot count, for the checklist UI. */
export function evidenceProblem(item: Partial<EvidenceItem>): string | null {
  if (!item.kind || !(EVIDENCE_KINDS as readonly string[]).includes(item.kind)) return 'Pick a source type';
  if (!URL_RE.test(item.url ?? '') && !(item.kind === 'deal_record' && UUID_RE.test(item.deal_id ?? ''))) {
    return 'Needs a link (http/https) to the public source, or a deal record';
  }
  if ((item.quote ?? '').trim().length < MIN_QUOTE) return 'Paste the exact sentence from the source';
  if (!DATE_RE.test(item.accessed_at ?? '')) return 'Needs the date you read it';
  if (!item.supports || item.supports.length === 0) return 'Tick what this source supports';
  return null;
}

export function territoryClaim(code: string): string {
  return `territory:${code.toUpperCase()}`;
}

/** Claims the draft makes, in the same tags the evidence uses. */
export function requiredClaims(d: Pick<VerificationDraft, 'owner_confirmed' | 'approval_status' | 'territories_confirmed_open' | 'territories_confirmed_held'>): string[] {
  const out = new Set<string>();
  if ((d.owner_confirmed ?? '').trim()) out.add('owner');
  if (d.approval_status) out.add('approval');
  for (const t of d.territories_confirmed_open ?? []) out.add(territoryClaim(t));
  for (const h of d.territories_confirmed_held ?? []) if (h?.territory) out.add(territoryClaim(h.territory));
  return [...out].sort();
}

/** Mirrors radar_verification_evidence_gaps: claims with no valid cited item. */
export function evidenceGaps(d: VerificationDraft): string[] {
  const supported = new Set<string>();
  for (const e of d.evidence ?? []) {
    if (!isValidEvidence(e)) continue;
    for (const s of e.supports ?? []) supported.add(s.startsWith('territory:') ? territoryClaim(s.slice(10)) : s);
  }
  return requiredClaims(d).filter(c => !supported.has(c));
}

export interface VerifiableResult {
  ok: boolean;
  /** Plain-language list of what is missing. */
  missing: string[];
  gaps: string[];
}

/**
 * Can this draft be saved as 'verified'? Same rules as the CHECK constraint
 * radar_asset_verifications_verified_complete, plus territory-code hygiene.
 */
export function checkVerifiable(d: VerificationDraft): VerifiableResult {
  const missing: string[] = [];
  if (!(d.owner_confirmed ?? '').trim()) missing.push('Confirm the current owner (rights holder)');
  if (!d.approval_status) missing.push('Confirm the approval status');
  if ((d.approval_status === 'approved' || d.approval_status === 'approved_some') && (d.approved_in ?? []).length === 0) {
    missing.push('Name where it is approved');
  }
  const open = d.territories_confirmed_open ?? [];
  const held = d.territories_confirmed_held ?? [];
  if (open.length + held.length === 0) missing.push('Confirm at least one territory as open or held');
  const bad = [...open, ...held.map(h => h.territory)].filter(t => !isTerritoryCode(t));
  if (bad.length) missing.push(`Unknown territory code: ${bad.join(', ')}`);
  const overlap = open.filter(t => held.some(h => h.territory.toUpperCase() === t.toUpperCase()));
  if (overlap.length) missing.push(`Marked both open and held: ${overlap.join(', ')}`);
  if (held.some(h => !(h.holder ?? '').trim())) missing.push('Name the holder of each held territory');

  const gaps = evidenceGaps(d);
  for (const g of gaps) {
    if (g === 'owner') missing.push('Cite a source for the owner');
    else if (g === 'approval') missing.push('Cite a source for the approval status');
    else missing.push(`Cite a source for ${g.slice(10)}`);
  }
  return { ok: missing.length === 0, missing, gaps };
}

export const DEFAULT_TTL_DAYS = 90;

export interface StoredVerification {
  status: VerificationStatus;
  verified_at: string;
  expires_at: string;
  linked_deal_ids: string[];
}

export interface DealLinkLite {
  deal_id: string;
  created_at: string;
}

/**
 * Status a buyer-facing surface should use. Mirrors the view
 * radar_asset_verifications_current (migration 220): a 'verified' row goes stale
 * after expires_at, or when a deal not in its snapshot was linked to the program
 * after it was verified.
 */
export function effectiveStatus(
  v: StoredVerification | null | undefined,
  links: DealLinkLite[] = [],
  now: Date = new Date(),
): { status: EffectiveStatus; reason: 'expired' | 'new_deal_linked' | null } {
  if (!v) return { status: 'unverified', reason: null };
  if (v.status !== 'verified') return { status: v.status, reason: null };
  if (new Date(v.expires_at).getTime() <= now.getTime()) return { status: 'stale', reason: 'expired' };
  const verifiedMs = new Date(v.verified_at).getTime();
  const known = new Set(v.linked_deal_ids ?? []);
  if (links.some(l => !known.has(l.deal_id) && new Date(l.created_at).getTime() > verifiedMs)) {
    return { status: 'stale', reason: 'new_deal_linked' };
  }
  return { status: 'verified', reason: null };
}

export function expiresAt(verifiedAt: Date, ttlDays = DEFAULT_TTL_DAYS): Date {
  return new Date(verifiedAt.getTime() + ttlDays * 86_400_000);
}

/** Read an effective status from a radar_asset_verifications_current row. */
export function rowEffectiveStatus(row: { effective_status?: string | null } | null | undefined): EffectiveStatus {
  const s = row?.effective_status;
  return s === 'verified' || s === 'rejected' || s === 'stale' ? s : 'unverified';
}
