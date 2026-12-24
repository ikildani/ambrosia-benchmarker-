/**
 * WHO ICTRP weekly full-export import.
 *
 *   npx tsx scripts/ictrp-import.ts --file <path.csv|.xml[.gz]> [--dry-run] [--limit N]
 *       [--registry ChiCTR,CTRI,...] [--processed-date YYYY-MM-DD] [--format csv|xml]
 *       [--batch 500] [--no-db] [--json]
 *
 * --dry-run streams the file, maps every row and
 *   prints per-registry counts: rows, skipped by reason, drug-intervention rows,
 *   industry / academic sponsors, ids already held (when the database is readable;
 *   read-only queries), NCT bridges, and an upper-bound estimate of new programs.
 *   Writes nothing.
 * Without --dry-run the import writes in batches through ingestRegistryRecords (the registry adapter path)
 *   and records an ictrp_import_batches row with WHO's export/processed date.
 *   Refuses to run unless migration 216 is applied (WHO attribution columns).
 *
 * --registry takes ICTRP names or our ids, case-insensitive: ChiCTR, CTRI, ANZCTR
 *   (anzctr), JPRN (jrct+umin+japic+jma), jRCT, UMIN, CRiS (cris), IRCT, PACTR, ReBEC,
 *   DRKS, ISRCTN, TCTR, LBCTR, ITMCTR, SLCTR, RPCEC, REPEC, NTR.
 *
 * After a real run: drain the asset-universe queue
 *   npx tsx scripts/universe-coverage-backfill.ts index --apply
 * then let radar_refresh_score_percentiles() (which calls radar_refresh_programs())
 * run on its cron, as for any registry sweep.
 *
 * Env: ENV_FILE (default .env.local) with NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
 */

import * as dotenv from 'dotenv';
dotenv.config({ path: process.env.ENV_FILE ?? '.env.local' });
import { existsSync } from 'fs';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { runIctrpImport, summarize, type IctrpFormat, type IctrpImportResult } from '../lib/ingestion/ictrp';

const argv = process.argv.slice(2);
const has = (name: string) => argv.includes(`--${name}`);
const val = (name: string): string | null => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};

const REGISTRY_ALIASES: Record<string, string[]> = {
  jprn: ['jrct', 'umin', 'japic', 'jma'],
  anzctr: ['anzctr'], actrn: ['anzctr'],
  cris: ['cris'], kct: ['cris'],
  rebec: ['rebec'], rbr: ['rebec'],
  nl: ['ntr'], ntr: ['ntr'], omon: ['ntr'],
  repec: ['repec'], per: ['repec'],
};

export function parseRegistryFilter(raw: string | null): string[] | null {
  if (!raw) return null;
  const out = new Set<string>();
  for (const part of raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) {
    for (const id of REGISTRY_ALIASES[part] ?? [part]) out.add(id);
  }
  return Array.from(out);
}

function client(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

function pad(s: string | number, n: number): string {
  const t = String(s);
  return t.length >= n ? t : t + ' '.repeat(n - t.length);
}

function printTable(result: IctrpImportResult) {
  const rows = Object.entries(result.byRegistry).sort((a, b) => b[1].rows - a[1].rows);
  const head = ['registry', 'rows', 'drug', 'industry', 'acad/gov', 'cro', 'no_spons', 'known_dir', 'known_ict', 'nct_bridge', 'programs≤', 'skipped by reason'];
  const widths = [14, 9, 8, 9, 9, 6, 9, 10, 10, 11, 10, 0];
  console.log(head.map((h, i) => pad(h, widths[i])).join(''));
  for (const [registry, s] of rows) {
    const skipped = Object.entries(s.skipped).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(' ');
    console.log([registry, s.rows, s.drugRows, s.industry, s.academicOrGov, s.cro, s.noSponsor, s.knownDirect, s.knownIctrp, s.bridgedNct, s.programKeys.size, skipped]
      .map((v, i) => pad(v, widths[i])).join(''));
    if (!result.dryRun) console.log(`${pad('', 14)}written: ${JSON.stringify(s.written)}`);
  }
}

async function main() {
  const file = val('file');
  if (!file) throw new Error('usage: --file <path> [--dry-run] [--limit N] [--registry ChiCTR,CTRI,...]');
  if (!existsSync(file)) throw new Error(`no such file: ${file}`);
  const apply = !has('dry-run');
  const limit = val('limit') ? Number(val('limit')) : null;
  const format = (val('format') as IctrpFormat | null) ?? undefined;
  const processedDate = val('processed-date');
  if (processedDate && !/^\d{4}-\d{2}-\d{2}$/.test(processedDate)) throw new Error('--processed-date must be YYYY-MM-DD');
  const supabase = has('no-db') ? null : client();
  if (apply && !supabase) throw new Error('a real run (no --dry-run) needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');

  const started = Date.now();
  const result = await runIctrpImport({
    file,
    format,
    dryRun: !apply,
    limit: limit && limit > 0 ? limit : null,
    registries: parseRegistryFilter(val('registry')),
    processedDate,
    batchSize: val('batch') ? Number(val('batch')) : 500,
    supabase,
    log: line => console.error(line),
  });

  if (has('json')) {
    console.log(JSON.stringify({ ...result, byRegistry: summarize(result) }, null, 1));
    return;
  }
  console.log(`${apply ? 'IMPORT' : 'DRY RUN'} ${file} (${result.format}) — ${result.rowsRead} rows in ${Math.round((Date.now() - started) / 1000)} s`);
  console.log(`export date ${result.exportDateMin ?? '?'} … ${result.exportDateMax ?? '?'}; duplicates in file ${result.duplicatesInFile}; database ${result.dbReadable ? 'readable (known-id counts are live)' : 'not used (known-id counts are 0)'}`);
  if (result.batchId) console.log(`import batch ${result.batchId}`);
  if (result.unknownHeaders.length > 0) console.log(`unmapped columns (ignored): ${result.unknownHeaders.join(', ')}`);
  printTable(result);
  console.log('programs≤ = distinct (sponsor, primary drug) among new sponsored non-CRO drug rows: an upper bound; the asset-universe indexer merges same-drug rows into existing programs.');
  if (result.errors.length > 0) {
    console.log(`\n${result.errors.length} error(s):`);
    for (const e of result.errors.slice(0, 20)) console.log(`  ${e}`);
  }
  if (apply) console.log('\nNext: npx tsx scripts/universe-coverage-backfill.ts index --apply (asset-universe queue), then radar_refresh_score_percentiles() on its cron.');
}

if (require.main === module) {
  main().catch(err => {
    console.error('FATAL', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
