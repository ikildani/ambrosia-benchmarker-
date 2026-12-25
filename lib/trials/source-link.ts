/**
 * Where a trial row links to, and the attribution line shown next to it.
 * Pure and client-safe (used by the asset brief table, the asset modal and the
 * printable brief).
 *
 *   NCT01234567                      → ClinicalTrials.gov
 *   company_trials.source_url set    → that page (direct adapters, WHO ICTRP web_address)
 *   '<REGISTRY>:<id>' without a url  → the registry's public page where it has a stable
 *                                      pattern, else the WHO ICTRP trial page
 *
 * Rows loaded from the WHO ICTRP export (data_source = 'ictrp') carry the attribution
 * the signed WHO terms require: "Source: WHO ICTRP (processed <date>)", text only
 * (no WHO name beyond attribution, no emblem), linking to the original registry record.
 */

export interface TrialSourceFields {
  nct_id: string;
  registry?: string | null;
  source_url?: string | null;
  data_source?: string | null;
  source_register?: string | null;
  ictrp_processed_date?: string | null;
}

export interface TrialSourceLink {
  /** Public page for the trial, or null when none is known. */
  href: string | null;
  /** Visible id: the registry-native id without our '<REGISTRY>:' prefix. */
  label: string;
  /** Short registry name for the link ("CT.gov", "ChiCTR", …). */
  registerName: string;
  /** Required attribution for WHO ICTRP rows; null otherwise. */
  attribution: string | null;
}

const REGISTER_NAMES: Record<string, string> = {
  ctgov: 'CT.gov', ctis: 'CTIS', euctr: 'EU CTR', isrctn: 'ISRCTN', anzctr: 'ANZCTR', drks: 'DRKS', rebec: 'ReBEC',
  pactr: 'PACTR', mytrial: 'MyTrial', irct: 'IRCT', health_canada: 'Health Canada', mfds: 'MFDS', jrct: 'jRCT',
  cde: 'CDE', chictr: 'ChiCTR', ctri: 'CTRI', cris: 'CRiS', umin: 'UMIN-CTR', japic: 'JapicCTI', jma: 'JMACCT',
  tctr: 'TCTR', lbctr: 'LBCTR', itmctr: 'ITMCTR', slctr: 'SLCTR', rpcec: 'RPCEC', repec: 'REPEC', ntr: 'NTR',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-12-21" → "Dec 21, 2026" (US style, no time zone shift). */
export function formatProcessedDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return null;
  return `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${Number(m[3])}, ${m[1]}`;
}

export function ictrpAttribution(processedDate: string | null | undefined): string {
  const d = formatProcessedDate(processedDate);
  return d ? `Source: WHO ICTRP (processed ${d})` : 'Source: WHO ICTRP';
}

function registryPage(registry: string, id: string): string | null {
  switch (registry) {
    case 'isrctn': return `https://www.isrctn.com/ISRCTN${id.replace(/^ISRCTN/i, '')}`;
    case 'jrct': return `https://jrct.mhlw.go.jp/en-latest-detail/${encodeURIComponent(id)}`;
    case 'anzctr': return `https://www.anzctr.org.au/${encodeURIComponent(id)}.aspx`;
    case 'drks': return `https://drks.de/search/en/trial/${encodeURIComponent(id)}`;
    case 'rebec': return `https://ensaiosclinicos.gov.br/rg/${encodeURIComponent(id)}`;
    case 'ctis': return `https://euclinicaltrials.eu/ctis-public/view/${encodeURIComponent(id)}`;
    case 'euctr': return `https://www.clinicaltrialsregister.eu/ctr-search/search?query=${encodeURIComponent(id)}`;
    case 'cde': return `http://www.chinadrugtrials.org.cn/clinicaltrials.searchlist.dhtml?keywords=${encodeURIComponent(id)}`;
    case 'health_canada':
    case 'mfds':
    case 'mytrial':
      return null;
    default:
      return `https://trialsearch.who.int/Trial2.aspx?TrialID=${encodeURIComponent(id)}`;
  }
}

export function trialSourceLink(t: TrialSourceFields): TrialSourceLink {
  const key = String(t.nct_id ?? '').trim();
  const isIctrp = t.data_source === 'ictrp';
  const attribution = isIctrp ? ictrpAttribution(t.ictrp_processed_date) : null;
  if (/^NCT\d{8}$/i.test(key)) {
    return { href: `https://clinicaltrials.gov/study/${key.toUpperCase()}`, label: key.toUpperCase(), registerName: 'CT.gov', attribution };
  }
  const m = /^([A-Z_]+):(.+)$/.exec(key);
  const registry = (t.registry ?? m?.[1] ?? '').toLowerCase();
  const id = m ? m[2] : key;
  const label = registry === 'isrctn' && /^\d{8}$/.test(id) ? `ISRCTN${id}` : id;
  const registerName = (isIctrp && t.source_register) || REGISTER_NAMES[registry] || registry.toUpperCase() || 'Registry';
  const url = t.source_url && /^https?:\/\//i.test(t.source_url) ? t.source_url : null;
  return { href: url ?? (registry ? registryPage(registry, id) : null), label, registerName, attribution };
}
