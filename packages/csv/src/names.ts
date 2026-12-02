import { type FileCode, REJECTIONS } from './codes';

/**
 * Campaign file names, as clients drop them today:
 *   MMSG  <campaign key>_MMSG_EXP.csv
 *   MDN   <Language>_<campaign key>_MDN_EXP.csv   (Language: letters only, e.g. English)
 * where the campaign key is e.g. SEG-00004746-1_29-11-2026_<uuid>. The words MMSG and MDN
 * come from the account's sftp_*_file_pattern and _EXP from custom_fields.v2.file_suffix.
 */
export interface NamePatterns {
  message: string;
  contacts: string;
  suffix: string;
}

export type ParsedName =
  { type: 'MMSG'; campaignKey: string } | { type: 'MDN'; campaignKey: string; language: string };

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Names the poller should pick up: they mention a pattern and aren't ours (.end, _ERROR). */
export function isCandidate(name: string, p: NamePatterns): boolean {
  if (name.endsWith('.end') || /_ERROR\.csv$/i.test(name)) return false;
  if (!/\.csv$/i.test(name)) return false;
  return name.includes(`_${p.message}`) || name.includes(`_${p.contacts}`);
}

/** Type and campaign key from a file name, or null if it doesn't follow the pattern (F001). */
export function parseFileName(name: string, p: NamePatterns): ParsedName | null {
  const mmsg = new RegExp(`^(.+)_${esc(p.message)}${esc(p.suffix)}\\.csv$`, 'i').exec(name);
  if (mmsg) return { type: 'MMSG', campaignKey: mmsg[1]! };
  const mdn = new RegExp(`^([A-Za-z]+)_(.+)_${esc(p.contacts)}${esc(p.suffix)}\\.csv$`, 'i').exec(name);
  if (mdn) return { type: 'MDN', language: mdn[1]!, campaignKey: mdn[2]! };
  return null;
}

/** Rough type for a name that failed to parse, so the files row still has one. */
export function guessType(name: string, p: NamePatterns): 'MMSG' | 'MDN' {
  return name.includes(`_${p.contacts}`) ? 'MDN' : 'MMSG';
}

/** a_MDN_EXP.csv → a_MDN_EXP_ERROR.csv */
export function errorFileName(name: string): string {
  return name.replace(/\.csv$/i, '') + '_ERROR.csv';
}

/** The one-line error file a client gets for a rejected file. */
export function errorFileCsv(code: FileCode, detail?: string, eol = '\n'): string {
  const reason = detail ? `${REJECTIONS[code]}: ${detail}` : REJECTIONS[code];
  return `code,reason${eol}${code},"${reason.replaceAll('"', '""')}"${eol}`;
}
