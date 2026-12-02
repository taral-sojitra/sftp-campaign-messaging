import type { ChannelName } from '@scm/core';
import { FileRejection } from './codes';

export interface MmsgLanguage {
  /** 1-based line in the file */
  line: number;
  language: string;
  dlrUrl: string;
  /** SMS text with #placeholders#, or the WhatsApp template name */
  template: string;
  /** DLT template ID (SMS) */
  templateId?: string;
  /** SMS sender (HEADER) */
  header?: string;
  /** WhatsApp defaults; an MDN row's own value wins */
  cta?: string;
  image?: string;
}

const REQUIRED: Record<ChannelName, string[]> = {
  SMS: ['Language', 'dlr_url', 'template_id', 'HEADER', 'Templates'],
  WhatsApp: ['Language', 'dlr_url', 'Templates'],
};

/** Strict UTF-8 decode; a bad byte rejects the file (F004). Removes a BOM. */
export function decodeUtf8(buf: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new FileRejection('F004');
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1).replaceAll('""', '"');
  return v;
}

/**
 * Reads `count` comma-separated fields from the start of `line`, honouring double quotes.
 * Returns the fields and the index where the rest of the line starts.
 */
export function readFields(line: string, count: number): { fields: string[]; rest: number } {
  const fields: string[] = [];
  let i = 0;
  while (fields.length < count) {
    if (i > line.length) {
      fields.push('');
      continue;
    }
    if (line[i] === '"') {
      let value = '';
      i++;
      while (i < line.length) {
        if (line[i] === '"' && line[i + 1] === '"') {
          value += '"';
          i += 2;
        } else if (line[i] === '"') {
          i++;
          break;
        } else {
          value += line[i++];
        }
      }
      // Skip anything between the closing quote and the comma.
      const comma = line.indexOf(',', i);
      i = comma === -1 ? line.length + 1 : comma + 1;
      fields.push(value);
    } else {
      const comma = line.indexOf(',', i);
      const end = comma === -1 ? line.length : comma;
      fields.push(line.slice(i, end).trim());
      i = comma === -1 ? line.length + 1 : comma + 1;
    }
  }
  return { fields, rest: Math.min(i, line.length) };
}

/**
 * MMSG rule: the first N-1 columns split normally, and the last column (Templates) takes
 * the rest of the line, because SMS text contains unquoted commas. One pair of surrounding
 * quotes is removed from it.
 */
export function parseMmsg(buf: Uint8Array, channel: ChannelName): MmsgLanguage[] {
  const lines = decodeUtf8(buf).split(/\r?\n/);
  const headerLine = lines.shift() ?? '';
  const header = headerLine.split(',').map(unquote);
  const n = header.length;

  const index = new Map(header.map((name, i) => [name.toLowerCase(), i]));
  const missing = REQUIRED[channel].filter((c) => !index.has(c.toLowerCase()));
  if (missing.length) throw new FileRejection('F002', missing.join(', '));
  const col = (name: string) => index.get(name.toLowerCase());

  const out: MmsgLanguage[] = [];
  const seen = new Set<string>();
  lines.forEach((raw, i) => {
    if (raw.trim() === '') return;
    const { fields, rest } = readFields(raw, n - 1);
    const values = [...fields, unquote(raw.slice(rest))];
    const get = (name: string) => {
      const at = col(name);
      const v = at === undefined ? undefined : values[at];
      return v === undefined || v === '' ? undefined : v;
    };
    const language = get('Language');
    if (!language) throw new FileRejection('F002', `Language is empty on line ${i + 2}`);
    const key = language.toLowerCase();
    if (seen.has(key)) throw new FileRejection('F005', language);
    seen.add(key);
    out.push({
      line: i + 2,
      language,
      dlrUrl: get('dlr_url') ?? '',
      template: get('Templates') ?? '',
      templateId: get('template_id'),
      header: get('HEADER'),
      cta: get('Cta'),
      image: get('Image'),
    });
  });
  if (out.length === 0) throw new FileRejection('F003');
  return out;
}
