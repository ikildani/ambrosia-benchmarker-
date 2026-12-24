/**
 * Phase normalizer for the WHO ICTRP export. Every registry writes its own
 * vocabulary into the one Phase column:
 *
 *   "Phase 2", "Phase II", "2", "II", "Phase 1/Phase 2", "Phase I/II", "Phase 1-2",
 *   "Phase 2a", "Phase 4 study", "Phase-3", "Phase 2/ Phase 3" (CTRI),
 *   "Phase I,II" (UMIN), "0" / "Phase 0" (ChiCTR), "N/A", "Not Applicable",
 *   "Post-market" / "Post marketing" (ChiCTR, jRCT), "Retrospective study",
 *   "Human pharmacology (Phase I): yes\nTherapeutic exploratory (Phase II): no…"
 *   (EU-style checklists), "Bioequivalence", Chinese "Ⅱ期" / "二期" / "上市后药物",
 *   Japanese "第II相" / "第2相" / "フェーズ3", Korean "제2상", full-width digits
 *   and roman numerals (Ⅰ Ⅱ Ⅲ Ⅳ).
 *
 * Output is the company_trials.phase CHECK vocabulary. Combined phases win
 * over single ones (1/2 → phase_1_2, 2/3 → phase_2_3).
 */

import type { CompanyTrialPhase } from '@/lib/ingestion/registries/types';
import { mapRegistryPhase } from '@/lib/ingestion/registries/shared';

const CJK_NUMERAL: Record<string, string> = {
  '〇': '0', '零': '0', '一': '1', '二': '2', '三': '3', '四': '4',
  'Ⅰ': 'I', 'Ⅱ': 'II', 'Ⅲ': 'III', 'Ⅳ': 'IV', 'ⅰ': 'I', 'ⅱ': 'II', 'ⅲ': 'III', 'ⅳ': 'IV',
};

/** Full-width ASCII → ASCII, CJK numerals and roman-numeral glyphs → ASCII. */
function foldGlyphs(s: string): string {
  return s
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[〇零一二三四ⅠⅡⅢⅣⅰⅱⅲⅳ]/g, ch => CJK_NUMERAL[ch] ?? ch);
}

/** EU-style checklist: keep only the phases marked yes. */
function checklistPhases(s: string): string | null {
  if (!/\(phase\s*[iv1-4]+\)\s*:\s*(yes|no)/i.test(s)) return null;
  const yes: string[] = [];
  const re = /\(phase\s*([iv1-4]+)\)\s*:\s*yes/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) yes.push(m[1]);
  return yes.length > 0 ? `phase ${yes.join('/')}` : '';
}

export function normalizeIctrpPhase(raw: string | null | undefined): CompanyTrialPhase {
  if (raw === null || raw === undefined) return 'unknown';
  let s = foldGlyphs(String(raw)).replace(/\s+/g, ' ').trim();
  if (!s) return 'unknown';

  const checklist = checklistPhases(s);
  if (checklist !== null) {
    if (!checklist) return 'unknown';
    s = checklist;
  }

  const lower = s.toLowerCase();
  // Explicit "not applicable" / "other" spellings (ChiCTR "N/A:0", "Not Applicable", "NA", "none").
  if (/^(n\/?a|na|none|nil|not applicable|not specified|not stated|n\/?a\s*:\s*0|該当せず|해당없음|不适用)\.?$/.test(lower)) return 'not_applicable';
  if (/^(unknown|other|others|其它|其他|unspecified)\.?$/.test(lower)) return 'unknown';
  // Post-marketing / Phase IV wording without a number.
  if (/post[- ]?market|postmarket|上市后|市販後|製造販売後|시판\s*후/.test(lower)) return 'phase_4';
  if (/retrospective|observational|diagnostic|basic science/.test(lower) && !/phase|\d/.test(lower)) return 'not_applicable';
  // Phase 0 / exploratory IND / microdose.
  if (/^(phase\s*)?0$|phase\s*0\b|\b0期|第0相|microdos/.test(lower)) return 'early_phase_1';

  // Chinese "期", Japanese "相", Korean "상" markers become a "phase N" token.
  const marked = s
    .replace(/(?:第|제)?\s*([0-9]|IV|III|II|I)\s*[ABab]?\s*(?:期|相|상)/g, ' phase $1 ')
    .replace(/フェーズ\s*/g, ' phase ')
    // "Phase I,II" / "Phase 2-3" / "II-III" / "1 to 2": make every separator a slash.
    .replace(/\s*(?:,|-|–|—|\bto\b|&|\band\b|\+)\s*(?=(?:phase\s*)?(?:[0-9]|iv|iii|ii|i)\b)/gi, '/');

  const mapped = mapRegistryPhase(marked);
  if (mapped !== 'unknown') return mapped;
  if (/bio-?equivalence|bioavailability|\bba\/be\b|\bbe study\b/.test(lower)) return 'phase_1';
  return 'unknown';
}
