import RedisMock from 'ioredis-mock';
import { describe, expect, it } from 'vitest';
import { type Redis, TokenBucket, reportFolder } from '../src/index';
import { testAccount } from '../src/testing';

describe('reports folder', () => {
  it('sits beside sms/ and whatsapp/, day first, then the client folder', () => {
    const sms = testAccount('a', 'sms', {}, { sftp_folder: '/sftpprod.campaigns/sms/acme' });
    expect(reportFolder(sms, '02-12-2026')).toBe('/sftpprod.campaigns/reports/02-12-2026/acme');
    const wa = testAccount('b', 'whatsapp', {}, { sftp_folder: 'sftpprod.campaigns/WhatsApp/acme/' });
    expect(reportFolder(wa, '02-12-2026')).toBe('sftpprod.campaigns/reports/02-12-2026/acme');
  });

  it('uses report_client_folder for the client part when it is set', () => {
    const acct = testAccount(
      'a',
      'sms',
      { report_client_folder: 'acme-reports' },
      { sftp_folder: '/x/sms/acme' },
    );
    expect(reportFolder(acct, '02-12-2026')).toBe('/x/reports/02-12-2026/acme-reports');
  });

  it('falls back to the parent folder when sftp_folder has no channel folder', () => {
    const acct = testAccount('a', 'sms', {}, { sftp_folder: '/data/acme' });
    expect(reportFolder(acct, '02-12-2026')).toBe('/data/reports/02-12-2026/acme');
  });
});

describe('token bucket', () => {
  it('grants a burst, then the account rate, and half the rate after a 429', async () => {
    const redis = new RedisMock() as unknown as Redis;
    await (redis as unknown as { flushall(): Promise<void> }).flushall();
    let t = 1_000_000;
    const bucket = new TokenBucket(redis, () => t);
    // 40 TPS: capacity 10 (a quarter second), refills 40 per second.
    expect(await bucket.tryTake('a', 10, 40)).toBe(0);
    expect(await bucket.tryTake('a', 10, 40)).toBe(250); // 10 tokens at 40/s
    t += 250;
    expect(await bucket.tryTake('a', 10, 40)).toBe(0);
    await bucket.slowDown('a');
    t += 250; // 250 ms at 20/s = 5 tokens
    expect(await bucket.tryTake('a', 10, 40)).toBe(250);
    // Separate accounts, separate buckets.
    expect(await bucket.tryTake('b', 10, 40)).toBe(0);
  });
});

describe('mailer', () => {
  it('builds a multipart message with the CSV attached', async () => {
    const { buildMime } = await import('../src/index');
    const mime = buildMime(
      'alerts@x.test',
      {
        to: ['a@x.test', 'b@x.test'],
        subject: 'Campaign report: SEG-1 (SMS)',
        text: 'Totals\n',
        attachments: [
          {
            filename: 'SEG-1_Summary.csv',
            content: '"a","b"\n1,2\n',
            contentType: 'text/csv; charset=UTF-8',
          },
        ],
      },
      'BOUNDARY',
    ).toString();
    expect(mime).toContain('To: a@x.test, b@x.test\r\n');
    expect(mime).toContain('Subject: Campaign report: SEG-1 (SMS)\r\n');
    expect(mime).toContain('Content-Type: multipart/mixed; boundary="BOUNDARY"');
    expect(mime).toContain('Content-Disposition: attachment; filename="SEG-1_Summary.csv"');
    expect(mime).toContain(Buffer.from('"a","b"\n1,2\n').toString('base64'));
    expect(mime.endsWith('--BOUNDARY--\r\n')).toBe(true);
  });
});
