import { describe, expect, it } from 'vitest';
import { accountTps, chunkSize, clientConfig, loadEnv, parseFrequency, toAccountConfig } from '../src/index';

describe('env', () => {
  it('points every AWS client at Floci when AWS_ENDPOINT_URL is set', () => {
    const env = loadEnv({
      AWS_ENDPOINT_URL: 'http://localhost:4566',
      PG_URL: 'postgres://x',
      CONFIG_DB_URI: 'mongodb://x',
    });
    expect(clientConfig(env)).toEqual({ region: 'ap-south-1', endpoint: 'http://localhost:4566' });
  });

  it('uses real AWS when no endpoint is set', () => {
    const env = loadEnv({ PG_SECRET_ARN: 'arn:pg', CONFIG_DB_SECRET_ARN: 'arn:docdb' });
    expect(clientConfig(env)).toEqual({ region: 'ap-south-1' });
  });

  it('refuses to start without a database setting', () => {
    expect(() => loadEnv({})).toThrow(/PG_URL/);
  });
});

describe('account config', () => {
  const doc = {
    _id: 'acct-wa-1',
    org_id: 'org-1',
    custom_fields: {
      channel: 'whatsapp',
      sftp_folder: '/sftpprod.campaigns/whatsapp/waba12',
      schedule_frequency: '2-min',
      add_sftp_msg_id: 'true',
      email: 'ops@example.com, client@example.com',
      v2: { pickup_owner: 'v2', report_client_folder: 'acme' },
    },
  };

  it("reads today's fields and the new v2 block", () => {
    const acct = toAccountConfig(doc);
    expect(acct.channel).toBe('WhatsApp');
    expect(acct.pollIntervalMs).toBe(120_000);
    expect(acct.callback.addSftpMsgId).toBe(true);
    expect(acct.emails).toEqual(['ops@example.com', 'client@example.com']);
    expect(acct.v2.window_close_action).toBe('STOP');
    expect(acct.v2.file_suffix).toBe('_EXP');
  });

  it('defaults WhatsApp to 80 msg/s and requires tps for SMS', () => {
    expect(accountTps(toAccountConfig(doc))).toBe(80);
    const sms = toAccountConfig({ _id: 'sms-1', custom_fields: { channel: 'sms' } });
    expect(() => accountTps(sms)).toThrow(/tps/);
  });

  it('parses schedule_frequency', () => {
    expect(parseFrequency('30-sec')).toBe(30_000);
    expect(parseFrequency('1-hour')).toBe(3_600_000);
  });
});

describe('chunk size', () => {
  it('is TPS x 30 s, between 50 and 500', () => {
    expect(chunkSize(100)).toBe(500);
    expect(chunkSize(10)).toBe(300);
    expect(chunkSize(1)).toBe(50);
  });
});
