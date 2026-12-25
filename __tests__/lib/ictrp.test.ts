/**
 * WHO ICTRP weekly export ingestion (lib/ingestion/ictrp). Synthetic fixtures
 * only (__tests__/fixtures/ictrp): no real trials, no real personal data.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { Readable } from 'stream';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CsvTokenizer,
  detectDelimiter,
  fieldForHeader,
  hasDrugIntervention,
  inferInterventionType,
  isDroppedHeader,
  mapIctrpRow,
  normalizeIctrpDate,
  normalizeIctrpPhase,
  normalizeIctrpStatus,
  normalizeIctrpStudyType,
  parseIctrpCsv,
  parseIctrpInterventions,
  parseIctrpXml,
  routeTrialId,
  runIctrpImport,
  summarize,
  trialXmlToRow,
  type IctrpRow,
} from '@/lib/ingestion/ictrp';
import { companyTrialKey } from '@/lib/ingestion/registries';
import { mapChictrPage } from '@/lib/ingestion/registries/chictr';
import { mapCtriPage } from '@/lib/ingestion/registries/ctri';
import { formatProcessedDate, trialSourceLink } from '@/lib/trials/source-link';

const FIXTURES = join(process.cwd(), '__tests__/fixtures/ictrp');
const CSV_PATH = join(FIXTURES, 'export.csv');
const XML_PATH = join(FIXTURES, 'export.xml');

async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of gen) out.push(x);
  return out;
}

/** Split a string into small chunks so every tokenizer boundary case is exercised. */
function chunked(text: string, size: number): Readable {
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size));
  return Readable.from(parts);
}

const PERSONAL = /Testperson|jane\.testperson|example\.invalid|\+00 0000|Synthetic Road|Synthetic Affiliation|aged 18\+/;

// ─── Headers ─────────────────────────────────────────────────────────────────

describe('ictrp: header mapping', () => {
  it('maps headers case- and underscore-insensitively, with spelling variants', () => {
    expect(fieldForHeader('TrialID')).toBe('trial_id');
    expect(fieldForHeader('﻿TrialID')).toBe('trial_id');
    expect(fieldForHeader('trial_id')).toBe('trial_id');
    expect(fieldForHeader('Public title')).toBe('public_title');
    expect(fieldForHeader('PUBLIC-TITLE')).toBe('public_title');
    expect(fieldForHeader('Date_enrollement')).toBe('date_enrollment');
    expect(fieldForHeader('Date_enrolment')).toBe('date_enrollment');
    expect(fieldForHeader('Bridging_flag_truefalse')).toBe('bridging_flag');
    expect(fieldForHeader('web_address')).toBe('web_address');
    expect(fieldForHeader('Something_new')).toBeNull();
  });

  it('drops contact / personal-data and eligibility columns', () => {
    for (const h of ['Contact_Firstname', 'Contact_Lastname', 'Contact_Address', 'Contact_Email', 'Contact_Tel', 'Contact_Affiliation', 'Inclusion_Criteria', 'Exclusion_Criteria']) {
      expect(fieldForHeader(h)).toBeNull();
      expect(isDroppedHeader(h)).toBe(true);
    }
    expect(isDroppedHeader('web_address')).toBe(false);
  });
});

// ─── CSV ─────────────────────────────────────────────────────────────────────

