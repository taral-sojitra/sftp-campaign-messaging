import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CampaignStatus, ChunkStatus, FileStatus, LanguageStatus, formatRef, setNow } from '@scm/core';
import { decodeVars, decrypt } from '@scm/crypto';
import { codeFromNumber } from '@scm/csv';
import { testAccount } from '@scm/runtime/testing';
import { maintain } from '../src/maintenance';
import { handleFileEvent } from '../src/pairing';
import { splitLanguage } from '../src/split';
import {
  DAY,
  type Harness,
  SMS_KEY,
  SMS_PREFIX,
  WA_KEY,
  createHarness,
  resetDb,
  sample,
  smsMdn,
} from './helpers';

const sms = testAccount('acct-sms', 'sms');
const wa = testAccount('acct-wa', 'whatsapp');
const MMSG = `${SMS_KEY}_MMSG_EXP.csv`;
const MDN = `English_${SMS_KEY}_MDN_EXP.csv`;

let h: Harness;
const at = (hhmm: string) => setNow(`${DAY}T${hhmm}:00+05:30`);

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await resetDb(h);
  h.setAccounts(sms, wa);
  at('10:00');
});
afterEach(() => setNow(undefined));

/** Runs the file-events, then the split-jobs they produced. */
async function process(...fileIds: number[]) {
  for (const id of fileIds) await handleFileEvent(h, id);
  for (const job of h.sender.take<{ campaign_lang_id: number }>('split-jobs')) {
    await splitLanguage(h, job.campaign_lang_id);
  }
}

async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  return (await h.db.query<T>(sql, params)).rows[0]!;
}
async function all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await h.db.query<T>(sql, params)).rows;
}
const fileStatus = (id: number) =>
  one<{ status: number; error_code: number | null }>('SELECT status, error_code FROM files WHERE id = $1', [
    id,
  ]);
const rejectedCodes = async () =>
  (await all<{ code: number }>('SELECT code FROM rejected_rows ORDER BY row_no')).map((r) =>
    codeFromNumber(r.code),
  );

