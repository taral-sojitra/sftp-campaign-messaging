import { DateTime } from 'luxon';

/**
 * Every business rule (folder date, 8:30 PM cut-off, 9 AM - 9 PM window, 11:30 PM reports)
 * is computed in IST through this module. Containers run in UTC; nothing else reads the
 * system time zone.
 */
export const IST = 'Asia/Kolkata';

export interface WindowSettings {
  /** First second a message may be sent, HH:mm or HH:mm:ss IST. */
  sendStart: string;
  /** Sending stops here, so no request leaves after 9 PM. */
  sendEnd: string;
  /** Files first seen at or after this time are not picked up. */
  pickupCutoff: string;
  /** Claims of files seen before the cut-off end here. */
  claimDeadline: string;
  /** Time of day reports are due (SMS same day, WhatsApp next day). */
  reportTime: string;
}

export const DEFAULT_WINDOW: WindowSettings = {
  sendStart: '09:00',
  sendEnd: '20:59:30',
  pickupCutoff: '20:30',
  claimDeadline: '20:45',
  reportTime: '23:30',
};

let window: WindowSettings = { ...DEFAULT_WINDOW };
let offsetMs = initialOffset();

function initialOffset(): number {
  // CLOCK_NOW shifts the clock for manual tests; time keeps moving from that point.
  const fake = process.env.CLOCK_NOW;
  if (!fake) return 0;
  const at = Date.parse(fake);
  if (Number.isNaN(at)) throw new Error(`CLOCK_NOW is not a valid date: ${fake}`);
  return at - Date.now();
}

export function configureWindow(settings: Partial<WindowSettings>): void {
  window = { ...window, ...settings };
}

export function windowSettings(): WindowSettings {
  return window;
}

/** For tests: pin "now" to a fixed instant, or pass undefined to restore real time. */
export function setNow(at: Date | string | undefined): void {
  offsetMs = at === undefined ? 0 : new Date(at).getTime() - Date.now();
}

export function now(): Date {
  return new Date(Date.now() + offsetMs);
}

export function istNow(): DateTime {
  return DateTime.fromJSDate(now(), { zone: IST });
}

export function toIst(at: Date): DateTime {
  return DateTime.fromJSDate(at, { zone: IST });
}

function atTime(day: DateTime, hhmmss: string): DateTime {
  const [h, m, s] = hhmmss.split(':').map(Number);
  return day.setZone(IST).set({ hour: h ?? 0, minute: m ?? 0, second: s ?? 0, millisecond: 0 });
}

/** Today's date (IST) at the given wall time. */
export function istToday(hhmmss: string, base: DateTime = istNow()): DateTime {
  return atTime(base, hhmmss);
}

/** Today's SFTP folder name, e.g. 29-11-2026. */
export function folderDate(at: DateTime = istNow()): string {
  return at.setZone(IST).toFormat('dd-MM-yyyy');
}

/** 2026-11-29 → 29-11-2026: the SFTP folder name for a stored day. */
export function folderDateOfDay(day: string): string {
  const [y, m, d] = day.split('-');
  return `${d}-${m}-${y}`;
}

/** The IST calendar day, e.g. 2026-11-29: the partition key for messages. */
export function istDay(at: DateTime = istNow()): string {
  return at.setZone(IST).toISODate()!;
}

export function windowStart(at: DateTime = istNow()): DateTime {
  return atTime(at, window.sendStart);
}

export function windowEnd(at: DateTime = istNow()): DateTime {
  return atTime(at, window.sendEnd);
}

export function inSendWindow(at: DateTime = istNow()): boolean {
  return at >= windowStart(at) && at < windowEnd(at);
}

/** A file first seen at or after the cut-off is never picked up (F007). */
export function isAfterPickupCutoff(firstSeen: DateTime): boolean {
  return firstSeen >= atTime(firstSeen, window.pickupCutoff);
}

export function isAfterClaimDeadline(at: DateTime = istNow()): boolean {
  return at >= atTime(at, window.claimDeadline);
}

/** 23:30 IST on the folder day for SMS, and on the next day for WhatsApp. */
export function reportDueAt(channel: 'SMS' | 'WhatsApp', day: string): Date {
  const base = DateTime.fromISO(day, { zone: IST });
  const dueDay = channel === 'WhatsApp' ? base.plus({ days: 1 }) : base;
  return atTime(dueDay, window.reportTime).toJSDate();
}
