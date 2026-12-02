import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import RedisMock from 'ioredis-mock';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AccountConfig } from '@scm/config';
import { ChunkStatus, MessageStatus, setNow } from '@scm/core';
import { Keyring } from '@scm/crypto';
import { fakeKms } from '@scm/crypto/testing';
import { REJECTIONS } from '@scm/csv';
import {
  type Database,
  ErrorCatalog,
  dataKeyStore,
  ensurePartitions,
  markCampaignsDone,
  migrate,
} from '@scm/db';
import { pgliteDatabase, seedCampaign } from '@scm/db/testing';
import { Metrics, createLogger } from '@scm/observability';
import type { Redis } from '@scm/runtime';
import { MemoryMailer, MemoryObjectStore, MemoryQueue, testAccount } from '@scm/runtime/testing';
import { connectSftp } from '@scm/sftp';
import { type TestSftpServer, startTestSftpServer } from '@scm/sftp/testing';
import { type ReportDeps, buildReport, sweepReports } from '../src/report';

const DAY = '2026-12-02';
const KEY = 'SEG-00000001-1_02-12-2026_11111111-2222-4333-8444-555555555555';
let db: Database;
const redis = new RedisMock() as unknown as Redis;
let keyring: Keyring;
let server: TestSftpServer;
let root: string;
let objects: MemoryObjectStore;
let mailer: MemoryMailer;
let queue: MemoryQueue;

const sms = testAccount(
  'acct-sms',
  'sms',
  {},
  { sftp_folder: '/sftpprod.campaigns/sms/acme', email: 'a@x.test,b@x.test' },
);
const wa = testAccount(
  'acct-wa',
  'whatsapp',
  { kaleyra: { sid: 'S', api_key_secret_arn: 'k', whatsapp_number: '919999900099' } },
  { sftp_folder: '/sftpprod.campaigns/whatsapp/acme' },
);

function deps(): ReportDeps {
  const accounts = new Map<string, AccountConfig>([
    [sms.id, sms],
    [wa.id, wa],
  ]);
  return {
    db,
    redis,
    objects,
    sender: queue,
    mailer,
    accounts: { get: async (id) => accounts.get(id)! },
    keyring,
    connect: () =>
      connectSftp({
        host: '127.0.0.1',
        port: server.port,
        username: server.username,
        privateKey: server.privateKey,
      }),
    log: createLogger('test', 'test', 'silent'),
  };
}

/** Quoted CSV line → cells (is_clicked is the one bare value). */
const cells = (line: string) =>
  [...line.matchAll(/"((?:[^"]|"")*)"|([^,]+)/g)].map((m) => (m[1] ?? m[2]!).replaceAll('""', '"'));

async function seedSms() {
  const { id, keys } = await keyring.forWrite('org-1', DAY);
  const seeded = await seedCampaign(db, {
    accountId: sms.id,
    channel: 1,
    day: DAY,
    keyId: id,
    keys,
    campaignKey: KEY,
    rows: Array.from({ length: 4 }, (_, i) => ({
      msisdn: `9199999000${i}0`,
      vars: [`Name ${i}`, `https://x/${i}`],
    })),
    chunkSize: 2,
    template: 'Dear #name#, see #url#',
    varNames: ['name', 'url'],
    templateId: '1007000000000000001',
    header: 'ACMEIN',
  });
  const [c0, c1] = seeded.chunkIds as [number, number];
  const catalog = new ErrorCatalog(db);
  const delivered = await catalog.id(1, null, 'Message successfully delivered to the user.');
  const dnd = await catalog.id(1, 'DND-NUM', 'DND number');
  const set = (chunk: number, n: number, sql: string, params: unknown[] = []) =>
    db.query(`UPDATE messages SET ${sql} WHERE chunk_id = $1 AND n = $2`, [chunk, n, ...params]);
  await set(
    c0,
    0,
    `status = 4, submit_id = 'sub-0', submit_at = '2026-12-02T05:00:00.123Z', done_at = '2026-12-02T05:00:05.900Z', err = $3`,
    [delivered],
  );
  await set(
    c0,
    1,
    `status = 6, submit_id = 'sub-1', submit_at = '2026-12-02T05:00:01.500Z', done_at = '2026-12-02T05:00:09.000Z', err = $3`,
    [dnd],
  );
  await set(c1, 0, `status = 2, submit_at = '2026-12-02T05:00:02.000Z'`);
  await db.query('UPDATE chunks SET status = $2 WHERE id = $1', [c1, ChunkStatus.STOPPED]); // row 1 never sent → STOP
  const file = await db.query<{ id: number }>(
    `INSERT INTO files (account_id, day, name, type, campaign_key, language, sha256, picked_at, status)
     VALUES ($1, $2, 'English_x_MDN_EXP.csv', 2, $3, 'English', '\\x01', '2026-12-02T04:58:00.000Z', 1) RETURNING id`,
    [sms.id, DAY, KEY],
  );
  await db.query(
    'UPDATE campaign_languages SET mdn_file_id = $2, rows_rejected = 1, rows_total = 5 WHERE id = $1',
    [seeded.langId, file.rows[0]!.id],
  );
  await db.query(
    `INSERT INTO rejected_rows (campaign_lang_id, row_no, msisdn, sftp_msg_id, code) VALUES ($1, 5, '9112345678', 'x', 101)`,
    [seeded.langId],
  );
  return { ...seeded, c0, c1 };
}

