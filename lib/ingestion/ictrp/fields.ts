/**
 * WHO ICTRP export columns → canonical field names.
 *
 * The weekly full export (CSV, or XML `<Trials_downloaded_from_ICTRP><Trial>…`)
 * names its columns like `TrialID`, `Public_title`, `Date_enrollement`, but
 * capitalisation, underscores and a few spellings drift between exports. Headers
 * are matched case- and punctuation-insensitively (`Public_title`, `public title`,
 * `PUBLIC-TITLE` and `PublicTitle` are one field).
 *
 * Personal data never leaves the parser: contact names, e-mails, phone numbers and
 * addresses (Contact_Firstname, Contact_Lastname, Contact_Address, Contact_Email,
 * Contact_Tel, Contact_Affiliation, and any other column that reads as a contact
 * field) are dropped before a row is yielded. Eligibility criteria are dropped too:
 * they are long, unused downstream and not needed for programs.
 */

export const ICTRP_FIELDS = [
  'trial_id',
  'last_refreshed_on',
  'public_title',
  'scientific_title',
  'acronym',
  'primary_sponsor',
  'date_registration',
  'date_registration3',
  'export_date',
  'source_register',
  'web_address',
  'recruitment_status',
  'other_records',
  'inclusion_agemin',
  'inclusion_agemax',
  'inclusion_gender',
  'date_enrollment',
  'target_size',
  'study_type',
  'study_design',
  'phase',
  'countries',
  'condition',
  'intervention',
  'primary_outcome',
  'results_date_posted',
  'results_date_completed',
  'results_url_link',
  'retrospective_flag',
  'bridging_flag',
  'bridged_type',
  'results_yes_no',
  'secondary_ids',
  'source_support',
  'secondary_sponsor',
] as const;

export type IctrpField = (typeof ICTRP_FIELDS)[number];

/** One parsed export row: canonical field → trimmed text (absent when empty). */
export type IctrpRow = Partial<Record<IctrpField, string>>;

/** Lower-case, BOM-free, letters and digits only. */
export function headerKey(raw: string): string {
  return raw
    .replace(/^﻿/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/** Normalized header key → canonical field. Spelling variants seen across exports included. */
const FIELD_BY_KEY: Record<string, IctrpField> = {
  trialid: 'trial_id',
  mainid: 'trial_id',
  lastrefreshedon: 'last_refreshed_on',
  lastrefreshed: 'last_refreshed_on',
  publictitle: 'public_title',
  scientifictitle: 'scientific_title',
  acronym: 'acronym',
  primarysponsor: 'primary_sponsor',
  dateregistration: 'date_registration',
  dateregistration3: 'date_registration3',
  exportdate: 'export_date',
  sourceregister: 'source_register',
  webaddress: 'web_address',
  url: 'web_address',
  recruitmentstatus: 'recruitment_status',
  otherrecords: 'other_records',
  inclusionagemin: 'inclusion_agemin',
  inclusionagemax: 'inclusion_agemax',
  inclusiongender: 'inclusion_gender',
  dateenrollement: 'date_enrollment',
  dateenrollment: 'date_enrollment',
  dateenrolment: 'date_enrollment',
  targetsize: 'target_size',
  studytype: 'study_type',
  studydesign: 'study_design',
  phase: 'phase',
  countries: 'countries',
  condition: 'condition',
  conditions: 'condition',
  intervention: 'intervention',
  interventions: 'intervention',
  primaryoutcome: 'primary_outcome',
  resultsdateposted: 'results_date_posted',
  resultsdatecompleted: 'results_date_completed',
  resultsurllink: 'results_url_link',
  retrospectiveflag: 'retrospective_flag',
  bridgingflagtruefalse: 'bridging_flag',
  bridgingflag: 'bridging_flag',
  bridgedtype: 'bridged_type',
  resultsyesno: 'results_yes_no',
  secondaryids: 'secondary_ids',
  secondaryid: 'secondary_ids',
  sourcesupport: 'source_support',
  secondarysponsor: 'secondary_sponsor',
  secondarysponsors: 'secondary_sponsor',
};

/** Columns that hold personal data or text we never keep. */
const DROPPED_KEY_RE = /^(contact|scientificcontact|publiccontact)|email|phone|telephone|^tel$|fax|firstname|lastname|address|affiliation|inclusioncriteria|exclusioncriteria/;

/** True for contact / personal-data columns (web_address is a known field, never dropped). */
export function isDroppedHeader(raw: string): boolean {
  const key = headerKey(raw);
  return !FIELD_BY_KEY[key] && DROPPED_KEY_RE.test(key);
}

/** Canonical field for a header, or null when the column is dropped or unknown. */
export function fieldForHeader(raw: string): IctrpField | null {
  const key = headerKey(raw);
  if (!key) return null;
  return FIELD_BY_KEY[key] ?? null;
}

/**
 * Builds rows from a header list: drops personal-data and unknown columns, keeps the
 * first non-empty value when two headers map to the same field.
 */
export function makeRowBuilder(headers: string[]): { build(values: string[]): IctrpRow; fields: Array<IctrpField | null>; unknown: string[] } {
  const fields = headers.map(fieldForHeader);
  const unknown = headers.filter((h, i) => fields[i] === null && !isDroppedHeader(h) && headerKey(h) !== '');
  return {
    fields,
    unknown,
    build(values: string[]): IctrpRow {
      const row: IctrpRow = {};
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i];
        if (!f) continue;
        const v = (values[i] ?? '').trim();
        if (v && row[f] === undefined) row[f] = v;
      }
      return row;
    },
  };
}
