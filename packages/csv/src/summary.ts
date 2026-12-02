import { FINAL_COUNT_SLOTS, MessageStatus as S, STOP_SLOT, type ChannelName } from '@scm/core';
import { q } from './report';

export const SUMMARY_COLUMNS = [
  'campaign_name',
  'channel',
  'language',
  'total_rows',
  'invalid_rows',
  'submitted',
  'sent',
  'delivered',
  'read',
  'failed',
  'stop',
  'rejected',
] as const;

export interface SummaryLanguage {
  language: string;
  /** final_counts: one slot per status code, then STOP */
  finalCounts: number[];
  invalidRows: number;
}

export interface SummaryCounts {
  total: number;
  invalid: number;
  submitted: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  stop: number;
  rejected: number;
}

export function summaryCounts(finalCounts: number[], invalidRows: number): SummaryCounts {
  const c = (i: number) => finalCounts[i] ?? 0;
  if (finalCounts.length > FINAL_COUNT_SLOTS) throw new Error('final_counts has too many slots');
  const valid = Array.from({ length: FINAL_COUNT_SLOTS }, (_, i) => c(i)).reduce((a, b) => a + b, 0);
  return {
    total: valid + invalidRows,
    invalid: invalidRows,
    submitted: c(S.SUBMITTED) + c(S.SUBMIT_UNKNOWN),
    sent: c(S.SENT),
    delivered: c(S.DELIVERED),
    read: c(S.READ),
    failed: c(S.FAILED),
    stop: c(STOP_SLOT),
    rejected: c(S.REJECTED),
  };
}

/** The summary CSV attached to the report email: one row per language and a final ALL row. */
export function summaryCsv(
  campaignName: string,
  channel: ChannelName,
  languages: SummaryLanguage[],
  eol = '\n',
): string {
  const rows = languages.map((l) => ({
    language: l.language,
    ...summaryCounts(l.finalCounts, l.invalidRows),
  }));
  const all = rows.reduce(
    (acc, r) => {
      for (const k of Object.keys(acc) as (keyof SummaryCounts)[]) acc[k] += r[k];
      return acc;
    },
    {
      total: 0,
      invalid: 0,
      submitted: 0,
      sent: 0,
      delivered: 0,
      read: 0,
      failed: 0,
      stop: 0,
      rejected: 0,
    } as SummaryCounts,
  );
  const line = (language: string, r: SummaryCounts) =>
    [
      q(campaignName),
      q(channel),
      q(language),
      r.total,
      r.invalid,
      r.submitted,
      r.sent,
      r.delivered,
      r.read,
      r.failed,
      r.stop,
      r.rejected,
    ].join(',');
  return (
    [
      SUMMARY_COLUMNS.map((c) => `"${c}"`).join(','),
      ...rows.map((r) => line(r.language, r)),
      line('ALL', all),
    ].join(eol) + eol
  );
}