beforeAll(async () => {
  db = pgliteDatabase(new PGlite());
  await migrate(db);
  await ensurePartitions(db, DAY, 1);
  keyring = new Keyring(fakeKms, dataKeyStore(db));
  root = mkdtempSync(join(tmpdir(), 'reports-'));
  server = await startTestSftpServer(root);
});
afterAll(async () => {
  setNow(undefined);
  await server?.close();
});
beforeEach(async () => {
  await db.exec(
    'TRUNCATE files, campaigns, campaign_languages, chunks, messages, rejected_rows, error_catalog RESTART IDENTITY CASCADE',
  );
  await (redis as unknown as { flushall(): Promise<void> }).flushall();
  objects = new MemoryObjectStore();
  mailer = new MemoryMailer();
  queue = new MemoryQueue();
  setNow(`${DAY}T23:30:00+05:30`);
});

describe('Report Builder', () => {
  it("writes today's report: newest first, status rules, then the rejected rows", async () => {
    const { c1, campaignId, langId } = await seedSms();
    const result = await buildReport(deps(), campaignId);
    expect(result).toMatchObject({
      rows: 4,
      rejectedRows: 1,
      emailed: true,
      path: `/sftpprod.campaigns/reports/02-12-2026/acme/${KEY}_Report.csv`,
    });

    const file = join(root, `sftpprod.campaigns/reports/02-12-2026/acme/${KEY}_Report.csv`);
    expect(existsSync(`${file}.part`)).toBe(false);
    const text = readFileSync(file, 'utf8');
    expect(objects.objects.get(`reports/acct-sms/02-12-2026/${KEY}_Report.csv`)?.toString()).toBe(text);
    const lines = text.split('\n');
    expect(lines.at(-1)).toBe(''); // ends with a newline
    expect(lines[0]).toBe(
      '"sender_id","submit_ids","message","channel","createdAt","template_id","contacts","owner","campaign_name","country","delivery_status","submit_date","done_date","OS","IP","click_time","is_clicked","error_code","error_description"',
    );
    const chunkCreated = (
      await db.query<{ created_at: Date }>('SELECT created_at FROM chunks WHERE id = $1', [c1])
    ).rows[0]!.created_at;
    const rows = lines.slice(1, -1).map(cells);
    // [contacts, delivery_status, submit_ids, createdAt, submit_date, done_date, error_code, error_description, message]
    const pick = (r: string[]) => [r[6], r[10], r[1], r[4], r[11], r[12], r[17], r[18], r[2]];
    expect(rows.map(pick)).toEqual([
      [
        '919999900030',
        'STOP',
        'NA',
        chunkCreated.toISOString(),
        'NA',
        'NA',
        'NA',
        'NA',
        'Dear Name 3, see https://x/3',
      ],
      [
        '919999900020',
        'SUBMITTED',
        'NA',
        '2026-12-02T05:00:02.000Z',
        '2026-12-02T10:30:02.000Z',
        'NA',
        'NA',
        'NA',
        'Dear Name 2, see https://x/2',
      ],
      [
        '919999900010',
        'FAILED',
        'sub-1',
        '2026-12-02T05:00:01.500Z',
        '2026-12-02T10:30:01.000Z',
        '2026-12-02T10:30:09.000Z',
        'DND-NUM',
        'DND number',
        'Dear Name 1, see https://x/1',
      ],
      [
        '919999900000',
        'DELIVERED',
        'sub-0',
        '2026-12-02T05:00:00.123Z',
        '2026-12-02T10:30:00.000Z',
        '2026-12-02T10:30:05.000Z',
        'NA',
        'Message successfully delivered to the user.',
        'Dear Name 0, see https://x/0',
      ],
      [
        '9112345678',
        'REJECTED',
        'NA',
        '2026-12-02T04:58:00.000Z',
        'NA',
        'NA',
        'R001',
        REJECTIONS.R001,
        'Dear #name#, see #url#',
      ],
    ]);
    // The fixed columns, and is_clicked bare.
    expect([
      rows[0]![0],
      rows[0]![3],
      rows[0]![5],
      rows[0]![7],
      rows[0]![8],
      rows[0]![9],
      rows[0]![16],
    ]).toEqual(['ACMEIN', 'SMS', '1007000000000000001', 'NA', KEY, 'India', 'false']);
    expect(lines[1]).toContain(',false,');

    const final = await db.query<{ final_counts: number[] }>(
      'SELECT final_counts FROM campaign_languages WHERE id = $1',
      [langId],
    );
    expect(final.rows[0]!.final_counts).toEqual([0, 0, 1, 0, 1, 0, 1, 0, 1]);
    expect(mailer.sent).toHaveLength(1);
    const mail = mailer.sent[0]!;
    expect(mail.to).toEqual(['a@x.test', 'b@x.test']);
    expect(mail.subject).toBe(`Campaign report: ${KEY} (SMS)`);
    expect(mail.attachments![0]!.filename).toBe(`${KEY}_Summary.csv`);
    expect(String(mail.attachments![0]!.content).split('\n').slice(1, 3)).toEqual([
      `"${KEY}","SMS","English",5,1,1,0,1,0,1,1,0`,
      `"${KEY}","SMS","ALL",5,1,1,0,1,0,1,1,0`,
    ]);
    const written = await db.query('SELECT report_written_at IS NOT NULL AS w, report_dirty FROM campaigns');
    expect(written.rows[0]).toEqual({ w: true, report_dirty: false });
  });

  it('replaces the file on a rewrite, and emails again only if the totals changed', async () => {
    const { campaignId, c1 } = await seedSms();
    await buildReport(deps(), campaignId);
    expect((await buildReport(deps(), campaignId))?.emailed).toBe(false);

    // Resumed the next morning: the stopped row is sent, so the report is rewritten.
    await db.query('UPDATE chunks SET status = $2 WHERE id = $1', [c1, ChunkStatus.DONE]);
    await db.query(`UPDATE messages SET status = $3, submit_at = now() WHERE chunk_id = $1 AND n = $2`, [
      c1,
      1,
      MessageStatus.SUBMITTED,
    ]);
    expect((await buildReport(deps(), campaignId))?.emailed).toBe(true);
    const text = readFileSync(
      join(root, `sftpprod.campaigns/reports/02-12-2026/acme/${KEY}_Report.csv`),
      'utf8',
    );
    expect(text).not.toContain('"STOP"');
    expect(mailer.sent).toHaveLength(2);
  });

  it('writes WhatsApp rows with the account number, template name, UTC dates and failure text only', async () => {
    const { id, keys } = await keyring.forWrite('org-1', DAY);
    const seeded = await seedCampaign(db, {
      accountId: wa.id,
      channel: 2,
      day: DAY,
      keyId: id,
      keys,
      campaignKey: KEY,
      rows: [
        { msisdn: '919999900011', vars: [] },
        { msisdn: '919999900012', vars: [] },
      ],
      chunkSize: 10,
      template: 't1_promo_offer_r3a',
      varNames: [],
    });
    const catalog = new ErrorCatalog(db);
    const failed = await catalog.id(
      2,
      '131049',
      'This message was not delivered to maintain healthy ecosystem engagement.',
    );
    await db.query(
      `UPDATE messages SET status = 6, submit_id = 'A1', submit_at = '2026-11-29T11:02:00.600Z', done_at = '2026-11-29T11:02:07.400Z', err = $1 WHERE n = 0`,
      [failed],
    );
    await db.query(
      `UPDATE messages SET status = 5, submit_id = 'A2', submit_at = '2026-11-29T11:02:00.700Z', done_at = '2026-11-29T11:02:30.000Z' WHERE n = 1`,
    );
    await buildReport(deps(), seeded.campaignId);
    const lines = readFileSync(
      join(root, `sftpprod.campaigns/reports/02-12-2026/acme/${KEY}_Report.csv`),
      'utf8',
    ).split('\n');
    const [read, fail] = [cells(lines[1]!), cells(lines[2]!)];
    expect([
      read[0],
      read[1],
      read[2],
      read[3],
      read[5],
      read[10],
      read[11],
      read[12],
      read[17],
      read[18],
    ]).toEqual([
      '919999900099',
      'A2',
      't1_promo_offer_r3a',
      'WhatsApp',
      'NA',
      'READ',
      '2026-11-29T11:02:00.000Z',
      '2026-11-29T11:02:30.000Z',
      'NA',
      'NA',
    ]);
    expect([fail[10], fail[17], fail[18]]).toEqual([
      'FAILED',
      '131049',
      'This message was not delivered to maintain healthy ecosystem engagement.',
    ]);
    expect(mailer.sent.map((m) => [m.to, m.subject])).toEqual([
      [['ops@client.test'], `Campaign report: ${KEY} (WhatsApp)`],
    ]);
  });
});

