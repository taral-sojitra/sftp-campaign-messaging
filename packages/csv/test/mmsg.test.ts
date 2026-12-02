import { describe, expect, it } from 'vitest';
import { FileRejection, parseMmsg } from '../src/index';
import { sample } from './helpers';

const rejectCode = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as FileRejection).code;
  }
  return 'no error';
};

describe('MMSG parser', () => {
  it('lets Templates take the rest of the line, unquoted commas and all', () => {
    const [en] = parseMmsg(sample('sms', 'MMSG'), 'SMS');
    expect(en).toMatchObject({
      language: 'English',
      templateId: '1007000000000000001',
      header: 'ACMEIN',
      template:
        'Dear #placeholder1#, We would love to hear your valuable feedback about your recent booking experience at Acme Motors. #form_url_tiny#',
    });
  });

  it('reads WhatsApp defaults', () => {
    const [en] = parseMmsg(sample('whatsapp', 'MMSG'), 'WhatsApp');
    expect(en).toMatchObject({ language: 'English', template: 't1_promo_offer_r3a', cta: '3ExidbU' });
    expect(en!.image).toBe('https://cdn.example.com/images/promo.png');
  });

  it('removes one pair of quotes around the template and handles quoted fields, CRLF and a BOM', () => {
    const text = '﻿Language,dlr_url,Templates\r\n"Hindi","https://x.example/cb","He said ""hi"", twice"\r\n';
    const [row] = parseMmsg(Buffer.from(text), 'WhatsApp');
    expect(row).toMatchObject({
      language: 'Hindi',
      dlrUrl: 'https://x.example/cb',
      template: 'He said "hi", twice',
    });
  });

  it('rejects whole files with their F-codes', () => {
    expect(rejectCode(() => parseMmsg(Buffer.from('Language,Templates\nEnglish,t1\n'), 'SMS'))).toBe('F002');
    expect(rejectCode(() => parseMmsg(Buffer.from('Language,dlr_url,Templates\n'), 'WhatsApp'))).toBe('F003');
    expect(rejectCode(() => parseMmsg(Buffer.from([0x4c, 0xff, 0x0a]), 'WhatsApp'))).toBe('F004');
    const twice = 'Language,dlr_url,Templates\nEnglish,https://a,t1\nenglish,https://a,t2\n';
    expect(rejectCode(() => parseMmsg(Buffer.from(twice), 'WhatsApp'))).toBe('F005');
  });
});
