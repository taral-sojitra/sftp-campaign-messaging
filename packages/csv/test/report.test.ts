import { describe, expect, it } from 'vitest';
import { REPORT_COLUMNS, reportHeader, reportLine, summaryCsv } from '../src/index';

/**
 * Golden lines: today's SMS and WhatsApp report rows, with names, numbers and brands
 * replaced. Quoting, NA values, the bare false, time formats and the SMS IST quirk are
 * exactly as in the real samples.
 */
const SMS_CAMPAIGN = 'SEG-00000001-1_30-11-2026_11111111-2222-4333-8444-555555555555';
const WA_CAMPAIGN = 'SEG-00000002-1_29-11-2026_66666666-7777-4888-9999-aaaaaaaaaaaa';

describe('report writer', () => {
  it("writes the 19-column header in today's order", () => {
    expect(REPORT_COLUMNS).toHaveLength(19);
    expect(reportHeader()).toBe(
      '"sender_id","submit_ids","message","channel","createdAt","template_id","contacts","owner","campaign_name","country","delivery_status","submit_date","done_date","OS","IP","click_time","is_clicked","error_code","error_description"\n',
    );
  });

  it("matches today's SMS row, with submit and done dates in IST labelled Z", () => {
    const line = reportLine({
      senderId: 'ACMEIN',
      submitId: '56f71540-784d-4e4a-bc88-f1314b816caa',
      message:
        'Dear SEEMA, We would love to hear your valuable feedback about your recent booking experience at Acme Motors. https://example.link/ACME/aa03',
      channel: 'SMS',
      createdAt: new Date('2026-11-30T10:30:18.062Z'),
      templateId: '1007000000000000001',
      contacts: '919999900003',
      campaignName: SMS_CAMPAIGN,
      status: 'DELIVERED',
      submitAt: new Date('2026-11-30T10:30:17.412Z'),
      doneAt: new Date('2026-11-30T10:30:17.000Z'),
      errorCode: null,
      errorDescription: 'Message successfully delivered to the user',
    });
    expect(line).toBe(
      `"ACMEIN","56f71540-784d-4e4a-bc88-f1314b816caa","Dear SEEMA, We would love to hear your valuable feedback about your recent booking experience at Acme Motors. https://example.link/ACME/aa03","SMS","2026-11-30T10:30:18.062Z","1007000000000000001","919999900003","NA","${SMS_CAMPAIGN}","India","DELIVERED","2026-11-30T16:00:17.000Z","2026-11-30T16:00:17.000Z","NA","NA","NA",false,"NA","Message successfully delivered to the user"\n`,
    );
  });

  it("matches today's WhatsApp rows, in real UTC", () => {
    const base = {
      senderId: '919999900099',
      message: 't1_promo_offer_r3a',
      channel: 'WhatsApp' as const,
      contacts: '919999900011',
      campaignName: WA_CAMPAIGN,
    };
    expect(
      reportLine({
        ...base,
        submitId: '3cd32cdd-c608-43b9-b616-b17dd44d4cd1',
        createdAt: new Date('2026-11-29T11:10:46.795Z'),
        status: 'FAILED',
        submitAt: new Date('2026-11-29T11:10:45.000Z'),
        doneAt: new Date('2026-11-29T11:10:49.000Z'),
        errorCode: '131049',
        errorDescription: 'This message was not delivered to maintain healthy ecosystem engagement.',
      }),
    ).toBe(
      `"919999900099","3cd32cdd-c608-43b9-b616-b17dd44d4cd1","t1_promo_offer_r3a","WhatsApp","2026-11-29T11:10:46.795Z","NA","919999900011","NA","${WA_CAMPAIGN}","India","FAILED","2026-11-29T11:10:45.000Z","2026-11-29T11:10:49.000Z","NA","NA","NA",false,"131049","This message was not delivered to maintain healthy ecosystem engagement."\n`,
    );
    expect(
      reportLine({
        ...base,
        submitId: 'c81c83b2-5bb0-4c5b-9550-c2bb2506c599',
        createdAt: new Date('2026-11-29T11:02:00.481Z'),
        status: 'READ',
        submitAt: new Date('2026-11-29T11:02:00.000Z'),
        doneAt: new Date('2026-11-29T11:10:00.000Z'),
      }),
    ).toBe(
      `"919999900099","c81c83b2-5bb0-4c5b-9550-c2bb2506c599","t1_promo_offer_r3a","WhatsApp","2026-11-29T11:02:00.481Z","NA","919999900011","NA","${WA_CAMPAIGN}","India","READ","2026-11-29T11:02:00.000Z","2026-11-29T11:10:00.000Z","NA","NA","NA",false,"NA","NA"\n`,
    );
  });

  it('doubles inner quotes and writes NA for a stopped row', () => {
    const line = reportLine({
      senderId: 'ACMEIN',
      message: 'Say "hi"',
      channel: 'SMS',
      createdAt: new Date('2026-11-30T10:00:00.000Z'),
      templateId: '1',
      contacts: '919999900001',
      campaignName: SMS_CAMPAIGN,
      status: 'STOP',
    });
    expect(line).toContain('"NA","Say ""hi""","SMS"');
    expect(line).toContain('"STOP","NA","NA"');
  });
});

describe('summary CSV', () => {
  it('has a row per language and an ALL row that adds up', () => {
    const csv = summaryCsv(SMS_CAMPAIGN, 'SMS', [
      { language: 'English', finalCounts: [0, 2, 1, 3, 40, 0, 4, 0, 5], invalidRows: 2 },
      { language: 'Hindi', finalCounts: [0, 0, 0, 0, 10, 0, 0, 1, 0], invalidRows: 0 },
    ]);
    expect(csv.split('\n')).toEqual([
      '"campaign_name","channel","language","total_rows","invalid_rows","submitted","sent","delivered","read","failed","stop","rejected"',
      `"${SMS_CAMPAIGN}","SMS","English",57,2,3,3,40,0,4,5,0`,
      `"${SMS_CAMPAIGN}","SMS","Hindi",11,0,0,0,10,0,0,0,1`,
      `"${SMS_CAMPAIGN}","SMS","ALL",68,2,3,3,50,0,4,5,1`,
      '',
    ]);
  });
});
