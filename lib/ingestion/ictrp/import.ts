/**
 * WHO ICTRP weekly full-export import (Search & Evaluation universe growth).
 *
 * Streams the export (CSV or XML, optionally .gz), maps each row with
 * mapIctrpRow, and — on a real run — writes the surviving rows in batches
 * through ingestRegistryRecords, the path every registry adapter uses
 * (registry_trials → company_trials → trial_interventions; the hourly
 * asset-universe indexer and radar_refresh_programs turn them into programs).
 *
 * Never overwrites what our own adapters fetched: a (registry, registry_id)
 * already in registry_trials with data_source IS NULL (a direct fetch) is
 * skipped as `known_direct`. Rows loaded from an earlier ICTRP export are
 * refreshed in place. NCT / EUCTR / CTIS rows are skipped at routing.
 *
 * WHO terms (signed commercial-user terms): every written row carries
 * data_source='ictrp', source_register and ictrp_processed_date (migration 216),
 * which the product shows as "Source: WHO ICTRP (processed <date>)". The raw
 * export is never stored whole: registry_trials.raw keeps a field-level subset
 * without contacts or eligibility text.
 */

import { createReadStream } from 'fs';
import { createGunzip } from 'zlib';
import type { Readable } from 'stream';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  getRegistryAdapter,
  ingestRegistryRecords,
  normalizeSponsorName,
  type AnyRegistryAdapter,
  type ResolvedCompany,
} from '@/lib/ingestion/registries';
import { companyTrialKey, nctIdsOf, primaryIntervention } from '@/lib/ingestion/registries/shared';
import type { RegistryId, RegistryRecord } from '@/lib/ingestion/registries/types';
import { parseIctrpCsv, type IctrpCsvStats } from './csv';
import { parseIctrpXml } from './xml';
import type { IctrpRow } from './fields';
import { REGISTRY_HOME_COUNTRY } from './ids';
import { mapIctrpRow, normalizeIctrpDate } from './map';

export type IctrpFormat = 'csv' | 'xml';

export interface RegistryStats {
  rows: number;
  skipped: Record<string, number>;
  /** Interventional rows with a non-placebo drug/biological intervention. */
  drugRows: number;
  industry: number;
  academicOrGov: number;
  cro: number;
  noSponsor: number;
  /** Already in registry_trials from our own adapter (skipped, never overwritten). */
  knownDirect: number;
  /** Already in registry_trials from an earlier ICTRP export (refreshed). */
  knownIctrp: number;
  /** An NCT secondary id already in company_trials: the mapper bridges instead of creating. */
  bridgedNct: number;
  /** Distinct (sponsor, primary drug) among new, non-CRO, sponsored candidate rows. Upper bound on new programs. */
  programKeys: Set<string>;
  written: { stored: number; mapped: number; bridged: number; skipped: number; companiesCreated: number; errors: number };
}

export interface IctrpImportOptions {
  file: string;
  format?: IctrpFormat;
  dryRun: boolean;
  limit?: number | null;
  registries?: string[] | null;
  /** YYYY-MM-DD WHO processed/export date for the batch; else read from the rows' Export_date. */
  processedDate?: string | null;
  batchSize?: number;
  supabase?: SupabaseClient | null;
  log?: (line: string) => void;
}

export interface IctrpImportResult {
  file: string;
  format: IctrpFormat;
  dryRun: boolean;
  rowsRead: number;
  duplicatesInFile: number;
  batchId: string | null;
  exportDateMin: string | null;
  exportDateMax: string | null;
  headers: string[];
  unknownHeaders: string[];
  byRegistry: Record<string, RegistryStats>;
  errors: string[];
  dbReadable: boolean;
}

function emptyStats(): RegistryStats {
  return {
    rows: 0, skipped: {}, drugRows: 0, industry: 0, academicOrGov: 0, cro: 0, noSponsor: 0,
    knownDirect: 0, knownIctrp: 0, bridgedNct: 0, programKeys: new Set(),
    written: { stored: 0, mapped: 0, bridged: 0, skipped: 0, companiesCreated: 0, errors: 0 },
  };
}

