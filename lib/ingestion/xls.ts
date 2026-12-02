/**
 * Minimal reader for legacy Excel 97-2003 workbooks (.xls: an OLE2 compound file holding a BIFF8
 * "Workbook" stream). Returns the first worksheet as rows of cell text, the same shape as
 * readXlsxRows in listings.ts. Only what exchange reports use: shared strings (SST + CONTINUE),
 * LABELSST, LABEL, NUMBER, RK and MULRK cells. Formulas, styles and dates as formats are ignored
 * (a date comes back as its serial day number, as in .xlsx). Written for HKEX New Listing Reports
 * 2012-2019 (listing-dates.ts); no dependency.
 */

const ENDOFCHAIN = 0xfffffffe;

function u16(b: Uint8Array, o: number): number { return b[o] | (b[o + 1] << 8); }
function u32(b: Uint8Array, o: number): number { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

/** The named stream of a compound file (regular FAT streams only; workbooks are above the 4 KB mini cutoff). */
export function cfbStream(buf: Uint8Array, names: string[]): Uint8Array | null {
  if (u32(buf, 0) !== 0xe011cfd0 || u32(buf, 4) !== 0xe11ab1a1) return null;
  const secSize = 1 << u16(buf, 30);
  const sector = (n: number) => 512 + n * secSize;
  // DIFAT: 109 entries in the header, then chained DIFAT sectors.
  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) { const s = u32(buf, 76 + i * 4); if (s < ENDOFCHAIN) fatSectors.push(s); }
  let difat = u32(buf, 68);
  for (let guard = 0; difat < ENDOFCHAIN && guard < 10_000; guard++) {
    const o = sector(difat);
    for (let i = 0; i < secSize / 4 - 1; i++) { const s = u32(buf, o + i * 4); if (s < ENDOFCHAIN) fatSectors.push(s); }
    difat = u32(buf, o + secSize - 4);
  }
  const perSec = secSize / 4;
  const fat = (n: number) => { const s = fatSectors[Math.floor(n / perSec)]; return s === undefined ? ENDOFCHAIN : u32(buf, sector(s) + (n % perSec) * 4); };
  const chain = (start: number) => {
    const out: number[] = [];
    for (let s = start, guard = 0; s < ENDOFCHAIN && guard < 1_000_000; s = fat(s), guard++) out.push(s);
    return out;
  };
  const read = (start: number, size: number) => {
    const out = new Uint8Array(size);
    let off = 0;
    for (const s of chain(start)) {
      const n = Math.min(secSize, size - off);
      if (n <= 0) break;
      out.set(buf.subarray(sector(s), sector(s) + n), off);
      off += n;
    }
    return out.subarray(0, off);
  };
  const dirSectors = chain(u32(buf, 48));
  for (const ds of dirSectors) {
    for (let e = 0; e < secSize / 128; e++) {
      const o = sector(ds) + e * 128;
      const nameLen = u16(buf, o + 64);
      if (nameLen < 2) continue;
      let name = '';
      for (let i = 0; i < nameLen / 2 - 1; i++) name += String.fromCharCode(u16(buf, o + i * 2));
      if (buf[o + 66] !== 2 || !names.includes(name)) continue; // 2 = stream
      return read(u32(buf, o + 116), u32(buf, o + 120));
    }
  }
  return null;
}

/** RK number: 30-bit integer or the high 30 bits of an IEEE double, optionally /100. */
function rkValue(rk: number): number {
  let v: number;
  if (rk & 2) v = rk >> 2;
  else {
    const dv = new DataView(new ArrayBuffer(8));
    dv.setUint32(4, rk & 0xfffffffc, true);
    dv.setUint32(0, 0, true);
    v = dv.getFloat64(0, true);
  }
  return rk & 1 ? v / 100 : v;
}

function numText(n: number): string {
  return Number.isInteger(n) ? String(n) : String(n);
}

