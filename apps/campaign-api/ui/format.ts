import type { CampaignStatus, Counts, Language } from './api';

const IST = 'Asia/Kolkata';
const num = new Intl.NumberFormat('en-IN');
const time = new Intl.DateTimeFormat('en-IN', {
  timeZone: IST,
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});
const dayLong = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'UTC',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const dayShort = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' });

/** Indian digit grouping: 1,00,000. */
export const n = (v: number) => num.format(v);
export const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '0%');
export const clock = (iso: string) =>
  time.format(new Date(iso)).replace(/\s?(am|pm)$/i, (m) => ` ${m.trim().toUpperCase()}`);

/** Today in IST, as dd-mm-yyyy (the API's date format). */
export function todayIst(): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  })
    .formatToParts(new Date())
    .reduce<Record<string, string>>((acc, p) => ({ ...acc, [p.type]: p.value }), {});
  return `${parts.day}-${parts.month}-${parts.year}`;
}

const toUtc = (ddmmyyyy: string) => {
  const [d, m, y] = ddmmyyyy.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!));
};
/** "Wed 2 Dec 2026". */
export const longDay = (ddmmyyyy: string) => {
  const p = dayLong
    .formatToParts(toUtc(ddmmyyyy))
    .reduce<Record<string, string>>((acc, x) => ({ ...acc, [x.type]: x.value }), {});
  return `${p.weekday} ${p.day} ${p.month} ${p.year}`;
};
export const shortDay = (ddmmyyyy: string) => dayShort.format(toUtc(ddmmyyyy));

export function shiftDay(ddmmyyyy: string, days: number): string {
  const t = toUtc(ddmmyyyy);
  t.setUTCDate(t.getUTCDate() + days);
  return `${String(t.getUTCDate()).padStart(2, '0')}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${t.getUTCFullYear()}`;
}
/** dd-mm-yyyy ↔ yyyy-mm-dd for <input type="date">. */
export const toInput = (d: string) => d.split('-').reverse().join('-');
export const fromInput = (d: string) => d.split('-').reverse().join('-');

/** Minutes since 9 AM IST of an instant, for the send-window ruler. */
export function minutesIntoWindow(iso: string | Date): number {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .formatToParts(typeof iso === 'string' ? new Date(iso) : iso)
    .reduce<Record<string, string>>((acc, x) => ({ ...acc, [x.type]: x.value }), {});
  return Number(p.hour) * 60 + Number(p.minute) - 9 * 60;
}

export const STATUS_TEXT: Record<CampaignStatus, string> = {
  WAITING: 'Waiting for files',
  RUNNING: 'Sending',
  STOPPED: 'Stopped',
  PAUSED: 'Paused',
  DONE: 'Finished',
  REJECTED: 'Rejected',
};

export const LANGUAGE_TEXT: Record<Language['status'], string> = {
  WAITING_MMSG: 'Waiting for the MMSG file',
  WAITING_MDN: 'Waiting for the MDN file',
  READY: 'Preparing',
  SENDING: 'Accepted',
  REJECTED: 'Rejected',
};

/** The band's segments, in the order a message moves through them, then the dead ends. */
export const SEGMENTS: { key: keyof Counts; label: string; whatsappOnly?: boolean }[] = [
  { key: 'read', label: 'Read', whatsappOnly: true },
  { key: 'delivered', label: 'Delivered' },
  { key: 'sent', label: 'Sent' },
  { key: 'submitted', label: 'Submitted' },
  { key: 'queued', label: 'Not sent yet' },
  { key: 'failed', label: 'Failed' },
  { key: 'stopped', label: 'Stopped' },
  { key: 'rejected', label: 'Rejected' },
];

/**
 * Campaign keys look like SEG-00000001-1_30-11-2026_<uuid>: the segment is what people
 * call the campaign; the rest tells same-named campaigns apart.
 */
export function splitName(key: string): { short: string; rest: string } {
  const i = key.indexOf('_');
  return i > 0 ? { short: key.slice(0, i), rest: key.slice(i + 1) } : { short: key, rest: '' };
}

/** Delivered includes read: a read message was delivered first. */
export const reached = (c: Counts) => c.delivered + c.read;
