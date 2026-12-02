import { afterEach, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import {
  IST,
  folderDate,
  inSendWindow,
  isAfterPickupCutoff,
  istDay,
  istNow,
  reportDueAt,
  setNow,
} from '../src/clock';

const ist = (iso: string) => DateTime.fromISO(iso, { zone: IST });

afterEach(() => setNow(undefined));

describe('clock', () => {
  it('uses the IST date between midnight and 5:30 AM, when UTC is still the day before', () => {
    setNow('2026-12-01T19:00:00Z'); // 00:30 IST on 2 Dec
    expect(folderDate()).toBe('02-12-2026');
    expect(istDay()).toBe('2026-12-02');
  });

  it('keeps the send window at 09:00 to 20:59:30 IST', () => {
    expect(inSendWindow(ist('2026-12-02T08:59:59'))).toBe(false);
    expect(inSendWindow(ist('2026-12-02T09:00:00'))).toBe(true);
    expect(inSendWindow(ist('2026-12-02T20:59:29'))).toBe(true);
    expect(inSendWindow(ist('2026-12-02T20:59:30'))).toBe(false);
    expect(inSendWindow(ist('2026-12-02T21:00:00'))).toBe(false);
  });

  it('applies the 8:30 PM cut-off to the time a file was first seen', () => {
    expect(isAfterPickupCutoff(ist('2026-12-02T20:29:59'))).toBe(false);
    expect(isAfterPickupCutoff(ist('2026-12-02T20:30:00'))).toBe(true);
  });

  it('puts SMS reports at 23:30 the same day and WhatsApp the next day', () => {
    expect(reportDueAt('SMS', '2026-11-30').toISOString()).toBe('2026-11-30T18:00:00.000Z');
    expect(reportDueAt('WhatsApp', '2026-11-30').toISOString()).toBe('2026-12-01T18:00:00.000Z');
  });

  it('lets tests pin the clock', () => {
    setNow('2026-12-02T03:30:00Z');
    expect(istNow().toFormat('HH:mm')).toBe('09:00');
  });
});