/** First worksheet of a .xls as rows of strings. */
export function readXlsRows(buf: Uint8Array): string[][] {
  const wb = cfbStream(buf, ['Workbook', 'Book']);
  if (!wb) throw new Error('not an OLE2 workbook');
  const dv = new DataView(wb.buffer, wb.byteOffset, wb.byteLength);
  const sst: string[] = [];
  const cells = new Map<number, Map<number, string>>();
  const put = (r: number, c: number, v: string) => { if (!cells.has(r)) cells.set(r, new Map()); cells.get(r)!.set(c, v); };
  let substream = 0; // 0 = globals, 1 = first sheet
  let o = 0;
  while (o + 4 <= wb.length) {
    const type = u16(wb, o);
    const len = u16(wb, o + 2);
    const start = o + 4;
    if (type === 0x00fc) {
      // SST and its CONTINUE records: payload pieces with the boundaries kept.
      const pieces: Uint8Array[] = [wb.subarray(start, start + len)];
      let p = start + len;
      while (p + 4 <= wb.length && u16(wb, p) === 0x003c) { const l = u16(wb, p + 2); pieces.push(wb.subarray(p + 4, p + 4 + l)); p += 4 + l; }
      parseSst(pieces, sst);
      o = p;
      continue;
    }
    if (type === 0x000a) { substream++; if (substream >= 2) break; }
    if (substream === 1) {
      if (type === 0x00fd && len >= 10) put(u16(wb, start), u16(wb, start + 2), sst[u32(wb, start + 6)] ?? '');
      else if (type === 0x0203 && len >= 14) put(u16(wb, start), u16(wb, start + 2), numText(dv.getFloat64(start + 6, true)));
      else if (type === 0x027e && len >= 10) put(u16(wb, start), u16(wb, start + 2), numText(rkValue(u32(wb, start + 6))));
      else if (type === 0x00bd && len >= 6) {
        const row = u16(wb, start);
        const first = u16(wb, start + 2);
        const n = (len - 6) / 6;
        for (let i = 0; i < n; i++) put(row, first + i, numText(rkValue(u32(wb, start + 4 + i * 6 + 2))));
      } else if (type === 0x0204 && len >= 9) {
        const cch = u16(wb, start + 6);
        const high = wb[start + 8] & 1;
        let s = '';
        for (let i = 0; i < cch; i++) s += String.fromCharCode(high ? u16(wb, start + 9 + i * 2) : wb[start + 9 + i]);
        put(u16(wb, start), u16(wb, start + 2), s);
      }
    }
    o = start + len;
  }
  const maxRow = Math.max(-1, ...cells.keys());
  const rows: string[][] = [];
  for (let r = 0; r <= maxRow; r++) {
    const m = cells.get(r);
    const maxCol = m ? Math.max(...m.keys()) : -1;
    const row: string[] = [];
    for (let c = 0; c <= maxCol; c++) row.push(m?.get(c) ?? '');
    rows.push(row);
  }
  return rows;
}

/** Shared strings across SST + CONTINUE: a string's characters may continue in the next piece after a fresh flags byte. */
function parseSst(pieces: Uint8Array[], out: string[]): void {
  let pi = 0;
  let off = 8; // cstTotal, cstUnique
  const cur = () => pieces[pi];
  const need = (n: number) => { while (pi < pieces.length && off + n > cur().length && off >= cur().length) { pi++; off = 0; } };
  const byte = () => { need(1); return cur()[off++]; };
  const word = () => { const a = byte(); const b = byte(); return a | (b << 8); };
  const dword = () => { const a = word(); const b = word(); return (a | (b << 16)) >>> 0; };
  const skip = (n: number) => { while (n > 0 && pi < pieces.length) { const k = Math.min(n, cur().length - off); off += k; n -= k; if (off >= cur().length && n > 0) { pi++; off = 0; } } };
  while (pi < pieces.length) {
    if (off >= cur().length) { pi++; off = 0; continue; }
    const cch = word();
    let flags = byte();
    const runs = flags & 8 ? word() : 0;
    const ext = flags & 4 ? dword() : 0;
    let s = '';
    let left = cch;
    while (left > 0 && pi < pieces.length) {
      if (off >= cur().length) { pi++; off = 0; if (pi >= pieces.length) break; flags = cur()[off++]; continue; }
      const high = flags & 1;
      const avail = high ? Math.floor((cur().length - off) / 2) : cur().length - off;
      const k = Math.min(left, avail);
      for (let i = 0; i < k; i++) {
        s += String.fromCharCode(high ? cur()[off] | (cur()[off + 1] << 8) : cur()[off]);
        off += high ? 2 : 1;
      }
      left -= k;
      if (left > 0 && off >= cur().length) { pi++; off = 0; if (pi >= pieces.length) break; flags = cur()[off++]; }
    }
    skip(runs * 4 + ext);
    out.push(s);
  }
}
