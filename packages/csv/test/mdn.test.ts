import { describe, expect, it } from 'vitest';
import { type MdnEvent, FileRejection, readMdn, resolveMdnColumns } from '../src/index';
import { chunks, sample } from './helpers';

async function collect(buf: Buffer): Promise<MdnEvent[]> {
  const out: MdnEvent[] = [];
  for await (const e of readMdn(chunks(buf))) out.push(e);
  return out;
}

describe('MDN reader', () => {
  it('streams the SMS sample row by row', async () => {
    const events = await collect(sample('sms', 'MDN'));
    expect(events[0]).toEqual({
      type: 'header',
      columns: ['sftp_msg_id', 'placeholder1', 'form_url_tiny', 'MOBILE'],
    });
    expect(events.filter((e) => e.type === 'row')).toHaveLength(3);
    expect(events.at(-1)).toEqual({ type: 'end', rows: 3, lastLineTerminated: true });
  });

  it('reports a row with an unquoted comma as R006 and keeps going', async () => {
    const csv =
      'MOBILE,sftp_msg_id,name\n919999900001,id-1,ASHA\n919999900002,id-2,RAVI, JR\n919999900003,id-3,SEEMA';
    const events = await collect(Buffer.from(csv));
    expect(events.filter((e) => e.type === 'bad')).toEqual([
      { type: 'bad', line: 3, values: ['919999900002', 'id-2', 'RAVI', ' JR'], code: 'R006' },
    ]);
    expect(events.at(-1)).toEqual({ type: 'end', rows: 3, lastLineTerminated: false });
  });

  it('handles a BOM, CRLF and Hindi text', async () => {
    const csv = '﻿MOBILE,sftp_msg_id,name\r\n919999900001,id-1,आशा\r\n';
    const rows = (await collect(Buffer.from(csv))).filter((e) => e.type === 'row');
    expect(rows).toEqual([{ type: 'row', line: 2, values: ['919999900001', 'id-1', 'आशा'] }]);
  });

  it('rejects bad UTF-8 and header-only files', async () => {
    await expect(collect(Buffer.from([0x4d, 0x0a, 0xc3, 0x28]))).rejects.toMatchObject({ code: 'F004' });
    await expect(collect(Buffer.from('MOBILE,sftp_msg_id\n'))).rejects.toBeInstanceOf(FileRejection);
  });
});

describe('MDN columns', () => {
  const sms = 'Dear #placeholder1#, ... #form_url_tiny#';

  it('maps SMS placeholders to columns by name, in any order', () => {
    const cols = resolveMdnColumns(['sftp_msg_id', 'placeholder1', 'form_url_tiny', 'MOBILE'], 'SMS', sms);
    expect(cols).toEqual({
      mobile: 3,
      msgId: 0,
      vars: [
        { name: 'placeholder1', index: 1 },
        { name: 'form_url_tiny', index: 2 },
      ],
    });
  });

  it('treats extra WhatsApp columns as body variables, in header order', () => {
    const cols = resolveMdnColumns(['MOBILE', 'sftp_msg_id', 'name', 'Cta', 'Image', 'city'], 'WhatsApp');
    expect(cols.vars.map((v) => v.name)).toEqual(['name', 'city']);
    expect(cols.cta).toBe(3);
    expect(cols.image).toBe(4);
  });

  it('rejects a file missing a placeholder column (F002)', () => {
    expect(() => resolveMdnColumns(['MOBILE', 'sftp_msg_id', 'placeholder1'], 'SMS', sms)).toThrow(
      /form_url_tiny/,
    );
  });
});
