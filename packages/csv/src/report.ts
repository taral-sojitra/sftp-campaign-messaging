import { DateTime } from 'luxon';
import { IST, type ChannelName } from '@scm/core';

/** The 19 columns of today's report, in today's order. */
export const REPORT_COLUMNS = [
  'sender_id',
  'submit_ids',
  'message',
  'channel',
  'createdAt',
  'template_id',
  'contacts',
  'owner',
  'campaign_name',
  'country',
  'delivery_status',
  'submit_date',
  'done_date',
  'OS',
  'IP',
  'click_time',
  'is_clicked',
  'error_code',
  'error_description',
] as const;

export interface ReportRow {
  senderId: string;
  submitId?: string | null;
  /** Filled SMS text, or the WhatsApp template name */
  message: string;
  channel: ChannelName;
  createdAt: Date;
  templateId?: string | null;
  contacts: string;
  campaignName: string;
  /** Uppercase status as written today (see reportStatus in @scm/core) */
  status: string;
  submitAt?: Date | null;
  doneAt?: Date | null;
  errorCode?: string | null;
  errorDescription?: string | null;
}

export interface ReportFormat {
  /** legacy_ist: SMS submit/done dates show IST wall time followed by Z, as today. */
  timeMode: 'legacy_ist' | 'utc';
  /** Line ending; must match today's files (confirmed in the side-by-side run). */
  eol: '\n' | '\r\n';
}

export const DEFAULT_REPORT_FORMAT: ReportFormat = { timeMode: 'legacy_ist', eol: '\n' };

const NA = 'NA';

/** Every value in double quotes with inner quotes doubled; empty becomes "NA". */
export function q(value: string | null | undefined): string {
  const v = value === null || value === undefined || value === '' ? NA : value;
  return `"${v.replaceAll('"', '""')}"`;
}

/** submit_date and done_date: whole seconds, always ending in .000Z, as today. */
export function reportDate(
  at: Date | null | undefined,
  channel: ChannelName,
  format: ReportFormat,
): string | null {
  if (!at) return null;
  const whole = new Date(Math.floor(at.getTime() / 1000) * 1000);
  if (format.timeMode === 'legacy_ist' && channel === 'SMS') {
    return DateTime.fromJSDate(whole, { zone: IST }).toFormat("yyyy-MM-dd'T'HH:mm:ss'.000Z'");
  }
  return whole.toISOString();
}

export function reportHeader(format: ReportFormat = DEFAULT_REPORT_FORMAT): string {
  return REPORT_COLUMNS.map((c) => `"${c}"`).join(',') + format.eol;
}

export function reportLine(row: ReportRow, format: ReportFormat = DEFAULT_REPORT_FORMAT): string {
  const cells = [
    q(row.senderId),
    q(row.submitId),
    q(row.message),
    q(row.channel),
    q(row.createdAt.toISOString()),
    q(row.channel === 'SMS' ? row.templateId : null),
    q(row.contacts),
    q(null), // owner
    q(row.campaignName),
    q('India'),
    q(row.status),
    q(reportDate(row.submitAt, row.channel, format)),
    q(reportDate(row.doneAt, row.channel, format)),
    q(null), // OS
    q(null), // IP
    q(null), // click_time
    'false', // is_clicked: bare, clicks aren't tracked
    q(row.errorCode),
    q(row.errorDescription),
  ];
  return cells.join(',') + format.eol;
}