describe('pairing and split', () => {
  it('turns an SMS MMSG + MDN into one running campaign with encrypted messages', async () => {
    await process(
      await h.claim(sms, MMSG, sample('sms', 'MMSG')),
      await h.claim(sms, MDN, sample('sms', 'MDN')),
    );

    const c = await one<{
      id: number;
      status: number;
      msg_id_prefix: string;
      key_id: string;
      day: string;
      projected_finish_at: Date;
    }>('SELECT id, status, msg_id_prefix::text, key_id, day::text, projected_finish_at FROM campaigns');
    expect(c).toMatchObject({
      status: CampaignStatus.RUNNING,
      msg_id_prefix: SMS_PREFIX,
      key_id: 'org-1:20261202',
      day: DAY,
    });
    expect(c.projected_finish_at).toBeInstanceOf(Date);
    const l = await one<Record<string, unknown>>(
      'SELECT language, status, header, template_id, rows_total, rows_rejected, var_names FROM campaign_languages',
    );
    expect(l).toEqual({
      language: 'English',
      status: LanguageStatus.SENDING,
      header: 'ACMEIN',
      template_id: '1007000000000000001',
      rows_total: 3,
      rows_rejected: 0,
      var_names: ['placeholder1', 'form_url_tiny'],
    });
    const chunk = await one<{ id: number; size: number; status: number; seq: number }>(
      'SELECT id, size, status, seq FROM chunks',
    );
    expect(chunk).toMatchObject({ size: 3, status: ChunkStatus.PENDING, seq: 0 });

    const msgs = await all<{
      n: number;
      msisdn: string;
      sftp_key: string;
      sftp_raw: string | null;
      payload: Buffer;
      status: number;
    }>('SELECT n, msisdn::text, sftp_key::text, sftp_raw, payload, status FROM messages ORDER BY n');
    expect(msgs.map((m) => m.msisdn)).toEqual(['919999900001', '919999900002', '919999900003']);
    expect(msgs[0]!.sftp_key).toBe('6513270e-269e-4d37-b2a7-4de452e6b438'); // the hex after the campaign UUID
    expect(msgs[0]!.sftp_raw).toBeNull();
    const { keys } = await h.keyring.forWrite('org-1', DAY);
    const plain = decrypt(keys, formatRef({ day: DAY, chunkId: chunk.id, n: 0 }), msgs[0]!.payload);
    expect(decodeVars(plain)).toEqual({ vars: ['ASHA VERMA', 'https://example.link/ACME/aa01'] });

    const files = await all<{ status: number }>('SELECT status FROM files');
    expect(files.every((f) => f.status === FileStatus.ACCEPTED)).toBe(true);
  });

  it('parks an MDN that arrives first on a WAITING placeholder, then pairs it', async () => {
    await process(await h.claim(sms, MDN, sample('sms', 'MDN')));
    expect(await one('SELECT status, mmsg_sha256 FROM campaigns')).toEqual({
      status: CampaignStatus.WAITING,
      mmsg_sha256: null,
    });
    expect(await one('SELECT status FROM campaign_languages')).toEqual({
      status: LanguageStatus.WAITING_MMSG,
    });

    await process(await h.claim(sms, MMSG, sample('sms', 'MMSG')));
    expect((await all('SELECT 1 FROM campaigns')).length).toBe(1);
    expect(await one("SELECT status, dlr_url <> '' AS has_url FROM campaign_languages")).toEqual({
      status: LanguageStatus.SENDING,
      has_url: true,
    });
    expect((await all('SELECT 1 FROM messages')).length).toBe(3);
  });

  it('splits a language of a campaign the client rejected while it waited: its chunks are REJECTED', async () => {
    await process(await h.claim(sms, MMSG, sample('sms', 'MMSG')));
    await h.db.query('UPDATE campaigns SET status = $1', [CampaignStatus.REJECTED]);
    await process(await h.claim(sms, MDN, sample('sms', 'MDN')));
    expect(await one('SELECT status FROM campaigns')).toEqual({ status: CampaignStatus.REJECTED });
    const chunks = await all<{ status: number }>('SELECT status FROM chunks');
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c.status === ChunkStatus.REJECTED)).toBe(true);
  });

  it('handles WhatsApp: language code, and Cta stored only where it differs from the MMSG', async () => {
    await process(
      await h.claim(wa, `${WA_KEY}_MMSG_EXP.csv`, sample('whatsapp', 'MMSG')),
      await h.claim(wa, `English_${WA_KEY}_MDN_EXP.csv`, sample('whatsapp', 'MDN')),
    );
    expect(await one('SELECT lang_code, template, cta FROM campaign_languages')).toEqual({
      lang_code: 'en',
      template: 't1_promo_offer_r3a',
      cta: '3ExidbU',
    });
    const chunk = await one<{ id: number }>('SELECT id FROM chunks');
    const msgs = await all<{ n: number; payload: Buffer }>('SELECT n, payload FROM messages ORDER BY n');
    const { keys } = await h.keyring.forWrite('org-1', DAY);
    const vars = msgs.map((m) =>
      decodeVars(decrypt(keys, formatRef({ day: DAY, chunkId: chunk.id, n: m.n }), m.payload)),
    );
    expect(vars).toEqual([{ vars: [] }, { vars: [], cta: '3ExidbV' }]);
  });

  it('is safe to run twice: a redelivered event or split job changes nothing', async () => {
    const mmsg = await h.claim(sms, MMSG, sample('sms', 'MMSG'));
    const mdn = await h.claim(sms, MDN, sample('sms', 'MDN'));
    await process(mmsg, mdn);
    await h.db.query('UPDATE files SET status = $1', [FileStatus.CLAIMED]); // as if the ACCEPTED update was lost
    await process(mmsg, mdn);
    const lang = await one<{ id: number }>('SELECT id FROM campaign_languages');
    expect(await splitLanguage(h, lang.id)).toBeNull();
    expect((await all('SELECT 1 FROM campaigns')).length).toBe(1);
    expect((await all('SELECT 1 FROM campaign_languages')).length).toBe(1);
    expect((await all('SELECT 1 FROM messages')).length).toBe(3);
  });

  it('cuts chunks by account TPS and resumes a split that stopped half-way', async () => {
    // tps 1 → 30 s of traffic → the 50-row minimum chunk.
    const slow = testAccount('acct-sms', 'sms', { tps: 1 });
    h.setAccounts(slow);
    await handleFileEvent(h, await h.claim(slow, MMSG, sample('sms', 'MMSG')));
    await handleFileEvent(h, await h.claim(slow, MDN, smsMdn(120)));
    const [job] = h.sender.take<{ campaign_lang_id: number }>('split-jobs');
    await splitLanguage(h, job!.campaign_lang_id);
    expect((await all<{ size: number }>('SELECT size FROM chunks ORDER BY seq')).map((c) => c.size)).toEqual([
      50, 50, 20,
    ]);

    // Crash after the second chunk: the third chunk and the final counts never happened.
    await h.db.query('DELETE FROM messages WHERE chunk_id = (SELECT id FROM chunks WHERE seq = 2)');
    await h.db.query('DELETE FROM chunks WHERE seq = 2');
    await h.db.query('UPDATE campaign_languages SET status = $1, rows_total = NULL', [LanguageStatus.READY]);
    await splitLanguage(h, job!.campaign_lang_id);
    expect((await all<{ size: number }>('SELECT size FROM chunks ORDER BY seq')).map((c) => c.size)).toEqual([
      50, 50, 20,
    ]);
    expect((await all('SELECT 1 FROM messages')).length).toBe(120);
    expect(await rejectedCodes()).toEqual([]);
    expect(await one('SELECT rows_total, status FROM campaign_languages')).toEqual({
      rows_total: 120,
      status: LanguageStatus.SENDING,
    });
  });

  it('rejects bad rows with their codes and keeps the rest', async () => {
    const dupId = `${SMS_PREFIX}-${'a'.repeat(32)}`;
    const mdn = smsMdn(2, [
      `${SMS_PREFIX}-${'b'.repeat(32)},X,https://x,9112345678`, // R001 bad mobile
      `,X,https://x,919999911111`, // R002 no id
      `${dupId},X,https://x,919999922222`,
      `${dupId},Y,https://y,919999933333`, // R003 same id again
      `${SMS_PREFIX}-${'c'.repeat(32)},,https://x,919999944444`, // R005 empty placeholder
      `${SMS_PREFIX}-${'d'.repeat(32)},X,https://x,919999955555,extra`, // R006 extra field
    ]);
    await process(await h.claim(sms, MMSG, sample('sms', 'MMSG')), await h.claim(sms, MDN, mdn));
    expect(await rejectedCodes()).toEqual(['R001', 'R002', 'R003', 'R005', 'R006']);
    expect(await one('SELECT rows_total, rows_rejected FROM campaign_languages')).toEqual({
      rows_total: 8,
      rows_rejected: 5,
    });
    expect((await all('SELECT 1 FROM messages')).length).toBe(3);
    const r6 = await one('SELECT row_no, msisdn, sftp_msg_id FROM rejected_rows WHERE code = 106');
    expect(r6).toEqual({ row_no: 8, msisdn: '919999955555', sftp_msg_id: `${SMS_PREFIX}-${'d'.repeat(32)}` });
  });

  it('rejects an sftp_msg_id already used today by another campaign (R003)', async () => {
    await process(
      await h.claim(sms, MMSG, sample('sms', 'MMSG')),
      await h.claim(sms, MDN, sample('sms', 'MDN')),
    );
    const key2 = SMS_KEY.replace('SEG-00000001', 'SEG-00000009');
    await process(
      await h.claim(sms, `${key2}_MMSG_EXP.csv`, sample('sms', 'MMSG')),
      await h.claim(sms, `English_${key2}_MDN_EXP.csv`, sample('sms', 'MDN')),
    );
    expect(await rejectedCodes()).toEqual(['R003', 'R003', 'R003']);
    expect((await all('SELECT 1 FROM messages')).length).toBe(3);
    // Its only chunk ended up empty: done, nothing to send.
    expect(
      (await all<{ size: number; status: number }>('SELECT size, status FROM chunks ORDER BY id'))[1],
    ).toEqual({
      size: 0,
      status: ChunkStatus.DONE,
    });
  });
});

