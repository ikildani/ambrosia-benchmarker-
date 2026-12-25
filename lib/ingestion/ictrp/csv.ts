/**
 * Streaming RFC 4180 CSV reader for the WHO ICTRP export (multi-GB): quoted
 * fields with embedded delimiters, doubled quotes and line breaks, CRLF/LF/CR
 * line ends, UTF-8 with or without BOM. Memory is bounded by one record.
 *
 * The delimiter is detected from the header line (comma, semicolon or tab,
 * outside quotes) unless given.
 */

import type { Readable } from 'stream';
import { makeRowBuilder, type IctrpRow } from './fields';

export type CsvDelimiter = ',' | ';' | '\t';

/** Incremental tokenizer: feed text chunks, collect completed records. */
export class CsvTokenizer {
  private delimiter: CsvDelimiter | null;
  private field = '';
  private record: string[] = [];
  private inQuotes = false;
  /** A quote just closed inside a quoted field; the next char decides ("" escape vs end). */
  private quotePending = false;
  /** Swallow the LF of a CRLF pair that was split across chunks. */
  private skipLf = false;
  private started = false;
  private headerProbe = '';
  private buffered: string[] = [];

  constructor(delimiter?: CsvDelimiter) {
    this.delimiter = delimiter ?? null;
  }

  get detectedDelimiter(): CsvDelimiter | null {
    return this.delimiter;
  }

  /** Feed a chunk; returns the records completed by it. */
  push(chunk: string): string[][] {
    if (!this.started) {
      chunk = chunk.replace(/^﻿/, '');
      if (chunk) this.started = true;
    }
    if (!this.delimiter) {
      // Buffer until the first physical line (outside quotes) is complete enough to sniff.
      this.headerProbe += chunk;
      this.buffered.push(chunk);
      const nl = this.headerProbe.search(/[\r\n]/);
      if (nl === -1 && this.headerProbe.length < 1_000_000) return [];
      this.delimiter = detectDelimiter(nl === -1 ? this.headerProbe : this.headerProbe.slice(0, nl));
      const all = this.buffered.join('');
      this.buffered = [];
      this.headerProbe = '';
      return this.consume(all);
    }
    return this.consume(chunk);
  }

  /** Flush the last record (file without a trailing newline). */
  end(): string[][] {
    const out: string[][] = [];
    if (!this.delimiter && this.buffered.length > 0) {
      const all = this.buffered.join('');
      this.buffered = [];
      this.delimiter = detectDelimiter(all.split(/[\r\n]/)[0] ?? '');
      out.push(...this.consume(all));
    }
    if (this.quotePending) {
      this.quotePending = false;
      this.inQuotes = false;
    }
    if (this.field !== '' || this.record.length > 0) {
      this.record.push(this.field);
      out.push(this.record);
      this.field = '';
      this.record = [];
    }
    return out;
  }

  private consume(text: string): string[][] {
    const out: string[][] = [];
    const d = this.delimiter ?? ',';
    let field = this.field;
    let i = 0;
    const n = text.length;
    while (i < n) {
      const c = text[i];
      if (this.skipLf) {
        this.skipLf = false;
        if (c === '\n') { i++; continue; }
      }
      if (this.quotePending) {
        this.quotePending = false;
        if (c === '"') { field += '"'; i++; continue; }
        this.inQuotes = false;
        // fall through: c is processed as an unquoted char
      }
      if (this.inQuotes) {
        // Fast path: copy up to the next quote.
        const q = text.indexOf('"', i);
        if (q === -1) { field += text.slice(i); i = n; break; }
        field += text.slice(i, q);
        this.quotePending = true;
        i = q + 1;
        continue;
      }
      if (c === '"') {
        if (field === '') { this.inQuotes = true; i++; continue; }
        field += c; // stray quote inside an unquoted field: keep literally
        i++;
        continue;
      }
      if (c === d) { this.record.push(field); field = ''; i++; continue; }
      if (c === '\n' || c === '\r') {
        this.record.push(field);
        field = '';
        if (!(this.record.length === 1 && this.record[0] === '')) out.push(this.record);
        this.record = [];
        if (c === '\r') {
          if (i + 1 < n) { if (text[i + 1] === '\n') i++; } else this.skipLf = true;
        }
        i++;
        continue;
      }
      // Plain run up to the next special char.
      let j = i + 1;
      while (j < n) {
        const cj = text[j];
        if (cj === d || cj === '"' || cj === '\n' || cj === '\r') break;
        j++;
      }
      field += text.slice(i, j);
      i = j;
    }
    this.field = field;
    return out;
  }
}

/** Delimiter that occurs most often outside quotes in the header line. */
export function detectDelimiter(headerLine: string): CsvDelimiter {
  const counts: Record<CsvDelimiter, number> = { ',': 0, ';': 0, '\t': 0 };
  let inQ = false;
  for (const ch of headerLine.replace(/^﻿/, '')) {
    if (ch === '"') inQ = !inQ;
    else if (!inQ && (ch === ',' || ch === ';' || ch === '\t')) counts[ch]++;
  }
  const best = (Object.entries(counts) as Array<[CsvDelimiter, number]>).sort((a, b) => b[1] - a[1])[0];
  return best[1] > 0 ? best[0] : ',';
}

/** Raw records (header included) from a text stream or string iterable. */
export async function* csvRecords(
  source: AsyncIterable<string | Buffer> | Iterable<string>,
  opts: { delimiter?: CsvDelimiter } = {},
): AsyncGenerator<string[]> {
  const tok = new CsvTokenizer(opts.delimiter);
  const decoder = new TextDecoder('utf-8');
  for await (const chunk of source as AsyncIterable<string | Buffer>) {
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    for (const rec of tok.push(text)) yield rec;
  }
  const tail = decoder.decode();
  if (tail) for (const rec of tok.push(tail)) yield rec;
  for (const rec of tok.end()) yield rec;
}

export interface IctrpCsvStats {
  headers: string[];
  unknownHeaders: string[];
  /** Records whose column count differs from the header's (kept; extra cells ignored). */
  ragged: number;
}

/**
 * ICTRP rows from a CSV stream. Personal-data columns are dropped by the row
 * builder (allow-list of known fields). `stats` is filled as the stream is read.
 */
export async function* parseIctrpCsv(
  source: AsyncIterable<string | Buffer> | Iterable<string> | Readable,
  stats: IctrpCsvStats = { headers: [], unknownHeaders: [], ragged: 0 },
  opts: { delimiter?: CsvDelimiter } = {},
): AsyncGenerator<IctrpRow> {
  let builder: ReturnType<typeof makeRowBuilder> | null = null;
  for await (const rec of csvRecords(source as AsyncIterable<string | Buffer>, opts)) {
    if (!builder) {
      stats.headers = rec.map(h => h.trim());
      builder = makeRowBuilder(stats.headers);
      stats.unknownHeaders = builder.unknown;
      if (!builder.fields.includes('trial_id')) {
        throw new Error(`ICTRP CSV: no TrialID column in header (${stats.headers.slice(0, 8).join(', ')}…)`);
      }
      continue;
    }
    if (rec.length !== stats.headers.length) stats.ragged++;
    yield builder.build(rec);
  }
}
