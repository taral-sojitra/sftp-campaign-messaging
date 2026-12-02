import { describe, expect, it } from 'vitest';
import { type RowContext, resolveMdnColumns, validateRow } from '../src/index';

const PREFIX = '11111111-2222-4333-8444-555555555555';
const template = 'Dear #placeholder1#, visit #form_url_tiny#';
const sms: RowContext = {
  channel: 'SMS',
  cols: resolveMdnColumns(['sftp_msg_id', 'placeholder1', 'form_url_tiny', 'MOBILE'], 'SMS', template),
  accountId: 'acct-1',
  campaignPrefix: PREFIX,
  checkMsgIdPrefix: false,
  smsTemplate: template,
};
const id = `${PREFIX}-70ef1045ad2241e997640c5f9d25c075`;

describe('row validation', () => {
  it('accepts a good SMS row and keeps only the variables', () => {
    const r = validateRow([id, 'ASHA', 'https://example.link/a', '919999900001'], sms);
    expect(r).toMatchObject({ ok: true, msisdn: '919999900001', vars: ['ASHA', 'https://example.link/a'] });
    if (r.ok) expect(r.stored.raw).toBeNull();
  });

  it('gives each failure its R-code', () => {
    expect(validateRow([id, 'A', 'u', '91999990000'], sms)).toMatchObject({ ok: false, code: 'R001' });
    expect(validateRow([id, 'A', 'u', '915999900001'], sms)).toMatchObject({ ok: false, code: 'R001' });
    expect(validateRow(['', 'A', 'u', '919999900001'], sms)).toMatchObject({ ok: false, code: 'R002' });
    expect(validateRow([id, '', 'u', '919999900001'], sms)).toMatchObject({ ok: false, code: 'R005' });
    expect(validateRow([id, 'x'.repeat(4001), 'u', '919999900001'], sms)).toMatchObject({
      ok: false,
      code: 'R008',
    });
    expect(
      validateRow(['other-id', 'A', 'u', '919999900001'], { ...sms, checkMsgIdPrefix: true }),
    ).toMatchObject({
      ok: false,
      code: 'R004',
    });
  });

  it('stores a WhatsApp Cta or Image only when it differs from the MMSG value', () => {
    const wa: RowContext = {
      channel: 'WhatsApp',
      cols: resolveMdnColumns(['MOBILE', 'sftp_msg_id', 'Cta', 'Image'], 'WhatsApp'),
      accountId: 'acct-2',
      campaignPrefix: PREFIX,
      checkMsgIdPrefix: false,
      mmsgCta: '3ExidbU',
      mmsgImage: 'https://cdn.example.com/a.png',
    };
    const same = validateRow(['919999900011', id, '3ExidbU', 'https://cdn.example.com/a.png'], wa);
    const diff = validateRow(['919999900012', id, '3ExidbV', 'https://cdn.example.com/a.png'], wa);
    expect(same).toMatchObject({ ok: true, vars: [] });
    expect(same).not.toHaveProperty('cta');
    expect(diff).toMatchObject({ ok: true, cta: '3ExidbV' });
  });

  it('checks the WhatsApp variable count against the template (R007)', () => {
    const wa: RowContext = {
      channel: 'WhatsApp',
      cols: resolveMdnColumns(['MOBILE', 'sftp_msg_id', 'name'], 'WhatsApp'),
      accountId: 'a',
      campaignPrefix: PREFIX,
      checkMsgIdPrefix: false,
      waBodyParams: 2,
    };
    expect(validateRow(['919999900011', id, 'ASHA'], wa)).toMatchObject({ ok: false, code: 'R007' });
  });
});
