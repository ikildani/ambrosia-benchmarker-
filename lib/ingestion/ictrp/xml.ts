/**
 * Streaming reader for the WHO ICTRP XML export:
 *
 *   <Trials_downloaded_from_ICTRP>
 *     <Trial>
 *       <Internal_Number>1</Internal_Number>
 *       <TrialID>ChiCTR2400081234</TrialID>
 *       <Public_title>…</Public_title>
 *       …
 *     </Trial>
 *   </Trials_downloaded_from_ICTRP>
 *
 * Only one `<Trial>` element is held in memory at a time. Child element names go
 * through the same header map as CSV columns, so contact fields are dropped here
 * too. CDATA sections, character/named entities and `<br>` line breaks are handled.
 */

import type { Readable } from 'stream';
import { decodeEntities } from '@/lib/ingestion/registries/shared';
import { fieldForHeader, type IctrpRow } from './fields';

const TRIAL_OPEN_RE = /<Trial(?:\s[^>]*)?>/i;
const TRIAL_CLOSE = /<\/Trial\s*>/i;

/** Text of an element body: CDATA kept verbatim, tags stripped, entities decoded. */
function elementText(body: string): string {
  const parts: string[] = [];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    parts.push(decodeEntities(body.slice(last, m.index).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')));
    parts.push(m[1]);
    last = m.index + m[0].length;
  }
  parts.push(decodeEntities(body.slice(last).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')));
  return parts.join('').trim();
}

/** Map one `<Trial>` body (children only) to an ICTRP row. */
export function trialXmlToRow(trialBody: string): IctrpRow {
  const row: IctrpRow = {};
  // Direct children: <Name attr…>…</Name> or <Name/>. Nested markup inside a value is rare
  // and is flattened by elementText.
  const re = /<([A-Za-z_][\w.-]*)(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/\1\s*>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trialBody)) !== null) {
    const field = fieldForHeader(m[1]);
    if (!field || m[2] === undefined) continue;
    const text = elementText(m[2]);
    if (text && row[field] === undefined) row[field] = text;
  }
  return row;
}

/** ICTRP rows from an XML stream; memory bounded by the largest `<Trial>` element. */
export async function* parseIctrpXml(
  source: AsyncIterable<string | Buffer> | Iterable<string> | Readable,
): AsyncGenerator<IctrpRow> {
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  const drain = function* (final: boolean): Generator<IctrpRow> {
    for (;;) {
      const open = TRIAL_OPEN_RE.exec(buf);
      if (!open) {
        // Keep a tail long enough to hold a split '<Trial ' opening tag.
        if (buf.length > 64) buf = buf.slice(-64);
        return;
      }
      const start = open.index + open[0].length;
      const rest = buf.slice(start);
      const close = TRIAL_CLOSE.exec(rest);
      if (!close) {
        buf = buf.slice(open.index);
        if (final) return;
        return;
      }
      yield trialXmlToRow(rest.slice(0, close.index));
      buf = rest.slice(close.index + close[0].length);
    }
  };
  for await (const chunk of source as AsyncIterable<string | Buffer>) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    yield* drain(false);
  }
  buf += decoder.decode();
  yield* drain(true);
}