describe('report sweep', () => {
  it('queues due, unwritten or dirty campaigns once, and skips ones without an MMSG', async () => {
    const { campaignId } = await seedSms();
    await db.query(`UPDATE campaigns SET report_due_at = '2026-12-02T18:00:00Z'`); // 23:30 IST
    const placeholder = await db.query<{ id: number }>(
      `INSERT INTO campaigns (account_id, campaign_key, day, channel, status, key_id, report_due_at)
       VALUES ('acct-sms', 'SEG-9', $1, 1, 0, 'k', '2026-12-02T00:00:00Z') RETURNING id`,
      [DAY],
    );
    setNow(`${DAY}T23:29:00+05:30`);
    expect(await sweepReports(deps())).toEqual([]);
    setNow(`${DAY}T23:31:00+05:30`);
    expect(await sweepReports(deps())).toEqual([campaignId]);
    expect(await sweepReports(deps())).toEqual([]); // already queued
    expect(queue.take('report-jobs')).toEqual([{ campaign_id: campaignId }]);
    expect(placeholder.rows).toHaveLength(1);

    await buildReport(deps(), campaignId); // clears the queued flag
    expect(await sweepReports(deps())).toEqual([]);
    await db.query('UPDATE campaigns SET status = 1');
    await db.query('UPDATE chunks SET status = 3');
    expect(await markCampaignsDone(db, campaignId)).toEqual([campaignId]); // finished after the report: dirty
    expect(await sweepReports(deps())).toEqual([campaignId]);
  });

  it('reports how many reports are still unwritten 15 minutes after they were due', async () => {
    await seedSms();
    await db.query(`UPDATE campaigns SET report_due_at = '2026-12-02T18:00:00Z'`); // 23:30 IST
    const lines: string[] = [];
    const metrics = new Metrics('SftpCampaign', { service: 'report-builder' }, (l) => lines.push(l));
    const overdue = async (at: string) => {
      setNow(`${DAY}T${at}+05:30`);
      await sweepReports({ ...deps(), metrics });
      metrics.flush();
      return (JSON.parse(lines.pop()!) as { ReportsOverdue: number[] }).ReportsOverdue[0];
    };
    expect(await overdue('23:44:00')).toBe(0);
    expect(await overdue('23:46:00')).toBe(1);
  });
});