describe('file rejections', () => {
  it('rejects an MMSG with a missing column (F002): error file, alert, REJECTED', async () => {
    const id = await h.claim(sms, MMSG, 'Language,dlr_url,Templates\nEnglish,http://x,Hi\n');
    await process(id);
    expect(await fileStatus(id)).toEqual({ status: FileStatus.REJECTED, error_code: 2 });
    expect(h.sftp.files.get(`/in/reports/02-12-2026/acct-sms/${SMS_KEY}_MMSG_EXP_ERROR.csv`)).toBe(
      'code,reason\nF002,"A required column is missing: template_id, HEADER"\n',
    );
    expect(h.alerter.sent.map((a) => a.key)).toEqual([`F002:acct-sms:${DAY}:${MMSG}`]);
    expect((await all('SELECT 1 FROM campaigns')).length).toBe(0);
  });

  it('rejects a misnamed file (F001)', async () => {
    const id = await h.claim(sms, `${SMS_KEY}_MMSG.csv`, sample('sms', 'MMSG'));
    await process(id);
    expect(await fileStatus(id)).toEqual({ status: FileStatus.REJECTED, error_code: 1 });
  });

  it('rejects an MDN without a final line ending when last_line_check is reject (F008)', async () => {
    const strict = testAccount('acct-sms', 'sms', { last_line_check: 'reject' });
    h.setAccounts(strict);
    const id = await h.claim(strict, MDN, smsMdn(2).trimEnd());
    await process(id);
    expect(await fileStatus(id)).toEqual({ status: FileStatus.REJECTED, error_code: 8 });
  });

  it('rejects an MDN missing a placeholder column at split time, and its campaign with it', async () => {
    const mdn = await h.claim(sms, MDN, 'sftp_msg_id,placeholder1,MOBILE\nx,y,919999900001\n');
    await process(await h.claim(sms, MMSG, sample('sms', 'MMSG')), mdn);
    expect(await fileStatus(mdn)).toEqual({ status: FileStatus.REJECTED, error_code: 2 });
    expect(await one('SELECT status FROM campaign_languages')).toEqual({ status: LanguageStatus.REJECTED });
    expect(await one('SELECT status FROM campaigns')).toEqual({ status: CampaignStatus.REJECTED });
  });
});

