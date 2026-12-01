/**
 * Deal target normalization (HGNC-based, deterministic).
 *
 * normalizeTargetText('HER2') → genes ['ERBB2'], display 'HER2 (ERBB2)', key 'ERBB2'.
 * The display keeps the familiar name first so text matching on the old value ('her2') still works
 * (lib/brief/comp-set.ts matches tokens against deals.target), and adds the HGNC symbol(s).
 *
 * Resolution order per part: curated BD names (CURATED) → HGNC approved symbol → HGNC previous
 * symbol (unique) → HGNC alias symbol (unique). Ambiguous aliases never resolve. Pathogen and
 * other non-gene targets (influenza hemagglutinin, RSV F) resolve through CURATED to a
 * canonical label with no gene; anything else stays unresolved (never guessed).
 *
 * Index data: data/hgnc-target-index.json, a subset of the HGNC complete set (protein-coding,
 * approved) restricted to the symbols our targets resolve to. Regenerate with
 * `scripts/deal-target-backfill.ts --hgnc <hgnc_complete_set.txt> --write-index`.
 */

export interface HgncGene { symbol: string; name: string; family: string | null }

export interface HgncIndex {
  /** normalized key → symbol, for approved symbols. */
  symbols: Record<string, string>;
  /** normalized key → symbols, previous symbols. */
  prev: Record<string, string[]>;
  /** normalized key → symbols, alias symbols. */
  alias: Record<string, string[]>;
  genes: Record<string, HgncGene>;
}

export interface NormalizedTarget {
  /** HGNC symbols, in the order the parts appeared (bispecifics keep both arms). */
  genes: string[];
  /** Canonical non-gene labels (e.g. 'influenza HA'). */
  labels: string[];
  /** Target family: curated family or the most specific HGNC gene group of the first gene. */
  family: string | null;
  /** Value for deals.target. */
  display: string;
  /** Stable grouping key: genes (or labels) joined by ' x '. */
  key: string;
  /** Parts that resolved to nothing. Non-empty → the target is not normalized. */
  unresolved: string[];
}

