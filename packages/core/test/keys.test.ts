import { describe, expect, it } from 'vitest';
import { formatRef, joinSftpMsgId, parseRef, prefixFromCampaignKey, splitSftpMsgId } from '../src/keys';

const PREFIX = '11111111-2222-4333-8444-555555555555';
const CAMPAIGN = `SEG-00000001-1_29-11-2026_${PREFIX}`;

describe('message keys', () => {
  it('round-trips the ref sent to Kaleyra', () => {
    const ref = formatRef({ day: '2026-12-01', chunkId: 48213, n: 37 });
    expect(ref).toBe('20261201-48213-37');
    expect(parseRef(ref)).toEqual({ day: '2026-12-01', chunkId: 48213, n: 37 });
  });

  it('rejects refs that are not ours', () => {
    expect(parseRef('customer1')).toBeNull();
    expect(parseRef('20261201-1-99999')).toBeNull();
    expect(parseRef('')).toBeNull();
  });
});

describe('sftp_msg_id storage', () => {
  it('takes the campaign prefix from the end of the campaign key', () => {
    expect(prefixFromCampaignKey(CAMPAIGN)).toBe(PREFIX);
    expect(prefixFromCampaignKey('no-uuid-here')).toBeNull();
  });

  it('keeps only the 32 hex digits of a pattern ID', () => {
    const id = `${PREFIX}-70ef1045ad2241e997640c5f9d25c075`;
    const stored = splitSftpMsgId(id, 'acct-1', PREFIX);
    expect(stored).toEqual({ key: '70ef1045-ad22-41e9-9764-0c5f9d25c075', raw: null });
    expect(joinSftpMsgId(PREFIX, stored.key, stored.raw)).toBe(id);
  });

  it('keeps other IDs whole and hashes them with the account', () => {
    const a = splitSftpMsgId('1001', 'acct-1', PREFIX);
    const b = splitSftpMsgId('1001', 'acct-2', PREFIX);
    expect(a.raw).toBe('1001');
    expect(a.key).not.toBe(b.key);
    expect(joinSftpMsgId(PREFIX, a.key, a.raw)).toBe('1001');
  });

  it('treats a pattern ID with another campaign UUID as raw', () => {
    const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee-70ef1045ad2241e997640c5f9d25c075';
    expect(splitSftpMsgId(other, 'acct-1', PREFIX).raw).toBe(other);
  });
});