describe('admission', () => {
  it('alerts when the account cannot finish by 9 PM, and rejects with admission=reject', async () => {
    at('20:58');
    const strict = testAccount('acct-sms', 'sms', { tps: 1, admission: 'reject' });
    h.setAccounts(strict);
    await process(
      await h.claim(strict, MMSG, sample('sms', 'MMSG')),
      await h.claim(strict, MDN, smsMdn(200)),
    );
    expect(h.alerter.sent.map((a) => a.key)).toEqual([expect.stringMatching(/^admission:acct-sms:/)]);
    expect(await one('SELECT status FROM campaign_languages')).toEqual({ status: LanguageStatus.REJECTED });
    expect(
      new Set((await all<{ status: number }>('SELECT status FROM chunks')).map((c) => c.status)),
    ).toEqual(new Set([ChunkStatus.REJECTED]));
    expect(await one('SELECT status FROM campaigns')).toEqual({ status: CampaignStatus.REJECTED });
  });

  it('only warns by default', async () => {
    at('20:58');
    const slow = testAccount('acct-sms', 'sms', { tps: 1 });
    h.setAccounts(slow);
    await process(await h.claim(slow, MMSG, sample('sms', 'MMSG')), await h.claim(slow, MDN, smsMdn(200)));
    expect(h.alerter.sent).toHaveLength(1);
    expect(await one('SELECT status FROM campaign_languages')).toEqual({ status: LanguageStatus.SENDING });
  });
});

