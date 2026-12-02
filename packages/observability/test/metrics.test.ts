import { describe, expect, it } from 'vitest';
import { Metrics, msisdnLast4 } from '../src/index';

describe('metrics', () => {
  it('sums counters in memory and writes one EMF line per metric and dimension set', () => {
    const lines: string[] = [];
    const m = new Metrics('SftpCampaign', { service: 'sender' }, (l) => lines.push(l));
    m.count('messages_submitted', 10, { account: 'a1', channel: 'SMS' });
    m.count('messages_submitted', 5, { account: 'a1', channel: 'SMS' });
    m.timing('kaleyra_latency_ms', 180, { channel: 'SMS' });
    m.timing('kaleyra_latency_ms', 220, { channel: 'SMS' });
    m.flush();
    expect(lines).toHaveLength(2);
    const counter = JSON.parse(lines[0]!);
    expect(counter).toMatchObject({
      service: 'sender',
      account: 'a1',
      channel: 'SMS',
      messages_submitted: 15,
    });
    expect(counter._aws.CloudWatchMetrics[0].Dimensions).toEqual([['service', 'account', 'channel']]);
    expect(JSON.parse(lines[1]!).kaleyra_latency_ms).toEqual([180, 220]);
  });
});

describe('masking', () => {
  it('shows only the last 4 digits of a mobile number', () => {
    expect(msisdnLast4('919999900001')).toBe('****0001');
  });
});