export function detectFormat(file: string, firstBytes?: string): IctrpFormat {
  const f = file.toLowerCase().replace(/\.gz$/, '');
  if (f.endsWith('.xml')) return 'xml';
  if (f.endsWith('.csv') || f.endsWith('.txt') || f.endsWith('.tsv')) return 'csv';
  return firstBytes && /^\s*(﻿)?\s*</.test(firstBytes) ? 'xml' : 'csv';
}

/** Byte stream for a path; .gz is decompressed on the fly. */
export function openStream(file: string): Readable {
  const raw = createReadStream(file, { highWaterMark: 1 << 20 });
  return file.toLowerCase().endsWith('.gz') ? raw.pipe(createGunzip()) : raw;
}

export function parseIctrpStream(source: Readable | AsyncIterable<string | Buffer>, format: IctrpFormat, csvStats?: IctrpCsvStats): AsyncGenerator<IctrpRow> {
  return format === 'xml' ? parseIctrpXml(source) : parseIctrpCsv(source, csvStats);
}

/**
 * Registries without an adapter have no countryScope for sponsor-company
 * geography; give the mapper a stand-in that only carries the home country
 * (resolveSponsorCompany reads nothing else from the adapter).
 */
function adapterFor(registry: RegistryId): AnyRegistryAdapter | null {
  const real = getRegistryAdapter(registry);
  if (real) return real;
  const home = REGISTRY_HOME_COUNTRY[registry];
  return home ? ({ registry, countryScope: [home] } as unknown as AnyRegistryAdapter) : null;
}

function programKey(r: RegistryRecord): string | null {
  const drug = primaryIntervention(r.interventions);
  if (!drug || !r.sponsor_name) return null;
  const d = drug.name.toLowerCase().replace(/\s+/g, ' ').replace(/\s*\d+(\.\d+)?\s*(mg|mcg|µg|ug|g|ml|iu)\b.*$/i, '').trim();
  return `${normalizeSponsorName(r.sponsor_name)}\u0000${d}`;
}

interface KnownLookup {
  direct: Set<string>;
  ictrp: Set<string>;
  bridgedNct: Set<string>;
}

/** Which keys of this batch are already stored, and by whom; which NCT bridges exist. Read-only. */
async function lookupKnown(supabase: SupabaseClient, records: RegistryRecord[], errors: string[]): Promise<KnownLookup> {
  const out: KnownLookup = { direct: new Set(), ictrp: new Set(), bridgedNct: new Set() };
  const byRegistry = new Map<string, string[]>();
  for (const r of records) {
    const list = byRegistry.get(r.registry) ?? [];
    list.push(r.registry_id);
    byRegistry.set(r.registry, list);
  }
  for (const [registry, ids] of byRegistry) {
    for (let i = 0; i < ids.length; i += 200) {
      const slice = ids.slice(i, i + 200);
      let res = await supabase.from('registry_trials').select('registry_id, data_source').eq('registry', registry).in('registry_id', slice);
      if (res.error && /data_source/.test(res.error.message)) {
        // Migration 216 not applied: every stored row is a direct fetch.
        res = await supabase.from('registry_trials').select('registry_id').eq('registry', registry).in('registry_id', slice) as typeof res;
      }
      if (res.error) { errors.push(`registry_trials lookup ${registry}: ${res.error.message}`); continue; }
      for (const row of (res.data ?? []) as Array<{ registry_id: string; data_source?: string | null }>) {
        const key = companyTrialKey(registry as RegistryId, String(row.registry_id));
        if (row.data_source === 'ictrp') out.ictrp.add(key);
        else out.direct.add(key);
      }
    }
  }
  const ncts = Array.from(new Set(records.flatMap(r => nctIdsOf(r.secondary_ids))));
  for (let i = 0; i < ncts.length; i += 200) {
    const { data, error } = await supabase.from('company_trials').select('nct_id').in('nct_id', ncts.slice(i, i + 200));
    if (error) { errors.push(`company_trials nct lookup: ${error.message}`); continue; }
    for (const row of data ?? []) out.bridgedNct.add(String(row.nct_id).toUpperCase());
  }
  return out;
}