describe('maintenance', () => {
  it('alerts on a language waiting past partner_wait_minutes, once', async () => {
    at('10:00');
    await process(await h.claim(sms, MDN, sample('sms', 'MDN')));
    at('10:30');
    expect((await maintain(h)).waitAlerts).toBe(0);
    at('11:01');
    expect((await maintain(h)).waitAlerts).toBe(1);
    expect((await maintain(h)).waitAlerts).toBe(0);
  });

  it('at 8:30 PM rejects an MDN with no MMSG (F006) and an MMSG language with no MDN', async () => {
    const mdn = await h.claim(sms, MDN, sample('sms', 'MDN'));
    const key2 = SMS_KEY.replace('SEG-00000001', 'SEG-00000009');
    await process(mdn, await h.claim(sms, `${key2}_MMSG_EXP.csv`, sample('sms', 'MMSG')));
    at('20:29');
    expect((await maintain(h)).rejectedLanguages).toBe(0);
    at('20:31');
    expect(await maintain(h)).toMatchObject({ rejectedLanguages: 2, rejectedFiles: 1 });
    expect(await fileStatus(mdn)).toEqual({ status: FileStatus.REJECTED, error_code: 6 });
    expect((await all<{ status: number }>('SELECT status FROM campaigns')).map((c) => c.status)).toEqual([
      CampaignStatus.REJECTED,
      CampaignStatus.REJECTED,
    ]);
    // (both also got a waiting alert during the day)
    expect(h.alerter.sent.map((a) => a.key.split(':')[0]).sort()).toEqual(['F006', 'nomdn', 'wait', 'wait']);
  });

  it('rejects a second MDN for a language that waited unattached (F006)', async () => {
    const first = await h.claim(sms, MDN, sample('sms', 'MDN'));
    const second = await h.claim(sms, MDN, smsMdn(1)); // same name, different content
    await process(first, second);
    expect(await fileStatus(second)).toEqual({ status: FileStatus.ACCEPTED, error_code: null });
    at('20:31');
    await maintain(h);
    expect(await fileStatus(second)).toEqual({ status: FileStatus.REJECTED, error_code: 6 });
  });
});

describe('MDN column limits', () => {
  it('takes a 134-column WhatsApp MDN: 130 body variables in header order', async () => {
    const names = Array.from({ length: 130 }, (_, i) => `var${i + 1}`);
    const header = ['MOBILE', 'sftp_msg_id', ...names, 'Cta', 'Image'];
    const row = (i: number) =>
      [
        `91999990${String(i).padStart(4, '0')}`,
        `66666666-7777-4888-9999-aaaaaaaaaaaa-${String(i).padStart(32, '0')}`,
      ]
        .concat(names.map((n) => `${n}-${i}`))
        .concat(['3ExidbU', 'https://cdn.example.com/images/promo.png'])
        .join(',');
    const mdn = [header.join(','), row(1), row(2)].join('\n') + '\n';
    await process(
      await h.claim(wa, `${WA_KEY}_MMSG_EXP.csv`, sample('whatsapp', 'MMSG')),
      await h.claim(wa, `English_${WA_KEY}_MDN_EXP.csv`, mdn),
    );
    const lang = await one<{ var_names: string[]; status: number }>(
      'SELECT var_names, status FROM campaign_languages',
    );
    expect(lang.status).toBe(LanguageStatus.SENDING);
    expect(lang.var_names).toEqual(names);
    const chunk = await one<{ id: number }>('SELECT id FROM chunks');
    const m = await one<{ payload: Buffer }>('SELECT payload FROM messages WHERE n = 1');
    const { keys } = await h.keyring.forWrite('org-1', DAY);
    const vars = decodeVars(decrypt(keys, formatRef({ day: DAY, chunkId: chunk.id, n: 1 }), m.payload));
    expect(vars.vars).toHaveLength(130);
    expect(vars.vars[129]).toBe('var130-2');
    expect(vars.cta).toBeUndefined(); // same as the MMSG
  });

  it('rejects an SMS MDN with more than 12 columns (F009)', async () => {
    const header = [
      'sftp_msg_id',
      'placeholder1',
      'form_url_tiny',
      'MOBILE',
      ...Array.from({ length: 9 }, (_, i) => `x${i}`),
    ];
    const mdn = await h.claim(sms, MDN, `${header.join(',')}\n${header.map(() => 'v').join(',')}\n`);
    await process(await h.claim(sms, MMSG, sample('sms', 'MMSG')), mdn);
    expect(await fileStatus(mdn)).toEqual({ status: FileStatus.REJECTED, error_code: 9 });
  });
});
