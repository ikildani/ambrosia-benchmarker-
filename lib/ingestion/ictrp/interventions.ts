/**
 * Free-text Intervention column of the WHO ICTRP export → RegistryIntervention[].
 *
 * Shapes seen across registries:
 *   CT.gov-style    "Drug: Tirzepatide;Drug: Placebo"
 *   ChiCTR          "Experimental group:Drug A 10 mg qd;Control group:Placebo;"  /  "Case series:Nil;"
 *   CTRI            "Intervention1: DRL-9: 10 mg once daily<br>Comparator Agent: Placebo: matching tablet"
 *   ANZCTR / ISRCTN one paragraph of prose
 *   UMIN / jRCT     "Oral administration of X 100mg/day for 12 weeks"
 *
 * Each segment becomes one intervention. An explicit type prefix (Drug:,
 * Biological:, Device:, Procedure:, Behavioral:, …) wins; otherwise the type is
 * inferred: dose units, dosage forms, development codes and INN stems read as a
 * drug, procedures/devices/behavioural wording as non-drug (lib/radar/drug-name
 * helpers, the same ones the program builder uses). Only interventions typed
 * 'drug' or 'biological' let a row create a program.
 */

import type { InterventionRole, RegistryIntervention } from '@/lib/ingestion/registries/types';
import { makeIntervention } from '@/lib/ingestion/registries/shared';
import { extractCodeNames, hasInnWord, isNonDrugIntervention, isPlaceboOrGeneric } from '@/lib/radar/drug-name';

const TYPE_PREFIXES: Array<[RegExp, string]> = [
  [/^(drug|drugs|medicine|medication|pharmaceutical|investigational (medicinal )?product|imp|treatment: drugs?)$/i, 'drug'],
  [/^(biological|biologic|biologics|vaccine|cell therapy|gene therapy|genetic)$/i, 'biological'],
  [/^(combination product)$/i, 'drug'],
  [/^(radiopharmaceutical)$/i, 'drug'],
  [/^(device|devices|treatment: devices?|medical device|diagnostic test|diagnostic|diagnosis)$/i, 'device'],
  [/^(procedure|procedure\/surgery|surgery|surgical|treatment: surgery)$/i, 'procedure'],
  [/^(behavioral|behavioural|lifestyle|education|counselling|counseling|psychotherapy)$/i, 'behavioral'],
  [/^(radiation|radiotherapy)$/i, 'radiation'],
  [/^(dietary supplement|supplement|nutrition|diet|food)$/i, 'dietary supplement'],
  [/^(other|others|not applicable)$/i, 'other'],
];

const NIL_RE = /^(nil|none|n\/?a|na|no|not applicable|no intervention|nothing|-+|\.|无|無|なし|없음)\.?$/i;
const DOSE_UNIT_RE = /\b\d+(?:[.,]\d+)?\s*(?:mg|mcg|μg|µg|ug|ng|g\/kg|mg\/kg|mg\/m2|mg\/m²|iu|units?|ml\/kg)\b/i;
const DOSAGE_FORM_RE = /\b(tablets?|capsules?|injections?|infusions?|intravenous(?:ly)?|subcutaneous(?:ly)?|intramuscular(?:ly)?|oral(?:ly)?|inhal(?:ed|ation)|eye drops?|ointment|cream|gel|patch|suppositor(?:y|ies)|syrup|suspension|granules?|decoction|sachets?|vials?|nasal spray|mouthwash|lozenges?|pills?)\b|片|胶囊|注射|颗粒|口服|静脉|錠|カプセル|注射剤|투여|정제|주사/i;
const BIOLOGIC_RE = /\b(vaccine|antibody|monoclonal|mab\b|car-?t|cell therapy|stem cells?|gene therapy|aav|mrna|sirna|antisense|oligonucleotide|plasma|immunoglobulin|biosimilar|recombinant)\b|疫苗|抗体|细胞/i;
const NON_DRUG_EXTRA_RE = /\b(acupuncture|moxibustion|cupping|massage|tuina|exercise|training|education|counsel+ing|nursing|yoga|tai ?chi|qigong|physiotherapy|rehabilitation|surgery|surgical|laser|ultrasound|stimulation|tdcs|rtms|tms|questionnaire|interview|app\b|music|virtual reality|diet|follow-?up|observation|psychotherapy|cognitive behavio|mindfulness|health education)\b|针刺|针灸|艾灸|推拿|运动|护理|手术|康复|教育|心理/i;