/** Uppercase, Greek letters spelled, punctuation and spaces removed. */
export function normKey(s: string): string {
  return s
    .replace(/[αΑ]/g, 'A').replace(/[βΒ]/g, 'B').replace(/[γΓ]/g, 'G').replace(/[δΔ]/g, 'D').replace(/[κΚ]/g, 'K')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

interface Curated { genes?: string[]; label?: string; family?: string }

/**
 * Curated BD names. Keys are normKey() of the name as written in deal and program records.
 * Families group targets a buyer treats as one niche (e.g. the incretin receptors).
 */
const C = (genes: string[], family?: string): Curated => ({ genes, family });
const L = (label: string, family: string): Curated => ({ label, family });
export const CURATED: Readonly<Record<string, Curated>> = Object.freeze({
  PD1: C(['PDCD1'], 'PD-1/PD-L1'), PDL1: C(['CD274'], 'PD-1/PD-L1'), PDCD1: C(['PDCD1'], 'PD-1/PD-L1'),
  CD3: C(['CD3E'], 'CD3 T-cell engager'), CD3E: C(['CD3E'], 'CD3 T-cell engager'), CD3EPSILON: C(['CD3E'], 'CD3 T-cell engager'),
  HER2: C(['ERBB2'], 'ERBB family'), HER3: C(['ERBB3'], 'ERBB family'), EGFR: C(['EGFR'], 'ERBB family'),
  CLDN182: C(['CLDN18'], 'Claudins'), CLAUDIN182: C(['CLDN18'], 'Claudins'), CLDN6: C(['CLDN6'], 'Claudins'),
  TROP2: C(['TACSTD2']), B7H3: C(['CD276'], 'B7 family'), B7H4: C(['VTCN1'], 'B7 family'), NECTIN4: C(['NECTIN4']),
  BCMA: C(['TNFRSF17']), APRIL: C(['TNFSF13']), BAFF: C(['TNFSF13B']), TL1A: C(['TNFSF15']), OX40: C(['TNFRSF4']), OX40L: C(['TNFSF4']),
  KRASG12C: C(['KRAS'], 'RAS'), KRASG12D: C(['KRAS'], 'RAS'), KRASG12V: C(['KRAS'], 'RAS'), PANKRAS: C(['KRAS'], 'RAS'), RAS: L('RAS', 'RAS'),
  BCRABL: C(['ABL1']), BCRABL1: C(['ABL1']),
  GLUCOCORTICOIDRECEPTOR: C(['NR3C1']), ESTROGENRECEPTOR: C(['ESR1']), ERALPHA: C(['ESR1']), PROGESTERONERECEPTOR: C(['PGR']), ANDROGENRECEPTOR: C(['AR']),
  VITAMINDRECEPTOR: C(['VDR']), MINERALOCORTICOIDRECEPTOR: C(['NR3C2']), THRB: C(['THRB']), THRBETA: C(['THRB']), FXR: C(['NR1H4']),
  SERT: C(['SLC6A4']), NET: C(['SLC6A2']), DAT: C(['SLC6A3']),
  COX2: C(['PTGS2']), COX1: C(['PTGS1']), AT1RECEPTOR: C(['AGTR1']), AT1R: C(['AGTR1']),
  PDE5: C(['PDE5A'], 'PDE'), PDE4: L('PDE4 family', 'PDE'), PDE4B: C(['PDE4B'], 'PDE'), PDE3: L('PDE3 family', 'PDE'), PDE10A: C(['PDE10A'], 'PDE'),
  GABAA: L('GABA-A receptor', 'GABA-A receptor'), GABAARECEPTOR: L('GABA-A receptor', 'GABA-A receptor'), NMDARECEPTOR: L('NMDA receptor', 'NMDA receptor'), NMDA: L('NMDA receptor', 'NMDA receptor'),
  OX2R: C(['HCRTR2'], 'Orexin receptors'), OX1R: C(['HCRTR1'], 'Orexin receptors'), OREXIN2RECEPTOR: C(['HCRTR2'], 'Orexin receptors'),
  AMYLOIDBETA: C(['APP'], 'Amyloid'), ABETA: C(['APP'], 'Amyloid'), AMYLOIDB: C(['APP'], 'Amyloid'), TAU: C(['MAPT']), ALPHASYNUCLEIN: C(['SNCA']), ASYNUCLEIN: C(['SNCA']),
  IGE: C(['IGHE']), PI3KDELTA: C(['PIK3CD'], 'PI3K'), PI3KALPHA: C(['PIK3CA'], 'PI3K'), PI3KD: C(['PIK3CD'], 'PI3K'),
  FACTORXA: C(['F10'], 'Coagulation factors'), FXA: C(['F10'], 'Coagulation factors'), FACTORXI: C(['F11'], 'Coagulation factors'), FXI: C(['F11'], 'Coagulation factors'), FACTORXIA: C(['F11'], 'Coagulation factors'),
  THROMBIN: C(['F2'], 'Coagulation factors'), F2THROMBIN: C(['F2'], 'Coagulation factors'), PLASMINOGEN: C(['PLG']),
  MEK: L('MEK', 'MAPK pathway'), MEK1: C(['MAP2K1'], 'MAPK pathway'), RAF: L('RAF', 'MAPK pathway'), BRAFV600E: C(['BRAF'], 'MAPK pathway'),
  BETA2ADRENERGICRECEPTOR: C(['ADRB2']), B2AR: C(['ADRB2']), INSULINRECEPTOR: C(['INSR']),
  CGRP: C(['CALCA'], 'CGRP pathway'), CGRPRECEPTOR: C(['CALCRL'], 'CGRP pathway'),
  GLP1: C(['GLP1R'], 'Incretin receptors'), GLP1RECEPTOR: C(['GLP1R'], 'Incretin receptors'), GLP1R: C(['GLP1R'], 'Incretin receptors'),
  GIP: C(['GIPR'], 'Incretin receptors'), GIPR: C(['GIPR'], 'Incretin receptors'), GIPRECEPTOR: C(['GIPR'], 'Incretin receptors'),
  GLUCAGON: C(['GCGR'], 'Incretin receptors'), GLUCAGONRECEPTOR: C(['GCGR'], 'Incretin receptors'), GCGR: C(['GCGR'], 'Incretin receptors'),
  GLP2: C(['GLP2R'], 'Incretin receptors'), AMYLIN: C(['CALCR'], 'Amylin receptors'), AMYLINRECEPTOR: C(['CALCR'], 'Amylin receptors'),
  IL4RA: C(['IL4R'], 'IL-4/IL-13'), IL4RALPHA: C(['IL4R'], 'IL-4/IL-13'), IL13: C(['IL13'], 'IL-4/IL-13'),
  IL17: C(['IL17A'], 'IL-17'), IL17A: C(['IL17A'], 'IL-17'), IL23: C(['IL23A'], 'IL-12/IL-23'), IL23P19: C(['IL23A'], 'IL-12/IL-23'), IL23P40: C(['IL12B'], 'IL-12/IL-23'), IL12: C(['IL12B'], 'IL-12/IL-23'),
  IL6: C(['IL6'], 'IL-6'), IL6R: C(['IL6R'], 'IL-6'), TSLP: C(['TSLP']), IL2: C(['IL2']), IL15: C(['IL15']), IL1B: C(['IL1B']), IL1BETA: C(['IL1B']),
  TNF: C(['TNF']), TNFALPHA: C(['TNF']), TNFA: C(['TNF']), VEGF: C(['VEGFA'], 'VEGF'), VEGFA: C(['VEGFA'], 'VEGF'), ANG2: C(['ANGPT2']),
  FCRN: C(['FCGRT']), C5: C(['C5'], 'Complement'), C3: C(['C3'], 'Complement'), FACTORB: C(['CFB'], 'Complement'), C1S: C(['C1S'], 'Complement'),
  PCSK9: C(['PCSK9'], 'Lipid targets'), LPA: C(['LPA'], 'Lipid targets'), LPLITTLEA: C(['LPA'], 'Lipid targets'), ANGPTL3: C(['ANGPTL3'], 'Lipid targets'), APOC3: C(['APOC3'], 'Lipid targets'),
  TTR: C(['TTR']), TRANSTHYRETIN: C(['TTR']), FRALPHA: C(['FOLR1']), FOLATERECEPTORALPHA: C(['FOLR1']), FRA: C(['FOLR1']),
  NAV17: C(['SCN9A'], 'Sodium channels'), NAV18: C(['SCN10A'], 'Sodium channels'), P2X3: C(['P2RX3']), KCNQ: L('Kv7 (KCNQ) channels', 'Potassium voltage-gated channels'), KV7: L('Kv7 (KCNQ) channels', 'Potassium voltage-gated channels'),
  PPARALPHA: C(['PPARA'], 'PPAR'), PPARDELTA: C(['PPARD'], 'PPAR'), PPARGAMMA: C(['PPARG'], 'PPAR'),
  JAK: L('JAK family', 'JAK'), JAK1: C(['JAK1'], 'JAK'), JAK2: C(['JAK2'], 'JAK'), TYK2: C(['TYK2'], 'JAK'), BTK: C(['BTK']),
  CD20: C(['MS4A1']), CD19: C(['CD19']), CD38: C(['CD38']), CD47: C(['CD47']), GPRC5D: C(['GPRC5D']), DLL3: C(['DLL3']), FGFR: L('FGFR family', 'Fibroblast growth factor receptor family'),
  SSTR: L('somatostatin receptors', 'Somatostatin receptors'), SSTR2: C(['SSTR2'], 'Somatostatin receptors'), PSMA: C(['FOLH1']), FAP: C(['FAP']), CEACAM5: C(['CEACAM5']), CDH6: C(['CDH6']), CDH17: C(['CDH17']),
  CTLA4: C(['CTLA4']), LAG3: C(['LAG3']), TIGIT: C(['TIGIT']), TIM3: C(['HAVCR2']), CD40: C(['CD40']), CD40L: C(['CD40LG']), CD137: C(['TNFRSF9']), '41BB': C(['TNFRSF9']), ICOS: C(['ICOS']),
  STING: C(['STING1']), NLRP3: C(['NLRP3']), RIPK1: C(['RIPK1']), IRAK4: C(['IRAK4']), KIT: C(['KIT']), MET: C(['MET']), CMET: C(['MET']), HGF: C(['HGF']), AXL: C(['AXL']),
  ROCK: L('ROCK', 'Rho associated coiled-coil containing protein kinase family'), JNK: L('JNK', 'Mitogen-activated protein kinase 8-10 (JNK) family'), P38MAPK: C(['MAPK14']), PKC: L('PKC', 'PKC'), CALCINEURIN: L('calcineurin', 'Calcineurin'), IMPDH: L('IMPDH', 'Inosine monophosphate dehydrogenase family'),
  SOLUBLEGUANYLATECYCLASE: L('soluble guanylate cyclase', 'Soluble guanylate cyclases'), SGC: L('soluble guanylate cyclase', 'Soluble guanylate cyclases'), KATPCHANNEL: L('KATP channel', 'Potassium inwardly rectifying channel subfamily J'), THYMIDYLATESYNTHASE: C(['TYMS']), TUBULIN: L('tubulin', 'Tubulins'),
  TOPOISOMERASEI: C(['TOP1']), TOP1: C(['TOP1']), DNMT1: C(['DNMT1']), PARP: L('PARP', 'PARP'), PARP1: C(['PARP1'], 'PARP'), CDK46: C(['CDK4'], 'CDK'), CDK4: C(['CDK4'], 'CDK'), CDK2: C(['CDK2'], 'CDK'),
  MENIN: C(['MEN1']), EZH2: C(['EZH2']), BCL2: C(['BCL2']), MCL1: C(['MCL1']), SHP2: C(['PTPN11']), SOS1: C(['SOS1']), MTAPPRMT5: C(['PRMT5']), PRMT5: C(['PRMT5']), WRN: C(['WRN']), POLQ: C(['POLQ']),
  HISTAMINEH1RECEPTOR: C(['HRH1']), H1RECEPTOR: C(['HRH1']), D2: C(['DRD2'], 'Dopamine receptors'), D2RECEPTOR: C(['DRD2'], 'Dopamine receptors'), D1: C(['DRD1'], 'Dopamine receptors'),
  MUSCARINICM1: C(['CHRM1'], 'Muscarinic receptors'), M1: C(['CHRM1'], 'Muscarinic receptors'), M4: C(['CHRM4'], 'Muscarinic receptors'), M1M4: C(['CHRM1', 'CHRM4'], 'Muscarinic receptors'),
  '5HT2A': C(['HTR2A'], 'Serotonin receptors'), '5HT1A': C(['HTR1A'], 'Serotonin receptors'), '5HT3': C(['HTR3A'], 'Serotonin receptors'), '5HT4': C(['HTR4'], 'Serotonin receptors'),
  PROSTAGLANDINFRECEPTOR: C(['PTGFR']), MELANOCORTIN4RECEPTOR: C(['MC4R']), MC4R: C(['MC4R']), GNRH: C(['GNRHR']), GNRHRECEPTOR: C(['GNRHR']), LHRH: C(['GNRHR']), LHRHRECEPTOR: C(['GNRHR']),
  KAPPAOPIOIDRECEPTOR: C(['OPRK1'], 'Opioid receptors'), MUOPIOIDRECEPTOR: C(['OPRM1'], 'Opioid receptors'), OPIOIDRECEPTOR: L('opioid receptors', 'Opioid receptors'),
  TF: C(['F3'], 'Coagulation factors'), TISSUEFACTOR: C(['F3'], 'Coagulation factors'), SST2: C(['SSTR2']), SSTR2A: C(['SSTR2']),
  NTCP: C(['SLC10A1']), FCGRIIB: C(['FCGR2B']), CD32B: C(['FCGR2B']), PKLR: C(['PKLR']), PYRUVATEKINASER: C(['PKLR']),
  GD2: L('GD2 ganglioside', 'Glycolipid antigens'), GLOBOH: L('Globo H', 'Glycolipid antigens'),
  INFLUENZAHEMAGGLUTININ: L('influenza HA', 'Viral antigens'), INFLUENZAHA: L('influenza HA', 'Viral antigens'), HEMAGGLUTININ: L('influenza HA', 'Viral antigens'),
  SARSCOV2SPIKE: L('SARS-CoV-2 spike', 'Viral antigens'), SARSCOV2SPIKEPROTEIN: L('SARS-CoV-2 spike', 'Viral antigens'), SPIKEPROTEIN: L('SARS-CoV-2 spike', 'Viral antigens'),
  RSVFPROTEIN: L('RSV F', 'Viral antigens'), RSVF: L('RSV F', 'Viral antigens'), RSVFUSIONPROTEIN: L('RSV F', 'Viral antigens'), PREFRSV: L('RSV F', 'Viral antigens'),
  HMPVFPROTEIN: L('hMPV F', 'Viral antigens'), VZVGLYCOPROTEINE: L('VZV gE', 'Viral antigens'), CMVGB: L('CMV gB', 'Viral antigens'), CMVPENTAMER: L('CMV pentamer', 'Viral antigens'),
  HBSAG: L('HBV surface antigen', 'Viral antigens'), HEPATITISBSURFACEANTIGEN: L('HBV surface antigen', 'Viral antigens'), HPVL1CAPSIDPROTEIN: L('HPV L1', 'Viral antigens'),
  RABIESVIRUSGLYCOPROTEIN: L('rabies G', 'Viral antigens'), HPV16E6: L('HPV16 E6/E7', 'Viral antigens'), HPV16E7: L('HPV16 E6/E7', 'Viral antigens'), E7: L('HPV16 E6/E7', 'Viral antigens'),
  HIVREVERSETRANSCRIPTASE: L('HIV reverse transcriptase', 'Viral enzymes'), HIV1REVERSETRANSCRIPTASE: L('HIV reverse transcriptase', 'Viral enzymes'),
  HIVINTEGRASE: L('HIV integrase', 'Viral enzymes'), HIVPROTEASE: L('HIV protease', 'Viral enzymes'), HIV1PROTEASE: L('HIV protease', 'Viral enzymes'), HIVCAPSID: L('HIV capsid', 'Viral enzymes'),
  NS3: L('HCV NS3', 'Viral enzymes'), HCVNS3: L('HCV NS3', 'Viral enzymes'), NS5A: L('HCV NS5A', 'Viral enzymes'), NS5B: L('HCV NS5B', 'Viral enzymes'), HCVNS5BPOLYMERASE: L('HCV NS5B', 'Viral enzymes'),
  HBVPOLYMERASE: L('HBV polymerase', 'Viral enzymes'), HBVCAPSID: L('HBV core', 'Viral enzymes'), HBVCORE: L('HBV core', 'Viral enzymes'), '3CLPROTEASE': L('SARS-CoV-2 3CL protease', 'Viral enzymes'),
  PNEUMOCOCCALPOLYSACCHARIDE: L('pneumococcal polysaccharide', 'Bacterial antigens'), DNAGYRASE: L('DNA gyrase', 'Bacterial targets'), PENICILLINBINDINGPROTEINS: L('penicillin-binding proteins', 'Bacterial targets'),
  BETALACTAMASE: L('beta-lactamase', 'Bacterial targets'), '50SRIBOSOMALSUBUNIT': L('bacterial 50S ribosome', 'Bacterial targets'), '30SRIBOSOMALSUBUNIT': L('bacterial 30S ribosome', 'Bacterial targets'),
  TOPOISOMERASEIV: L('topoisomerase IV', 'Bacterial targets'),
});

/**
 * Curated families that group across HGNC gene groups the way buyers do (PD-1 with PD-L1, the three
 * incretin receptors). Other curated families defer to the HGNC gene group so FGFR and FGFR2 agree.
 */
const NICHE_FAMILIES = new Set(['JAK', 'PDE', 'GABA-A receptor', 'NMDA receptor', 'Somatostatin receptors', 'Opioid receptors', 'Orexin receptors', 'Muscarinic receptors', 'Serotonin receptors', 'Dopamine receptors', 'Sodium channels', 'PPAR', 'PI3K', 'CDK', 'Claudins', 'ERBB family', 'B7 family', 'Tubulins', 'PARP', 'PKC', 'Calcineurin', 'PD-1/PD-L1', 'CD3 T-cell engager', 'Incretin receptors', 'Amylin receptors', 'IL-4/IL-13', 'IL-12/IL-23', 'IL-17', 'IL-6', 'Complement', 'Lipid targets', 'Coagulation factors', 'Amyloid', 'CGRP pathway', 'MAPK pathway', 'RAS', 'VEGF', 'Viral antigens', 'Viral enzymes', 'Bacterial antigens', 'Bacterial targets', 'Glycolipid antigens']);

const GENERIC_GROUP_RE = /domain containing|zinc fingers?|repeat containing|motif containing|^C2 domain|containing protein kinases$|^Protein phosphatase catalytic subunits$/i;

let GENE_NICHE: Map<string, string> | null = null;
/** gene → curated niche family (first curated entry that lists the gene with a niche family). */
function geneNicheFamily(): Map<string, string> {
  if (GENE_NICHE) return GENE_NICHE;
  GENE_NICHE = new Map();
  for (const c of Object.values(CURATED)) {
    if (!c.family || !NICHE_FAMILIES.has(c.family)) continue;
    for (const g of c.genes ?? []) if (!GENE_NICHE.has(g)) GENE_NICHE.set(g, c.family);
  }
  return GENE_NICHE;
}

/** Generic HGNC gene groups that do not describe a druggable family. */
const GENERIC_GROUPS = new Set(['CD molecules', 'MicroRNA protein coding host genes', 'V-set domain containing', 'C2-set domain containing', 'C1-set domain containing', 'Minor histocompatibility antigens', 'Receptor ligands', 'I-set domain containing', 'Fibronectin type III domain containing', 'Immunoglobulin like domain containing', 'Ankyrin repeat domain containing', 'Zinc fingers C2H2-type', 'EF-hand domain containing', 'Pleckstrin homology domain containing', 'SH2 domain containing', 'PDZ domain containing', 'Seven-transmembrane receptors']);

export function familyFromGroups(groups: string): string | null {
  const list = groups.replace(/^"|"$/g, '').split('|').map(s => s.trim()).filter(Boolean);
  return list.find(g => !GENERIC_GROUPS.has(g) && !GENERIC_GROUP_RE.test(g)) ?? null;
}

/** Build the index from the HGNC complete set TSV (protein-coding, approved). */
export function buildHgncIndex(tsv: string): HgncIndex {
  const lines = tsv.split('\n');
  const head = lines[0].split('\t');
  const col = (n: string) => head.indexOf(n);
  const [iSym, iName, iGroup, iStatus, iAlias, iPrev, iGrp] = ['symbol', 'name', 'locus_group', 'status', 'alias_symbol', 'prev_symbol', 'gene_group'].map(col);
  const idx: HgncIndex = { symbols: {}, prev: {}, alias: {}, genes: {} };
  const add = (m: Record<string, string[]>, k: string, s: string) => { if (!k) return; const l = m[k] ?? (m[k] = []); if (!l.includes(s)) l.push(s); };
  for (const line of lines.slice(1)) {
    const f = line.split('\t');
    if (f.length < head.length / 2 || f[iStatus] !== 'Approved' || f[iGroup] !== 'protein-coding gene') continue;
    const sym = f[iSym];
    idx.symbols[normKey(sym)] = sym;
    idx.genes[sym] = { symbol: sym, name: f[iName], family: familyFromGroups(f[iGrp] ?? '') };
    for (const p of (f[iPrev] ?? '').replace(/"/g, '').split('|')) if (p) add(idx.prev, normKey(p), sym);
    for (const a of (f[iAlias] ?? '').replace(/"/g, '').split('|')) if (a) add(idx.alias, normKey(a), sym);
  }
  return idx;
}

/** Keep only what `symbolsUsed` needs (for the committed subset). */
export function subsetIndex(idx: HgncIndex, keys: Iterable<string>): HgncIndex {
  const keep = new Set<string>();
  const out: HgncIndex = { symbols: {}, prev: {}, alias: {}, genes: {} };
  for (const k of keys) {
    if (idx.symbols[k]) { out.symbols[k] = idx.symbols[k]; keep.add(idx.symbols[k]); }
    if (idx.prev[k]) { out.prev[k] = idx.prev[k]; idx.prev[k].forEach(s => keep.add(s)); }
    if (idx.alias[k]) { out.alias[k] = idx.alias[k]; idx.alias[k].forEach(s => keep.add(s)); }
  }
  for (const c of Object.values(CURATED)) for (const g of c.genes ?? []) keep.add(g);
  for (const s of keep) if (idx.genes[s]) out.genes[s] = idx.genes[s];
  return out;
}

const PART_SPLIT = /\s+x\s+|\s*×\s*|\s*\/\s*|\s*,\s*|\s+and\s+|\s*\+\s*|\s*;\s*/i;

function stripDecorations(p: string): string[] {
  const base = p.trim().replace(/^anti[-\s]?/i, '').replace(/\s*\((?:[^)]*)\)\s*$/, '').trim();
  const out = [base];
  // Never strip "receptor": "ghrelin receptor" is GHSR, not the ligand GHRL. Receptors resolve via CURATED or a symbol.
  const noSuffix = base.replace(/\s+(protein|antigen|inhibitor|agonist|antagonist)s?$/i, '').trim();
  if (noSuffix !== base) out.push(noSuffix);
  return out;
}

/** One part → curated / HGNC hit. */
/** Names that HGNC resolves to an unrelated gene in drug-target usage (PKR = pyruvate kinase R or protein kinase R; RASP = reactive aldehyde species). */
const AMBIGUOUS = new Set(['PKR', 'RASP', 'AMP', 'HRD', 'NOX', 'SP', 'MAG', 'APOA', 'CAP', 'PAF', 'ER', 'PR', 'AR1', 'CRF', 'MCH', 'SCF', 'NGF1', 'HSP', 'MMP', 'TLR', 'HDAC', 'PDE', 'CDK', 'PARP2A']);

export function resolvePart(part: string, idx: HgncIndex, opts: { allowAlias?: boolean } = {}): { genes: string[]; label?: string; family?: string } | null {
  // allowAlias false = strict (free text): curated names and approved symbols only.
  const allowAlias = opts.allowAlias ?? true;
  for (const cand of stripDecorations(part)) {
    const k = normKey(cand);
    if (!k) continue;
    const cur = CURATED[k];
    if (cur) return { genes: cur.genes ?? [], label: cur.label, family: cur.family };
    if (AMBIGUOUS.has(k)) return null;
    if (idx.symbols[k]) return { genes: [idx.symbols[k]] };
    if (allowAlias && idx.prev[k]?.length === 1) return { genes: [idx.prev[k][0]] };
    if (allowAlias && idx.alias[k]?.length === 1 && k.length >= 3) return { genes: [idx.alias[k][0]] };
  }
  return null;
}

/** Same target for agreement checks: a shared gene or label, or the same family. */
export function sameTarget(a: NormalizedTarget, b: NormalizedTarget): boolean {
  if (a.key && a.key === b.key) return true;
  if (a.genes.some(g => b.genes.includes(g)) || a.labels.some(l => b.labels.includes(l))) return true;
  return !!a.family && a.family === b.family;
}

/** Family key for grouping: curated family, else HGNC gene group of the first gene, else the key. */
export function familyKey(n: NormalizedTarget): string {
  return n.family ?? n.key;
}

/** Normalize a stored or extracted target string. Null for empty input. */
export function normalizeTargetText(text: string | null | undefined, idx: HgncIndex, opts: { allowAlias?: boolean } = {}): NormalizedTarget | null {
  const raw = (text ?? '').trim().replace(/\s+/g, ' ');
  if (!raw || /^(undisclosed|unknown|n\/?a|none|null|not disclosed|multiple|various)$/i.test(raw)) return null;
  // An already-normalized display 'HER2 (ERBB2)': resolve from the parenthesized symbols.
  const parenM = /^(.*\S)\s*\(([A-Z0-9-]+(?: x [A-Z0-9-]+)*)\)$/.exec(raw);
  const paren = parenM && parenM[2].split(' x ').every(sym => idx.genes[sym] || idx.symbols[normKey(sym)] === sym) ? parenM : null;
  const parts = (paren ? paren[2] : raw).split(PART_SPLIT).map(s => s.trim()).filter(Boolean);
  const genes: string[] = [];
  const labels: string[] = [];
  const unresolved: string[] = [];
  let family: string | null = null;
  for (const p of parts) {
    const r = resolvePart(p, idx, opts);
    if (!r) { unresolved.push(p); continue; }
    for (const g of r.genes) if (!genes.includes(g)) genes.push(g);
    if (r.label && !labels.includes(r.label)) labels.push(r.label);
    if (!family) {
      // Family is a function of the gene, never of the spelling ('HER2' and 'ERBB2' share one family).
      const g0 = r.genes[0];
      family = g0 ? (geneNicheFamily().get(g0) ?? idx.genes[g0]?.family ?? r.family ?? null) : (r.family ?? null);
    }
  }
  const keyParts = genes.length ? genes : labels;
  const key = keyParts.join(' x ');
  const familiar = paren ? paren[1].trim() : raw;
  let display = raw;
  if (!unresolved.length && genes.length) {
    // Keep the stored text when it already names every symbol ('CTLA-4', 'IRAK-4', 'RPE65 (visual cycle enzyme)').
    const toks = new Set<string>();
    for (const m of familiar.matchAll(/[A-Za-z0-9αβγδκ]+(?:[-.][A-Za-z0-9αβγδκ]+)*/g)) { toks.add(normKey(m[0])); for (const p of m[0].split(/[-.]/)) toks.add(normKey(p)); }
    const named = genes.every(g => toks.has(normKey(g)));
    display = named ? raw : `${familiar} (${genes.join(' x ')})`;
  } else if (!unresolved.length && labels.length) {
    display = familiar;
  }
  return { genes, labels, family, display, key, unresolved };
}

// ── Text extraction (asset name / mechanism of action) ──

/** Tokens that look like gene symbols but are not targets in deal text. */
const TEXT_STOP = new Set(['ADC', 'ADCS', 'RNA', 'DNA', 'MRNA', 'SIRNA', 'ASO', 'CAR', 'TCE', 'LNP', 'AAV', 'IND', 'FDA', 'EMA', 'NDA', 'BLA', 'USA', 'CEO', 'API', 'GMP', 'IPO', 'NHS', 'NIH', 'ALS', 'MS', 'IBD', 'COPD', 'NASH', 'MASH', 'CNS', 'GI', 'HIV', 'HBV', 'HCV', 'RSV', 'CMV', 'HPV', 'TB', 'CAT', 'SET', 'ACE', 'MET', 'NET', 'ART', 'CELL', 'GENE', 'SMA', 'DMD', 'AML', 'CLL', 'ALL', 'NSCLC', 'SCLC', 'CRC', 'HCC', 'RCC', 'TNBC', 'PK', 'PD', 'IV', 'SC', 'XR', 'ER', 'SR', 'LA', 'OTC', 'RX', 'UK', 'EU', 'US', 'JP', 'CN', 'KR', 'AI', 'ML', 'IP', 'R', 'D', 'BID', 'QD', 'TID', 'MAB', 'NK', 'IGG', 'IGG1', 'IGG4', 'FC', 'SCFV', 'VHH', 'TCR', 'TIL', 'MSC', 'IPSC', 'CRISPR', 'PROTAC', 'GLP', 'ORAL', 'TOPICAL', 'II', 'III', 'IA', 'IB', 'HR', 'PFS', 'OS', 'ORR', 'CR', 'DLT', 'MTD', 'SOC', 'POC', 'LOI', 'MOU', 'CDA', 'IIT', 'ODD', 'BTD', 'RMAT', 'PRIME', 'SPA', 'ICH', 'GLP1RA', 'TKI', 'MAPK', 'PI3K', 'RAS', 'TNF', 'IL', 'ANTI']);

/** Phrases in which a curated name or symbol is the target: "anti-X", "X inhibitor", "targeting X", "X-targeted", "X ADC", etc. */
const TEXT_PATTERNS: RegExp[] = [
  /\banti[-\s]([A-Za-z0-9.αβγ-]{2,15})\b/g,
  /\btarget(?:ing|s|ed)?\s+(?:the\s+)?([A-Za-z0-9.αβγ-]{2,15})\b/g,
  /\b([A-Za-z0-9.αβγ-]{2,15})[-\s](?:targeted|targeting|directed|specific)\b/g,
  /\b([A-Za-z0-9.αβγ-]{2,15})\s+(?:receptor\s+)?(?:inhibitors?|agonists?|antagonists?|degraders?|blockers?|modulators?|antibod(?:y|ies)|ADCs?|bispecifics?|CAR-T|siRNA|ASO)\b/g,
  /\b([A-Za-z0-9.αβγ-]{2,15})[-\s]?(?:x|×)[-\s]?([A-Za-z0-9.αβγ-]{2,15})\s+(?:bispecific|T-cell engager|TCE)/g,
  /\bbispecific\s+(?:antibody\s+)?\(?([A-Za-z0-9.αβγ-]{2,15})\s*[/x×]\s*([A-Za-z0-9.αβγ-]{2,15})\b/g,
  /\b([A-Za-z0-9.αβγ-]{2,15})\s*\/\s*([A-Za-z0-9.αβγ-]{2,15})\s+(?:bispecific|dual|antibod(?:y|ies)|ADCs?)\b/g,
];

const TEXT_EXCLUDED_GENES = new Set(['TUBB', 'TOP1', 'TOP2A']);
const TEXT_EXCLUDED_LABELS = new Set(['tubulin']);

function looksLikeSymbol(tok: string): boolean {
  // Gene-like: has a digit, or is all caps of length >= 3; never a stop word.
  const k = normKey(tok);
  if (k.length < 2 || TEXT_STOP.has(k)) return false;
  if (CURATED[k]) return true;
  return /\d/.test(tok) ? /[A-Za-z]/.test(tok) : (tok === tok.toUpperCase() && k.length >= 3);
}

/**
 * Extract a target from free text (asset name, mechanism of action). Only names that sit in a
 * targeting phrase and resolve through CURATED or a unique HGNC symbol count; when two different
 * targets are named (outside an explicit bispecific "X x Y" phrase), nothing is returned.
 */
export function extractTargetFromText(text: string | null | undefined, idx: HgncIndex): NormalizedTarget | null {
  const t = (text ?? '').trim();
  if (!t) return null;
  const found: string[][] = [];
  for (const re of TEXT_PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(t); m; m = re.exec(t)) {
      const toks = m.slice(1).filter(Boolean);
      if (!toks.every(looksLikeSymbol)) continue;
      // Text never resolves through HGNC alias symbols ("AMP", "HRD" are aliases of unrelated genes),
      // and ADC payload targets (tubulin, TOP1) are not the program's target.
      const res = toks.map(tok => resolvePart(tok, idx, { allowAlias: false }));
      if (res.some(r => !r || (!r.genes.length && !r.label) || r.genes.some(g => TEXT_EXCLUDED_GENES.has(g)) || (r.label && TEXT_EXCLUDED_LABELS.has(r.label)))) continue;
      found.push(toks);
    }
  }
  if (!found.length) return null;
  const norms = found.map(toks => normalizeTargetText(toks.join(' x '), idx, { allowAlias: false })).filter((n): n is NormalizedTarget => !!n && !n.unresolved.length);
  const keys = new Set(norms.map(n => n.key));
  if (keys.size !== 1) return null;
  return norms[0];
}
