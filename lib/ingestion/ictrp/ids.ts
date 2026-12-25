/**
 * ICTRP TrialID → (registry, registry_id) in the exact form our own adapters
 * store, so a trial loaded from the ICTRP export and the same trial fetched
 * later by a direct adapter share one registry_trials row and one
 * company_trials key ('<REGISTRY>:<registry_id>').
 *
 *   ICTRP TrialID              registry   registry_id (as the adapter stores it)
 *   NCT01234567                —          skipped: ClinicalTrials.gov (own CT.gov sweep)
 *   EUCTR2004-000007-18-DE     —          skipped: EU CTR (own euctr adapter)
 *   CTIS2022-500030-28-01 /
 *   2022-500030-28-01          —          skipped: CTIS (own ctis adapter)
 *   ChiCTR2400081234           chictr     ChiCTR2400081234 (also legacy ChiCTR-TRC-12002345)
 *   CTRI/2023/01/048888        ctri       CTRI/2023/01/048888
 *   ACTRN12620000123456        anzctr     ACTRN12620000123456
 *   JPRN-jRCT2031210123        jrct       jRCT2031210123
 *   JPRN-UMIN000012345         umin       UMIN000012345
 *   JPRN-JapicCTI-123456       japic      JapicCTI-123456
 *   JPRN-JMA-IIA00123          jma        JMA-IIA00123
 *   KCT0001234                 cris       KCT0001234
 *   IRCT20080728001031N31      irct       IRCT20080728001031N31
 *   PACTR202301234567890       pactr      PACTR202301234567890
 *   RBR-9zzg4d                 rebec      RBR-9zzg4d
 *   DRKS00030000               drks       DRKS00030000
 *   ISRCTN12345678             isrctn     12345678 (the isrctn adapter keys digits only)
 *   TCTR20230101001            tctr       TCTR20230101001
 *   LBCTR2023015123            lbctr      LBCTR2023015123
 *   ITMCTR2023000123           itmctr     ITMCTR2023000123
 *   SLCTR/2023/012             slctr      SLCTR/2023/012
 *   RPCEC00000123              rpcec      RPCEC00000123
 *   PER-012-23                 repec      PER-012-23
 *   NL-OMON12345 / NL1234 / NTR1234  ntr  as given (upper-case)
 *
 * The prefix decides; Source_Register is only a tie-breaker for bare ids.
 */

import type { RegistryId } from '@/lib/ingestion/registries/types';

export type IdSkipReason = 'no_trial_id' | 'ctgov' | 'euctr' | 'ctis' | 'unknown_registry';

export type RoutedId =
  | { registry: RegistryId; registryId: string; skip?: undefined }
  | { registry: null; registryId: string; skip: IdSkipReason };

const RULES: Array<[RegExp, RegistryId, (m: RegExpExecArray) => string]> = [
  [/^ChiCTR[-A-Za-z]*\d{6,12}$/i, 'chictr', m => m[0].replace(/^chictr/i, 'ChiCTR')],
  [/^CTRI\/\d{4}\/\d{2,3}\/\d{5,6}$/i, 'ctri', m => m[0].toUpperCase()],
  [/^ACTRN\d{14}$/i, 'anzctr', m => m[0].toUpperCase()],
  [/^(?:JPRN-)?(jRCT[a-z]?\d{9,10})$/i, 'jrct', m => `jRCT${m[1].slice(4).replace(/^[A-Z]/, c => c.toLowerCase())}`],
  [/^(?:JPRN-)?(UMIN\d{9})$/i, 'umin', m => m[1].toUpperCase()],
  [/^(?:JPRN-)?(JapicCTI-\d{6})$/i, 'japic', m => `JapicCTI-${m[1].slice(9)}`],
  [/^(?:JPRN-)?(JMA-IIA\d{5})$/i, 'jma', m => m[1].toUpperCase()],
  [/^KCT\d{7}$/i, 'cris', m => m[0].toUpperCase()],
  [/^IRCT\d{8,14}N\d{1,4}$/i, 'irct', m => m[0].toUpperCase()],
  [/^PACTR\d{12,18}$/i, 'pactr', m => m[0].toUpperCase()],
  [/^RBR-[a-z0-9]{4,12}$/i, 'rebec', m => `RBR-${m[0].slice(4).toLowerCase()}`],
  [/^DRKS\d{8}$/i, 'drks', m => m[0].toUpperCase()],
  [/^ISRCTN(\d{8})$/i, 'isrctn', m => m[1]],
  [/^TCTR\d{11}$/i, 'tctr', m => m[0].toUpperCase()],
  [/^LBCTR\d{8,12}$/i, 'lbctr', m => m[0].toUpperCase()],
  [/^ITMCTR\d{8,12}$/i, 'itmctr', m => m[0].toUpperCase()],
  [/^SLCTR\/\d{4}\/\d{2,4}$/i, 'slctr', m => m[0].toUpperCase()],
  [/^RPCEC\d{8,9}$/i, 'rpcec', m => m[0].toUpperCase()],
  [/^PER-\d{3}-\d{2}$/i, 'repec', m => m[0].toUpperCase()],
  [/^(?:NL-OMON\d{1,6}|NL\d{1,5}|NTR\d{1,5})$/i, 'ntr', m => m[0].toUpperCase()],
];