describe('ictrp: CSV parsing', () => {
  it('tokenizes quoted fields with delimiters, doubled quotes, CRLF and embedded newlines', () => {
    const tok = new CsvTokenizer(',');
    const recs = [...tok.push('a,"b,1","say ""hi""","line1\r\nline2"\r\nx,y'), ...tok.end()];
    expect(recs).toEqual([['a', 'b,1', 'say "hi"', 'line1\r\nline2'], ['x', 'y']]);
  });

  it('handles CR LF split across chunks and quotes split across chunks', () => {
    const tok = new CsvTokenizer(',');
    const recs = [...tok.push('a,"q'), ...tok.push('"'), ...tok.push('"x"\r'), ...tok.push('\nb,c'), ...tok.end()];
    expect(recs).toEqual([['a', 'q"x'], ['b', 'c']]);
  });

  it('detects comma, semicolon and tab delimiters from the header', () => {
    expect(detectDelimiter('TrialID,Public_title,Phase')).toBe(',');
    expect(detectDelimiter('TrialID;Public_title;Phase')).toBe(';');
    expect(detectDelimiter('TrialID\tPublic_title\tPhase')).toBe('\t');
    expect(detectDelimiter('"a,b";c;d')).toBe(';');
  });

  it('parses the fixture export (BOM, multiline, Chinese text) and drops contact columns', async () => {
    const text = readFileSync(CSV_PATH, 'utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const stats = { headers: [] as string[], unknownHeaders: [] as string[], ragged: 0 };
    const rows = await collect(parseIctrpCsv(chunked(text, 37), stats));
    expect(rows).toHaveLength(13);
    expect(stats.headers[0]).toBe('TrialID');
    expect(stats.unknownHeaders).toEqual([]);
    expect(stats.ragged).toBe(0);
    const chictr = rows.find(r => r.trial_id === 'ChiCTR2400081234')!;
    expect(chictr.public_title).toBe('示例药物治疗晚期实体瘤的I期研究');
    const euctr = rows.find(r => r.trial_id?.startsWith('EUCTR'))!;
    expect(euctr.phase).toBe('Human pharmacology (Phase I): yes\nTherapeutic exploratory (Phase II): no');
    const ctri = rows.find(r => r.trial_id?.startsWith('CTRI'))!;
    expect(ctri.scientific_title).toContain('"a novel"');
    expect(JSON.stringify(rows)).not.toMatch(PERSONAL);
  });

  it('reads byte streams (multi-byte UTF-8 split across Buffer chunks)', async () => {
    const bytes = readFileSync(CSV_PATH);
    const parts: Buffer[] = [];
    for (let i = 0; i < bytes.length; i += 7) parts.push(bytes.subarray(i, i + 7));
    const rows = await collect(parseIctrpCsv(Readable.from(parts)));
    expect(rows.find(r => r.trial_id === 'ChiCTR2400081234')?.public_title).toBe('示例药物治疗晚期实体瘤的I期研究');
  });

  it('accepts header variants and semicolon files', async () => {
    const csv = 'trial id;PUBLIC TITLE;source register;phase;contact email\nChiCTR2500000001;X;ChiCTR;2;a@b.invalid\n';
    const rows = await collect(parseIctrpCsv(Readable.from([csv])));
    expect(rows).toEqual([{ trial_id: 'ChiCTR2500000001', public_title: 'X', source_register: 'ChiCTR', phase: '2' }]);
  });

  it('refuses a file without a TrialID column', async () => {
    await expect(collect(parseIctrpCsv(Readable.from(['a,b\n1,2\n'])))).rejects.toThrow(/TrialID/);
  });
});

// ─── XML ─────────────────────────────────────────────────────────────────────

describe('ictrp: XML parsing', () => {
  it('streams <Trial> elements, decodes entities and CDATA, drops contacts', async () => {
    const xml = readFileSync(XML_PATH, 'utf8');
    const rows = await collect(parseIctrpXml(chunked(xml, 23)));
    expect(rows.map(r => r.trial_id)).toEqual(['ChiCTR2400081234', 'CTRI/2025/01/012345', 'NCT06000001']);
    expect(rows[0].scientific_title).toBe('A phase I study of SYN-2001 tablets &amp; friends'); // CDATA is verbatim
    expect(rows[0].public_title).toBe('示例药物治疗晚期实体瘤的I期研究');
    expect(rows[1].scientific_title).toContain('"a novel"');
    expect(JSON.stringify(rows)).not.toMatch(PERSONAL);
  });

  it('maps child elements through the header map', () => {
    expect(trialXmlToRow('<TrialID>KCT0000001</TrialID><Contact_Email>x@y.invalid</Contact_Email><Phase/><public_title>T &lt;1&gt;</public_title>'))
      .toEqual({ trial_id: 'KCT0000001', public_title: 'T <1>' });
  });
});

// ─── IDs ─────────────────────────────────────────────────────────────────────

describe('ictrp: TrialID routing', () => {
  it.each([
    ['ChiCTR2400081234', 'chictr', 'ChiCTR2400081234'],
    ['ChiCTR-TRC-12002345', 'chictr', 'ChiCTR-TRC-12002345'],
    ['CTRI/2023/01/048888', 'ctri', 'CTRI/2023/01/048888'],
    ['ACTRN12620000123456', 'anzctr', 'ACTRN12620000123456'],
    ['JPRN-jRCT2031210123', 'jrct', 'jRCT2031210123'],
    ['JPRN-jRCTs031180001', 'jrct', 'jRCTs031180001'],
    ['JPRN-UMIN000012345', 'umin', 'UMIN000012345'],
    ['JPRN-JapicCTI-123456', 'japic', 'JapicCTI-123456'],
    ['JPRN-JMA-IIA00123', 'jma', 'JMA-IIA00123'],
    ['KCT0001234', 'cris', 'KCT0001234'],
    ['IRCT20080728001031N31', 'irct', 'IRCT20080728001031N31'],
    ['PACTR202301234567890', 'pactr', 'PACTR202301234567890'],
    ['RBR-9zzg4d', 'rebec', 'RBR-9zzg4d'],
    ['DRKS00030000', 'drks', 'DRKS00030000'],
    ['ISRCTN12345678', 'isrctn', '12345678'],
    ['TCTR20230101001', 'tctr', 'TCTR20230101001'],
    ['LBCTR2023015123', 'lbctr', 'LBCTR2023015123'],
    ['ITMCTR2023000123', 'itmctr', 'ITMCTR2023000123'],
    ['SLCTR/2023/012', 'slctr', 'SLCTR/2023/012'],
    ['RPCEC00000123', 'rpcec', 'RPCEC00000123'],
    ['PER-012-23', 'repec', 'PER-012-23'],
    ['NL-OMON12345', 'ntr', 'NL-OMON12345'],
    ['NTR1234', 'ntr', 'NTR1234'],
  ])('%s → %s %s', (id, registry, registryId) => {
    expect(routeTrialId(id)).toEqual({ registry, registryId });
  });

  it.each([
    ['NCT01234567', 'ctgov'],
    ['EUCTR2004-000007-18-DE', 'euctr'],
    ['2004-000007-18', 'euctr'],
    ['CTIS2022-500030-28-01', 'ctis'],
    ['2022-500030-28-01', 'ctis'],
    ['', 'no_trial_id'],
    ['XYZ-0001', 'unknown_registry'],
  ])('%s is skipped as %s', (id, reason) => {
    expect(routeTrialId(id).skip).toBe(reason);
  });

  it('keys identically to the direct ChiCTR and CTRI adapters', () => {
    const viaAdapter = mapChictrPage({ id: 'ChiCTR2400081234', url: '', fields: { 'Registration number': 'ChiCTR2400081234' } });
    const viaIctrp = routeTrialId('ChiCTR2400081234');
    expect(companyTrialKey(viaIctrp.registry!, viaIctrp.registryId)).toBe(companyTrialKey(viaAdapter.registry, viaAdapter.registry_id));
    const ctri = mapCtriPage({ id: 'CTRI/2023/01/048888', url: '', fields: { 'CTRI Number': 'CTRI/2023/01/048888' } });
    const routed = routeTrialId('CTRI/2023/01/048888');
    expect(companyTrialKey(routed.registry!, routed.registryId)).toBe(companyTrialKey(ctri.registry, ctri.registry_id));
    // ISRCTN adapter stores digits only (registry_trials rows look like '00003567').
    expect(companyTrialKey('isrctn', routeTrialId('ISRCTN00003567').registryId)).toBe('ISRCTN:00003567');
  });
});

// ─── Phase ───────────────────────────────────────────────────────────────────

describe('ictrp: phase normalizer', () => {
  it.each([
    ['Phase 2', 'phase_2'],
    ['Phase II', 'phase_2'],
    ['2', 'phase_2'],
    ['II', 'phase_2'],
    ['Phase 2a', 'phase_2'],
    ['Phase-3', 'phase_3'],
    ['Phase 1/Phase 2', 'phase_1_2'],
    ['Phase I/II', 'phase_1_2'],
    ['Phase 1-2', 'phase_1_2'],
    ['Phase I,II', 'phase_1_2'],
    ['II-III', 'phase_2_3'],
    ['Phase 2/ Phase 3', 'phase_2_3'],
    ['Phase 4 study', 'phase_4'],
    ['Phase IV', 'phase_4'],
    ['4', 'phase_4'],
    ['Post-market', 'phase_4'],
    ['上市后药物', 'phase_4'],
    ['0', 'early_phase_1'],
    ['Phase 0', 'early_phase_1'],
    ['N/A', 'not_applicable'],
    ['N/A:0', 'not_applicable'],
    ['Not Applicable', 'not_applicable'],
    ['Not applicable', 'not_applicable'],
    ['Retrospective study', 'not_applicable'],
    ['Ⅱ期', 'phase_2'],
    ['二期', 'phase_2'],
    ['III期', 'phase_3'],
    ['第II相', 'phase_2'],
    ['第2相', 'phase_2'],
    ['第Ⅰ/Ⅱ相', 'phase_1_2'],
    ['フェーズ3', 'phase_3'],
    ['제2상', 'phase_2'],
    ['Phase ２', 'phase_2'],
    ['Bioequivalence', 'phase_1'],
    ['Human pharmacology (Phase I): yes\nTherapeutic exploratory (Phase II): yes\nTherapeutic confirmatory - (Phase III): no\nTherapeutic use (Phase IV): no', 'phase_1_2'],
    ['Human pharmacology (Phase I): no\nTherapeutic exploratory (Phase II): no\nTherapeutic confirmatory - (Phase III): yes\nTherapeutic use (Phase IV): no', 'phase_3'],
    ['Other', 'unknown'],
    ['', 'unknown'],
    [null, 'unknown'],
  ])('%p → %s', (raw, expected) => {
    expect(normalizeIctrpPhase(raw as string | null)).toBe(expected);
  });
});

// ─── Interventions, dates, status, study type ────────────────────────────────

describe('ictrp: interventions', () => {
  it('parses typed, grouped and CTRI-style segments', () => {
    expect(parseIctrpInterventions('Drug: Tirzepatide;Drug: Placebo')).toEqual([
      { name: 'Tirzepatide', type: 'drug', role: 'experimental' },
      { name: 'Placebo', type: 'drug', role: 'placebo' },
    ]);
    expect(parseIctrpInterventions('Experimental group:SYN-2001 tablets 100 mg qd;Control group:Placebo;')).toEqual([
      { name: 'SYN-2001 tablets 100 mg qd', type: 'drug', role: 'experimental' },
      { name: 'Placebo', type: 'unknown', role: 'placebo' },
    ]);
    const ctri = parseIctrpInterventions('Intervention1: SYN-77: 10 mg once daily oral tablet<br>Comparator Agent: Placebo: matching tablet');
    expect(ctri[0]).toEqual({ name: 'SYN-77: 10 mg once daily oral tablet', type: 'drug', role: 'experimental' });
    expect(ctri[1].role).toBe('placebo');
  });

  it('drops ChiCTR "Case series:Nil" and non-drug interventions do not count', () => {
    expect(parseIctrpInterventions('Case series:Nil;')).toEqual([]);
    expect(hasDrugIntervention(parseIctrpInterventions('Exercise training 3 times a week'))).toBe(false);
    expect(hasDrugIntervention(parseIctrpInterventions('Device: Synthetic stent'))).toBe(false);
    expect(hasDrugIntervention(parseIctrpInterventions('Drug: Placebo'))).toBe(false);
    expect(hasDrugIntervention(parseIctrpInterventions('Biological: SYN-VAX vaccine'))).toBe(true);
  });

  it('infers drug-like types from codes, INN stems, doses and dosage forms', () => {
    expect(inferInterventionType('ABC-1234')).toBe('drug');
    expect(inferInterventionType('pembrolizumab')).toBe('biological');
    expect(inferInterventionType('semaglutide')).toBe('drug');
    expect(inferInterventionType('Herbal extract 500 mg capsules')).toBe('drug');
    expect(inferInterventionType('Acupuncture at ST36')).toBe('other');
    expect(inferInterventionType('Health education sessions')).toBe('other');
  });
});

describe('ictrp: dates, status, study type', () => {
  it('normalizes ICTRP date spellings', () => {
    expect(normalizeIctrpDate('20240205')).toBe('2024-02-05');
    expect(normalizeIctrpDate('05/02/2024')).toBe('2024-02-05');
    expect(normalizeIctrpDate('9 December 2026')).toBe('2026-12-09');
    expect(normalizeIctrpDate('2024-03-01')).toBe('2024-03-01');
    expect(normalizeIctrpDate('June 2023')).toBe('2023-06-01');
    expect(normalizeIctrpDate('')).toBeNull();
  });
  it('maps "Not recruiting" to closed, not recruiting', () => {
    expect(normalizeIctrpStatus('Not Recruiting', null)).toBe('active_not_recruiting');
    expect(normalizeIctrpStatus('Not recruiting', '2026-06-30')).toBe('completed');
    expect(normalizeIctrpStatus('Recruiting', null)).toBe('recruiting');
    expect(normalizeIctrpStatus('Pending', null)).toBe('not_yet_recruiting');
  });
  it('classifies study types', () => {
    expect(normalizeIctrpStudyType('Interventional study')).toBe('interventional');
    expect(normalizeIctrpStudyType('Interventional clinical trial of medicinal product')).toBe('interventional');
    expect(normalizeIctrpStudyType('Observational')).toBe('observational');
    expect(normalizeIctrpStudyType('Diagnostic test')).toBe('observational');
    expect(normalizeIctrpStudyType('Epidemilogical research')).toBe('observational');
    expect(normalizeIctrpStudyType('BA/BE')).toBe('interventional');
    expect(normalizeIctrpStudyType('Expanded Access')).toBe('expanded_access');
    expect(normalizeIctrpStudyType(null)).toBeNull();
  });
});

// ─── Row mapping + skip rules ────────────────────────────────────────────────

describe('ictrp: mapIctrpRow', () => {
  let rows: IctrpRow[];
  beforeAll(async () => {
    rows = await collect(parseIctrpCsv(Readable.from([readFileSync(CSV_PATH, 'utf8')])));
  });
  const byId = (id: string) => rows.find(r => r.trial_id === id)!;

  it('applies the skip rules in order', () => {
    const reasons = Object.fromEntries(rows.map(r => {
      const m = mapIctrpRow(r);
      return [r.trial_id, m.ok ? 'ok' : m.reason];
    }));
    expect(reasons).toEqual({
      NCT06000001: 'ctgov',
      'EUCTR2024-000123-45-DE': 'euctr',
      'CTIS2024-512345-12-00': 'ctis',
      ChiCTR2400081234: 'ok',
      ChiCTR2400081235: 'no_drug_intervention',
      'CTRI/2025/01/012345': 'ok',
      ACTRN12625000123456: 'non_interventional',
      'JPRN-jRCT2031250123': 'ok',
      'JPRN-UMIN000054321': 'no_drug_intervention',
      ISRCTN12345678: 'ok',
      'XYZ-0001': 'unknown_registry',
      KCT0009999: 'ok',
      TCTR20250101001: 'ok',
    });
  });

  it('maps a ChiCTR row with WHO ICTRP provenance and no personal data', () => {
    const m = mapIctrpRow(byId('ChiCTR2400081234'), { batchId: 'batch-1' });
    expect(m.ok).toBe(true);
    const r = m.record!;
    expect(r).toMatchObject({
      registry: 'chictr',
      registry_id: 'ChiCTR2400081234',
      title: 'A phase I study of SYN-2001 tablets in advanced solid tumours',
      sponsor_name: 'Synthetic Biopharma Co., Ltd.',
      sponsor_type: 'INDUSTRY',
      phase: 'phase_1',
      status: 'recruiting',
      study_type: 'interventional',
      countries: ['CN'],
      start_date: '2024-03-01',
      first_registered: '2024-02-05',
      last_updated: '2026-12-09',
      source_url: 'https://www.chictr.org.cn/showprojEN.html?proj=999999',
      provenance: { source: 'ictrp', source_register: 'ChiCTR', processed_date: '2026-12-09', batch_id: 'batch-1' },
    });
    expect(r.secondary_ids).toEqual(['NCT06999999']);
    expect(r.collaborators).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(PERSONAL);
  });

  it('maps CTRI phase, status and ICD-labelled conditions', () => {
    const r = mapIctrpRow(byId('CTRI/2025/01/012345')).record!;
    expect(r.phase).toBe('phase_2_3');
    expect(r.status).toBe('completed');
    expect(r.conditions).toEqual(['E11- Type 2 diabetes mellitus']);
    expect(r.countries).toEqual(['IN']);
    expect(r.source_url).toBe('http://ctri.nic.in/Clinicaltrials/pmaindet2.php?trialid=1');
  });

  it('strips the JPRN- prefix, keys ISRCTN by digits, swaps a CRiS industry funder in as sponsor', () => {
    const jrct = mapIctrpRow(byId('JPRN-jRCT2031250123')).record!;
    expect([jrct.registry, jrct.registry_id, jrct.phase, jrct.countries]).toEqual(['jrct', 'jRCT2031250123', 'phase_2', ['JP']]);
    const isrctn = mapIctrpRow(byId('ISRCTN12345678')).record!;
    expect([isrctn.registry, isrctn.registry_id, isrctn.source_url]).toEqual(['isrctn', '12345678', 'https://www.isrctn.com/ISRCTN12345678']);
    const cris = mapIctrpRow(byId('KCT0009999')).record!;
    expect(cris.sponsor_name).toBe('Synthetic Pharmaceutical Co., Ltd.');
    expect(cris.sponsor_type).toBe('INDUSTRY');
    expect(cris.collaborators).toContain('Synthetic National University Hospital');
    expect(cris.countries).toEqual(['KR']);
  });

  it('honours the registry filter', () => {
    const m = mapIctrpRow(byId('ChiCTR2400081234'), { registries: new Set(['ctri']) });
    expect(m).toMatchObject({ ok: false, reason: 'registry_filter', registry: 'chictr' });
  });

  it('falls back to the export date, then the CLI date, for the processed date', () => {
    const base = { trial_id: 'TCTR20250101002', study_type: 'Interventional', intervention: 'Drug: SYN-1 10 mg' };
    expect(mapIctrpRow({ ...base, export_date: '15/12/2026' }).record!.provenance!.processed_date).toBe('2026-12-15');
    expect(mapIctrpRow(base, { processedDate: '2026-12-20' }).record!.provenance!.processed_date).toBe('2026-12-20');
  });
});

// ─── Import runner ───────────────────────────────────────────────────────────

describe('ictrp: runIctrpImport', () => {
  it('dry run without a database counts per registry and writes nothing', async () => {
    const result = await runIctrpImport({ file: CSV_PATH, dryRun: true, supabase: null });
    expect(result.rowsRead).toBe(13);
    expect(result.format).toBe('csv');
    expect(result.exportDateMax).toBe('2026-12-15');
    const s = summarize(result) as Record<string, Record<string, unknown>>;
    expect(s.ctgov).toMatchObject({ rows: 1, skipped: { ctgov: 1 } });
    expect(s.chictr).toMatchObject({ rows: 2, drug_rows: 1, industry: 1, skipped: { no_drug_intervention: 1 } });
    expect(s.ctri).toMatchObject({ rows: 1, drug_rows: 1, industry: 1, program_keys_upper_bound: 1 });
    expect(s.anzctr).toMatchObject({ rows: 1, drug_rows: 0, skipped: { non_interventional: 1 } });
    expect(s.unknown).toMatchObject({ rows: 1, skipped: { unknown_registry: 1 } });
  });

  it('dry run on XML gives the same mapping', async () => {
    const result = await runIctrpImport({ file: XML_PATH, dryRun: true, supabase: null });
    expect(result.format).toBe('xml');
    expect(Object.keys(result.byRegistry).sort()).toEqual(['chictr', 'ctgov', 'ctri']);
  });

  it('applies --registry and --limit', async () => {
    const result = await runIctrpImport({ file: CSV_PATH, dryRun: true, supabase: null, registries: ['ctri'], limit: 6 });
    expect(result.rowsRead).toBe(6);
    expect(result.byRegistry.chictr.skipped.registry_filter).toBe(2);
    expect(result.byRegistry.ctri.drugRows).toBe(1);
  });

  it('dry run with a readable database reports ids already held, never writing', async () => {
    const ops: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const from = (table: string): any => {
      const q: Record<string, unknown> = { table, filters: [] as unknown[] };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = {
        select: () => b, eq: (c: string, v: unknown) => { (q.filters as unknown[]).push([c, v]); return b; },
        in: (c: string, v: unknown) => { (q.filters as unknown[]).push([c, v]); return b; }, limit: () => b,
        insert: () => { ops.push(`insert:${table}`); return b; }, upsert: () => { ops.push(`upsert:${table}`); return b; },
        update: () => { ops.push(`update:${table}`); return b; },
        then(resolve: (v: unknown) => unknown) {
          const reg = (q.filters as Array<[string, unknown]>).find(f => f[0] === 'registry')?.[1];
          if (table === 'registry_trials' && reg === 'ctri') return Promise.resolve({ data: [{ registry_id: 'CTRI/2025/01/012345', data_source: null }], error: null }).then(resolve);
          if (table === 'registry_trials' && reg === 'jrct') return Promise.resolve({ data: [{ registry_id: 'jRCT2031250123', data_source: 'ictrp' }], error: null }).then(resolve);
          if (table === 'company_trials') return Promise.resolve({ data: [{ nct_id: 'NCT06999999' }], error: null }).then(resolve);
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return b;
    };
    const supabase = { from } as unknown as SupabaseClient;
    const result = await runIctrpImport({ file: CSV_PATH, dryRun: true, supabase });
    expect(ops).toEqual([]);
    expect(result.dbReadable).toBe(true);
    expect(result.byRegistry.ctri.knownDirect).toBe(1);
    expect(result.byRegistry.jrct.knownIctrp).toBe(1);
    expect(result.byRegistry.chictr.bridgedNct).toBe(1);
    expect(result.byRegistry.chictr.programKeys.size).toBe(0);
  });

  it('a real run refuses to write without migration 216', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const from = (table: string): any => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = {
        _cols: '',
        select(c: string) { b._cols = c; return b; }, limit: () => b,
        then(resolve: (v: unknown) => unknown) {
          const missing = /data_source/.test(b._cols) || table === 'ictrp_import_batches';
          return Promise.resolve({ data: [], error: missing ? { message: `column ${table}.data_source does not exist` } : null }).then(resolve);
        },
      };
      return b;
    };
    await expect(runIctrpImport({ file: CSV_PATH, dryRun: false, supabase: { from } as unknown as SupabaseClient })).rejects.toThrow(/migration 216/);
  });
});

// ─── Display attribution ─────────────────────────────────────────────────────

describe('trial source link + WHO ICTRP attribution', () => {
  it('links CT.gov rows to CT.gov without attribution', () => {
    expect(trialSourceLink({ nct_id: 'NCT01234567' })).toEqual({ href: 'https://clinicaltrials.gov/study/NCT01234567', label: 'NCT01234567', registerName: 'CT.gov', attribution: null });
  });
  it('links ICTRP rows to the original registry and shows the processed date', () => {
    const l = trialSourceLink({ nct_id: 'CHICTR:ChiCTR2400081234', registry: 'chictr', source_url: 'https://www.chictr.org.cn/showprojEN.html?proj=1', data_source: 'ictrp', source_register: 'ChiCTR', ictrp_processed_date: '2026-12-09' });
    expect(l).toEqual({ href: 'https://www.chictr.org.cn/showprojEN.html?proj=1', label: 'ChiCTR2400081234', registerName: 'ChiCTR', attribution: 'Source: WHO ICTRP (processed Dec 9, 2026)' });
    expect(l.attribution).not.toMatch(/logo|emblem/i);
  });
  it('builds registry pages for direct rows without a stored url', () => {
    expect(trialSourceLink({ nct_id: 'ISRCTN:00003567' }).href).toBe('https://www.isrctn.com/ISRCTN00003567');
    expect(trialSourceLink({ nct_id: 'ISRCTN:00003567' }).label).toBe('ISRCTN00003567');
    expect(trialSourceLink({ nct_id: 'HEALTH_CANADA:49125' }).href).toBeNull();
    expect(trialSourceLink({ nct_id: 'TCTR:TCTR20250101001' }).href).toBe('https://trialsearch.who.int/Trial2.aspx?TrialID=TCTR20250101001');
  });
  it('formats processed dates US-style', () => {
    expect(formatProcessedDate('2026-12-21')).toBe('Dec 21, 2026');
    expect(formatProcessedDate(null)).toBeNull();
  });
});
