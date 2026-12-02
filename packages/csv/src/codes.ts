/** Rejection codes. F = whole file, R = one row. Stored as smallint (the number part). */
export const REJECTIONS = {
  F001: "File name doesn't match the account's patterns",
  F002: 'A required column is missing',
  F003: 'Header only, no rows',
  F004: 'Not valid UTF-8',
  F005: 'A language appears twice in the MMSG file',
  F006: 'The MDN language had no MMSG row by 8:30 PM',
  F007: 'Landed after 8:30 PM, so it was never picked up',
  F008: 'Last line has no line ending, so the upload may be partial',
  F009: 'More columns than the channel allows (SMS 12, WhatsApp 134)',
  R001: "MOBILE isn't 91 followed by 10 digits starting with 6-9",
  R002: 'sftp_msg_id is missing',
  R003: 'sftp_msg_id was already used today',
  R004: "sftp_msg_id doesn't start with the campaign UUID",
  R005: 'A placeholder value is missing',
  R006: 'Field count differs from the header',
  R007: "WhatsApp variable count differs from the template's",
  R008: 'Filled SMS text is over 4,000 characters',
} as const;

export type RejectionCode = keyof typeof REJECTIONS;
export type FileCode = Extract<RejectionCode, `F${string}`>;
export type RowCode = Extract<RejectionCode, `R${string}`>;

/** F003 → 3, R006 → 106: one smallint space for files.error_code and rejected_rows.code. */
export function codeNumber(code: RejectionCode): number {
  const n = Number(code.slice(1));
  return code.startsWith('R') ? 100 + n : n;
}

export function codeFromNumber(n: number): RejectionCode {
  const code = (
    n >= 100 ? `R${String(n - 100).padStart(3, '0')}` : `F${String(n).padStart(3, '0')}`
  ) as RejectionCode;
  if (!(code in REJECTIONS)) throw new Error(`Unknown rejection code ${n}`);
  return code;
}

export class FileRejection extends Error {
  constructor(
    readonly code: FileCode,
    readonly detail?: string,
  ) {
    super(detail ? `${REJECTIONS[code]}: ${detail}` : REJECTIONS[code]);
  }
}