/** Type of one segment when the registry gave none. */
export function inferInterventionType(name: string): string {
  const s = name.trim();
  if (!s) return 'unknown';
  if (BIOLOGIC_RE.test(s) || /[a-z]mab\b/i.test(s)) return 'biological';
  const hasInn = hasInnWord(s);
  // Procedure words beat code-like tokens ("Acupuncture at ST36"), never an INN.
  if (!hasInn && !DOSE_UNIT_RE.test(s) && NON_DRUG_EXTRA_RE.test(s)) return 'other';
  if (hasInn || extractCodeNames(s).length > 0) return 'drug';
  if (isNonDrugIntervention(s)) return 'other';
  if (DOSE_UNIT_RE.test(s) || DOSAGE_FORM_RE.test(s)) return 'drug';
  return 'unknown';
}

function roleFor(groupOrName: string): InterventionRole {
  const g = groupOrName.toLowerCase();
  if (/placebo|安慰剂|プラセボ|위약/.test(g)) return 'placebo';
  if (/control|comparator|reference|standard|usual care|对照|対照|대조/.test(g)) return 'comparator';
  return 'experimental';
}

function splitSegments(text: string): string[] {
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .split(/\s*(?:;|\n|；|\|)\s*/)
    .map(s => s.trim())
    .filter(Boolean);
}

/**
 * Parse the Intervention column. Group/arm prefixes ("Experimental group:",
 * "Control group:", "Intervention1:", "Comparator Agent:") set the role and are
 * dropped from the name; type prefixes ("Drug:") set the type.
 */
export function parseIctrpInterventions(text: string | null | undefined): RegistryIntervention[] {
  if (!text) return [];
  const out: RegistryIntervention[] = [];
  const seen = new Set<string>();
  for (const segment of splitSegments(text)) {
    let rest = segment;
    let type: string | null = null;
    let role: InterventionRole | null = null;
    // Peel up to three "Label:" prefixes (e.g. "Intervention1: Drug: X").
    for (let k = 0; k < 3; k++) {
      const m = /^([^:：]{1,60})[:：]\s*([\s\S]*)$/.exec(rest);
      if (!m) break;
      const label = m[1].trim();
      const typed = TYPE_PREFIXES.find(([re]) => re.test(label));
      if (typed) { type = typed[1]; rest = m[2]; continue; }
      if (/group|arm|cohort|intervention\s*\d*|comparator|control|placebo|experimental|treatment\s*\d*|组|群|군/i.test(label) && label.split(/\s+/).length <= 5) {
        const labelRole = roleFor(label);
        role = role === null || labelRole === 'placebo' ? labelRole : role;
        rest = m[2];
        continue;
      }
      if (/^case series$|^single arm$/i.test(label)) { rest = m[2]; continue; }
      break;
    }
    const name = rest.replace(/\s+/g, ' ').trim();
    if (!name || NIL_RE.test(name)) continue;
    const finalRole: InterventionRole = /placebo|安慰剂|プラセボ|위약/i.test(name) ? 'placebo' : role ?? 'experimental';
    const finalType = type ?? inferInterventionType(name);
    const iv = makeIntervention(name.slice(0, 200), finalType, finalRole);
    if (!iv) continue;
    const key = `${iv.name.toLowerCase()}|${iv.role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(iv);
    if (out.length >= 20) break;
  }
  return out;
}

/** True when at least one non-placebo intervention is a drug or biological. */
export function hasDrugIntervention(interventions: RegistryIntervention[]): boolean {
  return interventions.some(
    i => (i.type === 'drug' || i.type === 'biological') && i.role !== 'placebo' && !isPlaceboOrGeneric(i.name),
  );
}
