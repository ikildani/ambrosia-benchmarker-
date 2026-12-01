/**
 * Deterministic deal-target fill (pure). Decides deals.target for one deal from independent
 * sources, never guessing:
 *
 *   chembl      ChEMBL curated mechanism of the deal's drug (drug_aliases → drug_master.chembl_id),
 *               human targets only, at most 3 genes.
 *   text_name   a targeting phrase in the deal's asset name ("anti-TL1A", "GPR52 agonists").
 *   text_moa    the same in the deal's mechanism_of_action.
 *   program     targets of the programs the deal is linked to (radar_deal_program_links,
 *               clinical_assets.deal_ids) and of programs of the same drug. Every linked program
 *               must agree; an unresolvable program target counts as a dissent.
 *
 * Any two sources that disagree (no shared gene / label / family) → no fill. A deal named as a
 * platform, pipeline, portfolio or royalty package gets no program-derived target (it has none).
 */

import { normalizeTargetText, extractTargetFromText, sameTarget, normKey, type HgncIndex, type NormalizedTarget } from '@/lib/deals/target-normalize';

export type TargetSource = 'normalized' | 'chembl' | 'text_name' | 'text_moa' | 'program';

export interface FillInput {
  target: string | null;
  asset_name: string | null;
  mechanism_of_action: string | null;
  /** Raw target strings of linked programs (links + deal_ids). */
  programTargets: string[];
  /** Raw target strings of programs of the same drug (only when the deal name matched exactly one drug). */
  drugProgramTargets: string[];
  /** ChEMBL gene sets per mechanism of the deal's single matched drug (null = no ChEMBL record). */
  chemblGenes: string[][] | null;
}

export interface FillDecision {
  action: 'fill' | 'normalize' | 'keep' | 'skip';
  target?: NormalizedTarget;
  source?: TargetSource;
  /** Every source that agreed. */
  agreeing?: TargetSource[];
  confidence?: 'high' | 'medium';
  reason: string;
}

const PLATFORM_RE = /\b(platform|pipeline|portfolio|royalt(?:y|ies)|programs|multiple|several|undisclosed|discovery|technology|company|collaboration program)\b/i;

const CODE_RE = /\b[A-Z]{1,6}-?\d{2,}[A-Z]?\b/g;

/** Platform, package or several products in one deal: no single program target. */
export function isPlatformLike(assetName: string | null | undefined): boolean {
  const n = assetName ?? '';
  if (PLATFORM_RE.test(n) || /\b(including|candidates|assets|products|agents|ADCs|antibodies)\b/i.test(n)) return true;
  const codes = new Set((n.match(CODE_RE) ?? []).map(c => c.replace('-', '')));
  return codes.size >= 2 || /\s(?:and|&)\s.*\b[A-Z]{1,6}-?\d{2,}/.test(n);
}

function unanimous(raw: string[], idx: HgncIndex): NormalizedTarget | null | 'conflict' {
  if (!raw.length) return null;
  const norms = raw.map(t => normalizeTargetText(t, idx));
  if (norms.some(n => !n || n.unresolved.length || !n.key)) return 'conflict';
  const first = norms[0]!;
  return norms.every(n => sameTarget(n!, first)) ? first : 'conflict';
}

function fromChembl(sets: string[][] | null, idx: HgncIndex): NormalizedTarget | null | 'conflict' {
  if (!sets || !sets.length) return null;
  const genes: string[] = [];
  for (const s of sets) for (const g of s) if (!genes.includes(g)) genes.push(g);
  if (!genes.length) return null;
  if (genes.length > 3) return 'conflict';
  return normalizeTargetText(genes.join(' x '), idx);
}

export function decideDealTarget(input: FillInput, idx: HgncIndex): FillDecision {
  const existing = (input.target ?? '').trim();
  if (existing) {
    const n = normalizeTargetText(existing, idx);
    if (!n || n.unresolved.length || !n.key) return { action: 'keep', reason: 'existing target not resolvable; left as is' };
    if (n.display === existing) return { action: 'keep', target: n, reason: 'already normalized' };
    return { action: 'normalize', target: n, source: 'normalized', agreeing: ['normalized'], confidence: 'high', reason: 'existing target normalized' };
  }
  const cands: Array<[TargetSource, NormalizedTarget]> = [];
  const ch = fromChembl(input.chemblGenes, idx);
  if (ch === 'conflict') return { action: 'skip', reason: 'ChEMBL lists more than 3 targets' };
  if (ch && !ch.unresolved.length) cands.push(['chembl', ch]);
  const platform = isPlatformLike(input.asset_name);
  const tn = platform ? null : extractTargetFromText(input.asset_name, idx);
  if (tn) cands.push(['text_name', tn]);
  const tm = extractTargetFromText(input.mechanism_of_action, idx);
  if (tm) cands.push(['text_moa', tm]);
  if (!platform) {
    const pr = unanimous([...input.programTargets, ...input.drugProgramTargets], idx);
    if (pr === 'conflict') return { action: 'skip', reason: 'linked programs disagree or are unresolvable' };
    if (pr) cands.push(['program', pr]);
  }
  if (!cands.length) return { action: 'skip', reason: 'no source' };
  for (let i = 0; i < cands.length; i++) for (let j = i + 1; j < cands.length; j++) {
    if (!sameTarget(cands[i][1], cands[j][1])) return { action: 'skip', reason: `${cands[i][0]} (${cands[i][1].key}) disagrees with ${cands[j][0]} (${cands[j][1].key})` };
  }
  // Display: the most specific agreeing source (program or text keep the familiar name; ChEMBL gives symbols).
  const order: TargetSource[] = ['text_name', 'program', 'text_moa', 'chembl'];
  const chosen = order.map(s => cands.find(c => c[0] === s)).find(Boolean)!;
  const agreeing = cands.map(c => c[0]);
  // high: a curated mechanism (ChEMBL) or the deal's own words name the target. medium: only the
  // linked programs' classifier targets (about 80 % right on a hand sample; not written to deals).
  const confidence = agreeing.some(s => s !== 'program') ? 'high' : 'medium';
  return { action: 'fill', target: chosen[1], source: chosen[0], agreeing, confidence, reason: `agreeing: ${agreeing.join(', ')}` };
}

// ── ChEMBL mechanisms → gene sets ──

export interface ChemblMechanism { molecule_chembl_id: string; parent_molecule_chembl_id?: string | null; target_chembl_id: string | null }
export interface ChemblTarget { target_chembl_id: string; target_type: string; organism: string | null; genes: string[] }

/**
 * Gene sets of a molecule's mechanisms. Null (no ChEMBL evidence) when any mechanism is not a
 * single human protein (complexes, families, pathogens) or a symbol does not resolve to HGNC.
 */
export function chemblGeneSets(
  chemblId: string,
  mechanisms: readonly ChemblMechanism[],
  targets: ReadonlyMap<string, ChemblTarget>,
  idx: HgncIndex,
): string[][] | null {
  const ms = mechanisms.filter(m => m.molecule_chembl_id === chemblId || m.parent_molecule_chembl_id === chemblId);
  if (!ms.length) return null;
  const sets: string[][] = [];
  for (const m of ms) {
    const t = m.target_chembl_id ? targets.get(m.target_chembl_id) : undefined;
    if (!t || t.organism !== 'Homo sapiens' || !['SINGLE PROTEIN', 'CHIMERIC PROTEIN'].includes(t.target_type)) return null;
    const sym = t.genes.map(g => idx.symbols[normKey(g)]).find(Boolean);
    if (!sym) return null;
    sets.push([sym]);
  }
  return sets;
}
