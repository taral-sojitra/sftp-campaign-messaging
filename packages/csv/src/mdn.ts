import { Readable, pipeline } from 'node:stream';
import { parse } from 'csv-parse';
import type { ChannelName } from '@scm/core';
import { FileRejection } from './codes';
import { placeholders } from './template';

export type MdnEvent =
  | { type: 'header'; columns: string[] }
  | { type: 'row'; line: number; values: string[] }
  | { type: 'bad'; line: number; values: string[]; code: 'R006' }
  | { type: 'end'; rows: number; lastLineTerminated: boolean };

/** Decodes strictly (F004 on a bad byte) and remembers whether the file ends with a newline. */
async function* decodeAndTrack(source: AsyncIterable<Uint8Array | string>, state: { lastChar: string }) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of source) {
    let text: string;
    try {
      text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    } catch {
      throw new FileRejection('F004');
    }
    if (text.length) {
      state.lastChar = text[text.length - 1]!;
      yield text;
    }
  }
  try {
    const tail = decoder.decode();
    if (tail.length) {
      state.lastChar = tail[tail.length - 1]!;
      yield tail;
    }
  } catch {
    throw new FileRejection('F004');
  }
}

/**
 * Streams an MDN file row by row without loading it into memory. A row whose field count
 * differs from the header's is reported as R006 instead of failing the file, because an
 * unquoted comma in one value would shift every later column.
 */
export async function* readMdn(source: AsyncIterable<Uint8Array | string>): AsyncGenerator<MdnEvent> {
  const state = { lastChar: '' };
  const parser = parse({
    bom: true,
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
    info: true,
  });
  // pipeline (not pipe) so a decode error in the source reaches the parser's iterator.
  pipeline(Readable.from(decodeAndTrack(source, state)), parser, () => {});
  let header: string[] | null = null;
  let rows = 0;
  for await (const { record, info } of parser as AsyncIterable<{
    record: string[];
    info: { lines: number };
  }>) {
    if (!header) {
      header = record.map((c) => c.trim());
      yield { type: 'header', columns: header };
      continue;
    }
    rows++;
    if (record.length !== header.length)
      yield { type: 'bad', line: info.lines, values: record, code: 'R006' };
    else yield { type: 'row', line: info.lines, values: record };
  }
  if (!header || rows === 0) throw new FileRejection('F003');
  yield { type: 'end', rows, lastLineTerminated: state.lastChar === '\n' };
}

export interface MdnColumns {
  mobile: number;
  msgId: number;
  /** Variable columns in the order they are stored in the payload. */
  vars: { name: string; index: number }[];
  cta?: number;
  image?: number;
}

/**
 * Maps MDN header columns. SMS needs MOBILE, sftp_msg_id and every #placeholder# in the
 * template. WhatsApp needs MOBILE and sftp_msg_id; every other column except Cta and Image
 * is a body variable, in header order.
 */
export function resolveMdnColumns(header: string[], channel: ChannelName, smsTemplate?: string): MdnColumns {
  const lower = new Map(header.map((h, i) => [h.toLowerCase(), i]));
  const find = (name: string) =>
    header.indexOf(name) >= 0 ? header.indexOf(name) : lower.get(name.toLowerCase());
  const mobile = find('MOBILE');
  const msgId = find('sftp_msg_id');
  const missing: string[] = [];
  if (mobile === undefined) missing.push('MOBILE');
  if (msgId === undefined) missing.push('sftp_msg_id');

  let vars: MdnColumns['vars'];
  if (channel === 'SMS') {
    vars = [];
    for (const name of placeholders(smsTemplate ?? '')) {
      const index = find(name);
      if (index === undefined) missing.push(name);
      else vars.push({ name, index });
    }
  } else {
    const skip = new Set(['mobile', 'sftp_msg_id', 'cta', 'image']);
    vars = header.map((name, index) => ({ name, index })).filter((c) => !skip.has(c.name.toLowerCase()));
  }
  if (missing.length) throw new FileRejection('F002', missing.join(', '));
  const cta = lower.get('cta');
  const image = lower.get('image');
  return {
    mobile: mobile!,
    msgId: msgId!,
    vars,
    ...(cta !== undefined ? { cta } : {}),
    ...(image !== undefined ? { image } : {}),
  };
}