/** Real runs need migration 216: abort rather than write rows without WHO attribution. */
export async function assertProvenanceSchema(supabase: SupabaseClient): Promise<void> {
  const checks: Array<[string, string]> = [
    ['registry_trials', 'data_source, source_register, ictrp_processed_date, ictrp_batch_id'],
    ['company_trials', 'source_url, data_source, source_register, ictrp_processed_date, ictrp_batch_id'],
    ['ictrp_import_batches', 'id, export_date, processed_date, status'],
  ];
  for (const [table, cols] of checks) {
    const { error } = await supabase.from(table).select(cols).limit(1);
    if (error) throw new Error(`migration 216 not applied (${table}: ${error.message}); refusing to write ICTRP rows without WHO attribution columns`);
  }
}

export async function runIctrpImport(opts: IctrpImportOptions): Promise<IctrpImportResult> {
  const log = opts.log ?? (() => undefined);
  const supabase = opts.supabase ?? null;
  const batchSize = Math.max(50, opts.batchSize ?? 500);
  const registries = opts.registries && opts.registries.length > 0 ? new Set(opts.registries.map(r => r.toLowerCase())) : null;
  const format = opts.format ?? detectFormat(opts.file);
  const csvStats: IctrpCsvStats = { headers: [], unknownHeaders: [], ragged: 0 };
  const result: IctrpImportResult = {
    file: opts.file, format, dryRun: opts.dryRun, rowsRead: 0, duplicatesInFile: 0, batchId: null,
    exportDateMin: null, exportDateMax: null, headers: [], unknownHeaders: [], byRegistry: {}, errors: [],
    dbReadable: false,
  };
  const stats = (registry: string) => (result.byRegistry[registry] ??= emptyStats());

  if (supabase) {
    const { error } = await supabase.from('registry_trials').select('id').limit(1);
    result.dbReadable = !error;
    if (error) result.errors.push(`database not readable: ${error.message}`);
  }
  if (!opts.dryRun) {
    if (!supabase || !result.dbReadable) throw new Error('real run needs a readable database');
    await assertProvenanceSchema(supabase);
    const { data, error } = await supabase
      .from('ictrp_import_batches')
      .insert({ file_name: opts.file.split('/').pop(), processed_date: opts.processedDate ?? null, status: 'running' })
      .select('id')
      .single();
    if (error || !data) throw new Error(`could not record the import batch: ${error?.message ?? 'no id'}`);
    result.batchId = String((data as { id: string }).id);
  }

  const seen = new Set<string>();
  const companyCache = new Map<string, ResolvedCompany | null>();
  let pending: RegistryRecord[] = [];

  const flush = async () => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    let known: KnownLookup = { direct: new Set(), ictrp: new Set(), bridgedNct: new Set() };
    if (supabase && result.dbReadable) known = await lookupKnown(supabase, batch, result.errors);
    const toWrite = new Map<string, RegistryRecord[]>();
    for (const r of batch) {
      const s = stats(r.registry);
      const key = companyTrialKey(r.registry, r.registry_id);
      if (known.direct.has(key)) { s.knownDirect++; continue; }
      if (known.ictrp.has(key)) s.knownIctrp++;
      const bridged = nctIdsOf(r.secondary_ids).some(n => known.bridgedNct.has(n));
      if (bridged) s.bridgedNct++;
      else if (r.sponsor_name && r.sponsor_type !== 'CRO' && !known.ictrp.has(key)) {
        const pk = programKey(r);
        if (pk) s.programKeys.add(pk);
      }
      const list = toWrite.get(r.registry) ?? [];
      list.push(r);
      toWrite.set(r.registry, list);
    }
    if (opts.dryRun || !supabase) return;
    for (const [registry, records] of toWrite) {
      const ingest = await ingestRegistryRecords(supabase, records, { adapter: adapterFor(registry as RegistryId), companyCache });
      const w = stats(registry).written;
      w.stored += ingest.stored; w.mapped += ingest.mapped; w.bridged += ingest.bridged;
      w.skipped += ingest.skipped; w.companiesCreated += ingest.companiesCreated; w.errors += ingest.errors.length;
      for (const e of ingest.errors.slice(0, 3)) result.errors.push(`${registry}: ${e}`);
      if (ingest.droppedColumns.length > 0) result.errors.push(`${registry}: columns dropped by the database: ${ingest.droppedColumns.join(', ')}`);
    }
  };

  const source = openStream(opts.file);
  try {
    for await (const row of parseIctrpStream(source, format, csvStats)) {
      if (opts.limit && result.rowsRead >= opts.limit) break;
      result.rowsRead++;
      const exportDate = normalizeIctrpDate(row.export_date);
      if (exportDate) {
        if (!result.exportDateMin || exportDate < result.exportDateMin) result.exportDateMin = exportDate;
        if (!result.exportDateMax || exportDate > result.exportDateMax) result.exportDateMax = exportDate;
      }
      const mapped = mapIctrpRow(row, { batchId: result.batchId, processedDate: opts.processedDate ?? null, registries });
      const s = stats(mapped.registry);
      s.rows++;
      if (!mapped.ok) {
        s.skipped[mapped.reason] = (s.skipped[mapped.reason] ?? 0) + 1;
        continue;
      }
      const r = mapped.record;
      // WHO terms (b): never write an ICTRP row without the date WHO processed it
      // (migration 216 enforces this with a CHECK as well).
      if (!r.provenance?.processed_date) {
        s.skipped.no_processed_date = (s.skipped.no_processed_date ?? 0) + 1;
        continue;
      }
      const key = companyTrialKey(r.registry, r.registry_id);
      if (seen.has(key)) {
        result.duplicatesInFile++;
        s.skipped.duplicate_in_file = (s.skipped.duplicate_in_file ?? 0) + 1;
        continue;
      }
      seen.add(key);
      s.drugRows++;
      if (!r.sponsor_name) s.noSponsor++;
      else if (r.sponsor_type === 'CRO') s.cro++;
      else if (r.sponsor_type === 'INDUSTRY') s.industry++;
      else if (r.sponsor_type !== 'UNKNOWN') s.academicOrGov++;
      pending.push(r);
      if (pending.length >= batchSize) {
        await flush();
        if (result.rowsRead % (batchSize * 20) < batchSize) log(`${new Date().toISOString()} read ${result.rowsRead} rows`);
      }
    }
    await flush();
  } finally {
    source.destroy();
  }
  result.headers = csvStats.headers;
  result.unknownHeaders = csvStats.unknownHeaders;

  if (!opts.dryRun && supabase && result.batchId) {
    const { error } = await supabase
      .from('ictrp_import_batches')
      .update({
        status: result.errors.length > 0 ? 'completed_with_errors' : 'completed',
        finished_at: new Date().toISOString(),
        export_date: result.exportDateMax,
        processed_date: opts.processedDate ?? result.exportDateMax,
        rows_read: result.rowsRead,
        counts: summarize(result),
        errors: result.errors.slice(0, 50),
      })
      .eq('id', result.batchId);
    if (error) result.errors.push(`import batch update: ${error.message}`);
  }
  return result;
}

/** JSON-safe per-registry summary (Sets become counts). */
export function summarize(result: IctrpImportResult): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [registry, s] of Object.entries(result.byRegistry)) {
    out[registry] = {
      rows: s.rows,
      skipped: s.skipped,
      drug_rows: s.drugRows,
      industry: s.industry,
      academic_or_gov: s.academicOrGov,
      cro: s.cro,
      no_sponsor: s.noSponsor,
      known_direct: s.knownDirect,
      known_ictrp: s.knownIctrp,
      bridged_nct: s.bridgedNct,
      program_keys_upper_bound: s.programKeys.size,
      written: s.written,
    };
  }
  return out;
}
