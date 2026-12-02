import { describe, expect, it } from 'vitest';
import { kaleyraTime, normalizeSmsDlr, normalizeWhatsAppDlr } from '../src/index';

const now = new Date('2026-12-02T06:00:00Z');

describe('Kaleyra times', () => {
  it('reads IST wall time, epoch seconds or milliseconds, and ISO', () => {
    expect(kaleyraTime('2026-12-02 16:28:29', now).toISOString()).toBe('2026-12-02T10:58:29.000Z');
    expect(kaleyraTime('1764671309', now).toISOString()).toBe('2025-12-02T10:28:29.000Z');
    expect(kaleyraTime('1764671309000', now).toISOString()).toBe('2025-12-02T10:28:29.000Z');
    expect(kaleyraTime('2026-12-02T10:58:29Z', now).toISOString()).toBe('2026-12-02T10:58:29.000Z');
    expect(kaleyraTime('', now)).toBe(now);
    expect(kaleyraTime('garbage', now)).toBe(now);
  });
});

describe('SMS DLR', () => {
  it('maps a delivered report', () => {
    expect(
      normalizeSmsDlr(
        {
          message_id: '6f1c0b7e-1111-4222-8333-944444444444:1',
          status: 'Delivered',
          status_trace: 'DELIVRD',
          description: 'Message successfully delivered to the user.',
          delivered: '2026-12-02 16:28:29',
          recipient: '919999900001',
          ref: '20261202-41-7',
        },
        now,
      ),
    ).toEqual({
      events: [
        {
          ref: '20261202-41-7',
          submitId: '6f1c0b7e-1111-4222-8333-944444444444',
          status: 'DELIVERED',
          at: new Date('2026-12-02T10:58:29.000Z'),
          code: null,
          description: 'Message successfully delivered to the user.',
        },
      ],
      ignored: 0,
      unknown: [],
    });
  });

  it('maps every failure word to FAILED with the status trace as code', () => {
    for (const word of ['NOT-SENT', 'Undelivered', 'FAILED', 'expired', 'REJECTED']) {
      const { events } = normalizeSmsDlr({ status: word, status_trace: 'DND-NUM', ref: 'r' }, now);
      expect(events[0], word).toMatchObject({ status: 'FAILED', code: 'DND-NUM', at: now });
    }
    expect(normalizeSmsDlr({ status: 'SENT - NO DLR', ref: 'r' }, now).events[0]!.status).toBe('SENT');
  });

  it('ignores SUBMITTED/ENROUTE and reports unknown words', () => {
    expect(normalizeSmsDlr({ status: 'ENROUTE', ref: 'r' }, now)).toEqual({
      events: [],
      ignored: 1,
      unknown: [],
    });
    expect(normalizeSmsDlr({ status: 'WEIRD', ref: 'r' }, now).unknown).toEqual(['WEIRD']);
  });
});

describe('WhatsApp DLR', () => {
  it('reads the v2 status webhook, including failures with Meta error titles', () => {
    const delivered = normalizeWhatsAppDlr(
      {
        meta_object: {
          value: {
            messaging_product: 'whatsapp',
            statuses: [
              { id: 'wamid.X', status: 'delivered', timestamp: '1764671309', recipient_id: '919999900011' },
            ],
          },
          field: 'messages',
        },
        extra_info: { message_id: 'AABBCC123', ref: '20261202-9-0' },
        status: 'delivered',
        message_id: 'AABBCC123',
      },
      now,
    );
    expect(delivered.events).toEqual([
      {
        ref: '20261202-9-0',
        submitId: 'AABBCC123',
        status: 'DELIVERED',
        at: new Date(1764671309000),
        code: null,
        description: null,
      },
    ]);

    const failed = normalizeWhatsAppDlr(
      {
        meta_object: {
          value: {
            statuses: [
              {
                id: 'wamid.Y',
                status: 'failed',
                timestamp: '1764671309',
                errors: [
                  {
                    code: 131049,
                    title: 'This message was not delivered to maintain healthy ecosystem engagement.',
                  },
                ],
              },
            ],
          },
        },
        extra_info: { ref: '20261202-9-1' },
      },
      now,
    );
    expect(failed.events[0]).toMatchObject({
      status: 'FAILED',
      code: '131049',
      description: 'This message was not delivered to maintain healthy ecosystem engagement.',
    });
  });

  it('reads the flat callback-profile shape, and ignores submitted', () => {
    expect(
      normalizeWhatsAppDlr({ id: 'A1', status: 'READ', timestamp: '1764671309', ref: '20261202-9-2' }, now)
        .events[0],
    ).toMatchObject({ status: 'READ', ref: '20261202-9-2', submitId: 'A1' });
    expect(
      normalizeWhatsAppDlr({ status: 'submitted', message_id: 'A1', extra_info: { ref: 'r' } }, now).ignored,
    ).toBe(1);
  });
});