/** Route one ICTRP TrialID. */
export function routeTrialId(trialIdRaw: string | null | undefined, sourceRegister?: string | null): RoutedId {
  const id = (trialIdRaw ?? '').replace(/\s+/g, '').trim();
  if (!id) return { registry: null, registryId: '', skip: 'no_trial_id' };
  if (/^NCT\d{8}$/i.test(id)) return { registry: null, registryId: id.toUpperCase(), skip: 'ctgov' };
  if (/^EUCTR/i.test(id) || (/^\d{4}-\d{6}-\d{2}(-[A-Z]{2,3})?$/i.test(id) && !/^\d{4}-5\d{5}-\d{2}-\d{2}$/.test(id))) {
    return { registry: null, registryId: id.toUpperCase(), skip: 'euctr' };
  }
  if (/^CTIS/i.test(id) || /^EUCT/i.test(id) || /^\d{4}-5\d{5}-\d{2}-\d{2}$/.test(id)) {
    return { registry: null, registryId: id.toUpperCase(), skip: 'ctis' };
  }
  for (const [re, registry, norm] of RULES) {
    const m = re.exec(id);
    if (m) return { registry, registryId: norm(m) };
  }
  // Source_Register as a tie-breaker for exports that drop a prefix.
  const reg = (sourceRegister ?? '').toLowerCase();
  if (/clinicaltrials\.gov|^ct\.?gov/.test(reg)) return { registry: null, registryId: id, skip: 'ctgov' };
  if (/euctr|eu clinical trials register/.test(reg)) return { registry: null, registryId: id, skip: 'euctr' };
  if (/ctis/.test(reg)) return { registry: null, registryId: id, skip: 'ctis' };
  return { registry: null, registryId: id, skip: 'unknown_registry' };
}

/** Display names for Source_Register-less rows and for the attribution line. */
export const REGISTER_LABEL: Partial<Record<RegistryId, string>> = {
  chictr: 'ChiCTR', ctri: 'CTRI', anzctr: 'ANZCTR', jrct: 'jRCT', umin: 'UMIN-CTR', japic: 'JapicCTI',
  jma: 'JMACCT', cris: 'CRiS', irct: 'IRCT', pactr: 'PACTR', rebec: 'ReBEC', drks: 'DRKS', isrctn: 'ISRCTN',
  tctr: 'TCTR', lbctr: 'LBCTR', itmctr: 'ITMCTR', slctr: 'SLCTR', rpcec: 'RPCEC', repec: 'REPEC', ntr: 'Netherlands Trial Register',
};

/** Default recruitment country when the export's Countries column is empty. */
export const REGISTRY_HOME_COUNTRY: Partial<Record<RegistryId, string>> = {
  chictr: 'CN', ctri: 'IN', jrct: 'JP', umin: 'JP', japic: 'JP', jma: 'JP', cris: 'KR', irct: 'IR',
  rebec: 'BR', drks: 'DE', tctr: 'TH', lbctr: 'LB', itmctr: 'CN', slctr: 'LK', rpcec: 'CU', repec: 'PE', ntr: 'NL',
};

/** Public detail page when the export's web_address is missing. */
export function fallbackTrialUrl(registry: RegistryId, registryId: string, ictrpTrialId: string): string {
  switch (registry) {
    case 'isrctn': return `https://www.isrctn.com/ISRCTN${registryId}`;
    case 'jrct': return `https://jrct.mhlw.go.jp/en-latest-detail/${registryId}`;
    case 'anzctr': return `https://www.anzctr.org.au/${registryId}.aspx`;
    case 'drks': return `https://drks.de/search/en/trial/${registryId}`;
    case 'rebec': return `https://ensaiosclinicos.gov.br/rg/${registryId}`;
    case 'pactr': return `https://pactr.samrc.ac.za/TrialDisplay.aspx?TrialID=${encodeURIComponent(registryId)}`;
    default: return `https://trialsearch.who.int/Trial2.aspx?TrialID=${encodeURIComponent(ictrpTrialId)}`;
  }
}
