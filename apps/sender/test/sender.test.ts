import { PGlite } from '@electric-sql/pglite';
import RedisMock from 'ioredis-mock';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AccountConfig, DEFAULT_SETTINGS, type Settings } from '@scm/config';
import { CampaignStatus, ChunkStatus, ForwardBit, MessageStatus, now, setNow } from '@scm/core';
import { Keyring } from '@scm/crypto';
import { fakeKms } from '@scm/crypto/testing';
import { type Database, dataKeyStore, ensurePartitions, migrate } from '@scm/db';
import { pgliteDatabase, seedCampaign } from '@scm/db/testing';
import type { SendOutcome, SmsMessage, WhatsAppMessage } from '@scm/kaleyra';
import { createLogger } from '@scm/observability';
import type { Redis } from '@scm/runtime';
import { MemoryAlerter, MemoryQueue, testAccount } from '@scm/runtime/testing';
import { type KaleyraApi, type SenderDeps, sendChunk } from '../src/sender';

const DAY = '2026-12-02';
let db: Database;
const redis = new RedisMock() as unknown as Redis;
let keyring: Keyring;
let queue: MemoryQueue;
let alerter: MemoryAlerter;

const sms = testAccount('acct-sms', 'sms', {
  tps: 1000,
  kaleyra: { sid: 'SID1', api_key_secret_arn: 'k', callback_profile_id: 'IN_p' },
});
const wa = testAccount('acct-wa', 'whatsapp', {
  tps: 1000,
  kaleyra: { sid: 'SID2', api_key_secret_arn: 'k', whatsapp_number: '919999900099' },
});

/** An outcome without its latency, per union member. */
type Scripted = SendOutcome extends infer T ? (T extends unknown ? Omit<T, 'latencyMs'> : never) : never;

/** A scripted Kaleyra: outcomes by phone number, ACCEPTED by default. */
class FakeKaleyra implements KaleyraApi {
  calls: { kind: 'sms' | 'wa'; m: SmsMessage | WhatsAppMessage }[] = [];
  /** Runs during the call, e.g. to land a DLR before the Sender saves the result. */
  onSend?: (m: SmsMessage | WhatsAppMessage) => Promise<void>;
  script = new Map<string, Scripted[]>();
  private next(to: string): SendOutcome {
    const queue = this.script.get(to);
    const o = queue?.length ? (queue.length > 1 ? queue.shift()! : queue[0]!) : null;
    return { ...(o ?? { class: 'ACCEPTED', submitId: `sid-${to}` }), latencyMs: 5 } as SendOutcome;
  }
  async sendSms(_a: unknown, m: SmsMessage) {
    this.calls.push({ kind: 'sms', m });
    await this.onSend?.(m);
    return this.next(m.to);
  }
  async sendWhatsApp(_a: unknown, m: WhatsAppMessage) {
    this.calls.push({ kind: 'wa', m });
    return this.next(m.to);
  }
}
let kaleyra: FakeKaleyra;
let settings: Settings;

function deps(...accts: AccountConfig[]): SenderDeps {
  const map = new Map([sms, wa, ...accts].map((a) => [a.id, a]));
  return {
    db,
    redis,
    sender: queue,
    alerter,
    accounts: { get: async (id) => map.get(id)! },
    keyring,
    secrets: { get: async () => 'api-key' },
    kaleyra,
    settings: () => settings,
    log: createLogger('test', 'test', 'silent'),
  };
}

const phone = (i: number) => `9199999${String(i).padStart(5, '0')}`;
async function seed(
  acct: AccountConfig,
  count: number,
  extra: Partial<Parameters<typeof seedCampaign>[1]> = {},
) {
  const { id, keys } = await keyring.forWrite('org-1', DAY);
  const rows = Array.from({ length: count }, (_, i) => ({
    msisdn: phone(i),
    vars: [`Name ${i}`, `https://x/${i}`],
  }));
  return seedCampaign(db, {
    accountId: acct.id,
    channel: acct.channel === 'SMS' ? 1 : 2,
    day: DAY,
    keyId: id,
    keys,
    rows,
    chunkSize: 500,
    template: 'Dear #name#, see #url#',
    varNames: ['name', 'url'],
    templateId: '1007000000000000001',
    header: 'ACMEIN',
    ...extra,
  });
}
const enqueue = (chunkId: number) =>
  db.query('UPDATE chunks SET status = $2, lease_until = $3 WHERE id = $1', [
    chunkId,
    ChunkStatus.ENQUEUED,
    new Date(now().getTime() + 60_000),
  ]);
const messages = async (chunkId: number) =>
  (
    await db.query<{
      n: number;
      status: number;
      submit_id: string | null;
      flags: number;
      err: number | null;
    }>('SELECT n, status, submit_id, flags, err FROM messages WHERE chunk_id = $1 ORDER BY n', [chunkId])
  ).rows;
const chunkRow = async (id: number) =>
  (
    await db.query<{ status: number; cursor: number }>('SELECT status, cursor FROM chunks WHERE id = $1', [
      id,
    ])
  ).rows[0]!;
const campaignStatus = async (id: number) =>
  (await db.query<{ status: number }>('SELECT status FROM campaigns WHERE id = $1', [id])).rows[0]!.status;

beforeAll(async () => {
  db = pgliteDatabase(new PGlite());
  await migrate(db);
  await ensurePartitions(db, DAY, 1);
  keyring = new Keyring(fakeKms, dataKeyStore(db));
});
beforeEach(async () => {
  await db.exec(
    'TRUNCATE campaigns, campaign_languages, chunks, messages, error_catalog RESTART IDENTITY CASCADE',
  );
  await (redis as unknown as { flushall(): Promise<void> }).flushall();
  queue = new MemoryQueue();
  alerter = new MemoryAlerter();
  kaleyra = new FakeKaleyra();
  settings = { ...DEFAULT_SETTINGS, sendRetries: { backoffMs: [5, 5, 5] } };
  setNow(`${DAY}T10:00:00+05:30`);
});
afterEach(() => setNow(undefined));

describe('Sender', () => {
  it('sends every row, saves submit IDs, and finishes the chunk and campaign', async () => {
    const { campaignId, chunkIds } = await seed(sms, 25);
    await enqueue(chunkIds[0]!);
    expect(await sendChunk(deps(), chunkIds[0]!)).toEqual({ sent: 25, outcome: 'DONE' });

    const rows = await messages(chunkIds[0]!);
    expect(rows.every((r) => r.status === MessageStatus.SUBMITTED)).toBe(true);
    expect(rows[3]!.submit_id).toBe(`sid-${phone(3)}`);
    expect(await chunkRow(chunkIds[0]!)).toEqual({ status: ChunkStatus.DONE, cursor: 24 });
    expect(await campaignStatus(campaignId)).toBe(CampaignStatus.DONE);

    const first = kaleyra.calls[0]!.m as SmsMessage;
    expect(first).toEqual({
      to: phone(0),
      sender: 'ACMEIN',
      templateId: '1007000000000000001',
      body: 'Dear Name 0, see https://x/0',
      ref: `20261202-${chunkIds[0]}-0`,
      type: 'MKT',
      callbackProfileId: 'IN_p',
    });
    expect(await redis.hgetall(`ctr:${campaignId}:1`)).toMatchObject({ queued: '-25', submitted: '25' });
  });

  it('ignores a duplicate job for a chunk another Sender holds', async () => {
    const { chunkIds } = await seed(sms, 3);
    await db.query('UPDATE chunks SET status = $2, lease_until = $3 WHERE id = $1', [
      chunkIds[0],
      ChunkStatus.SENDING,
      new Date(now().getTime() + 60_000),
    ]);
    expect(await sendChunk(deps(), chunkIds[0]!)).toBeNull();
    expect(kaleyra.calls).toHaveLength(0);
  });

  it('takes over a chunk whose Sender died: rows up to the cursor become SUBMIT_UNKNOWN, never resent', async () => {
    const { chunkIds } = await seed(sms, 8);
    await db.query('UPDATE chunks SET status = $2, lease_until = $3, cursor = 3 WHERE id = $1', [
      chunkIds[0],
      ChunkStatus.SENDING,
      new Date(now().getTime() - 1000),
    ]);
    await db.query('UPDATE messages SET status = $1 WHERE n IN (0, 1)', [MessageStatus.SUBMITTED]); // saved before the crash
    await sendChunk(deps(), chunkIds[0]!);
    expect((await messages(chunkIds[0]!)).map((r) => r.status)).toEqual([1, 1, 2, 2, 1, 1, 1, 1]);
    expect(kaleyra.calls.map((c) => c.m.to)).toEqual([phone(4), phone(5), phone(6), phone(7)]);
  });

  it('fails a message Kaleyra refuses, with its code, the FAILED bit and a client callback', async () => {
    const { chunkIds } = await seed(sms, 3);
    kaleyra.script.set(phone(1), [{ class: 'MESSAGE', code: 'E413', description: 'Invalid number' }]);
    await enqueue(chunkIds[0]!);
    await sendChunk(deps(), chunkIds[0]!);
    const row = (await messages(chunkIds[0]!))[1]!;
    expect(row.status).toBe(MessageStatus.FAILED);
    expect(row.flags & ForwardBit.FAILED).toBe(ForwardBit.FAILED);
    const err = await db.query('SELECT channel, code, description FROM error_catalog WHERE id = $1', [
      row.err,
    ]);
    expect(err.rows[0]).toEqual({ channel: 1, code: 'E413', description: 'Invalid number' });
    expect(queue.take('client-callback-acct-sms')).toEqual([
      {
        key: `20261202-${chunkIds[0]}-1`,
        account_id: 'acct-sms',
        status: 'FAILED',
        status_at: expect.any(String),
        attempt: 0,
      },
    ]);
  });

  it('never retries an UNKNOWN outcome, and retries RETRYABLE ones before failing', async () => {
    const { chunkIds } = await seed(sms, 3);
    kaleyra.script.set(phone(0), [{ class: 'UNKNOWN', code: 'HTTP-502', description: '' }]);
    kaleyra.script.set(phone(1), [
      { class: 'RETRYABLE', code: 'HTTP-503', description: '', slowDown: false },
      { class: 'ACCEPTED', submitId: 'late-ok' },
    ]);
    kaleyra.script.set(phone(2), [
      { class: 'RETRYABLE', code: 'K-NETWORK', description: 'refused', slowDown: false },
    ]);
    await enqueue(chunkIds[0]!);
    await sendChunk(deps(), chunkIds[0]!);
    expect((await messages(chunkIds[0]!)).map((r) => [r.status, r.submit_id])).toEqual([
      [MessageStatus.SUBMIT_UNKNOWN, null],
      [MessageStatus.SUBMITTED, 'late-ok'],
      [MessageStatus.FAILED, null],
    ]);
    const tries = (to: string) => kaleyra.calls.filter((c) => c.m.to === to).length;
    expect([tries(phone(0)), tries(phone(1)), tries(phone(2))]).toEqual([1, 2, 4]);
  });

  it('pauses the account on an account error and keeps the unsent rows queued', async () => {
    const { campaignId, chunkIds } = await seed(sms, 25);
    kaleyra.script.set(phone(12), [{ class: 'ACCOUNT', code: 'E110', description: 'Insufficient balance' }]);
    kaleyra.script.set(phone(15), [{ class: 'ACCOUNT', code: 'E110', description: 'Insufficient balance' }]);
    await enqueue(chunkIds[0]!);
    expect((await sendChunk(deps(), chunkIds[0]!))?.outcome).toBe('PAUSED');

    const statuses = (await messages(chunkIds[0]!)).map((r) => r.status);
    expect(statuses.slice(0, 12).every((s) => s === MessageStatus.SUBMITTED)).toBe(true);
    expect([statuses[12], statuses[15], statuses[20]]).toEqual([0, 0, 0]);
    expect(await chunkRow(chunkIds[0]!)).toEqual({ status: ChunkStatus.PENDING, cursor: 11 });
    expect(await campaignStatus(campaignId)).toBe(CampaignStatus.PAUSED);
    expect(await redis.get('paused:account:acct-sms')).toBe('E110 Insufficient balance');
    expect(await redis.get(`state:campaign:${campaignId}`)).toBe('PAUSED');
    expect(alerter.sent).toHaveLength(1);

    // Fixed and resumed: only the rows still queued go out.
    await redis.del('paused:account:acct-sms');
    await db.query('UPDATE campaigns SET status = $1', [CampaignStatus.RUNNING]);
    await redis.del(`state:campaign:${campaignId}`);
    kaleyra.script.clear();
    kaleyra.calls = [];
    await enqueue(chunkIds[0]!);
    await sendChunk(deps(), chunkIds[0]!);
    expect(kaleyra.calls.map((c) => c.m.to)).toEqual([12, 15, 20, 21, 22, 23, 24].map(phone));
    expect((await messages(chunkIds[0]!)).every((r) => r.status === MessageStatus.SUBMITTED)).toBe(true);
  });

  it('stops before the next batch when the campaign is stopped or the window closes', async () => {
    const { campaignId, chunkIds } = await seed(sms, 5);
    await redis.set(`state:campaign:${campaignId}`, 'STOPPED');
    await enqueue(chunkIds[0]!);
    expect((await sendChunk(deps(), chunkIds[0]!))?.outcome).toBe('STOPPED');
    expect((await chunkRow(chunkIds[0]!)).status).toBe(ChunkStatus.STOPPED);

    await redis.del(`state:campaign:${campaignId}`);
    setNow(`${DAY}T20:59:45+05:30`);
    await enqueue(chunkIds[0]!);
    expect((await sendChunk(deps(), chunkIds[0]!))?.outcome).toBe('WINDOW');
    expect(kaleyra.calls).toHaveLength(0);
  });

  it('keeps a status a fast DLR already set, but still saves the submit ID', async () => {
    const { chunkIds } = await seed(sms, 2);
    kaleyra.onSend = async (m) => {
      if (m.to === phone(0))
        await db.query('UPDATE messages SET status = $1 WHERE n = 0', [MessageStatus.DELIVERED]);
    };
    await enqueue(chunkIds[0]!);
    await sendChunk(deps(), chunkIds[0]!);
    expect((await messages(chunkIds[0]!))[0]).toMatchObject({
      status: MessageStatus.DELIVERED,
      submit_id: `sid-${phone(0)}`,
    });
  });

  it('sends WhatsApp templates with body variables, the row Cta and the MMSG image', async () => {
    const { id, keys } = await keyring.forWrite('org-1', DAY);
    const { chunkIds } = await seedCampaign(db, {
      accountId: 'acct-wa',
      channel: 2,
      day: DAY,
      keyId: id,
      keys,
      rows: [{ msisdn: phone(1), vars: ['Asha', '50%'], cta: 'ROWCTA' }],
      chunkSize: 500,
      template: 't1_promo',
      varNames: ['var1', 'var2'],
      langCode: 'hi',
      cta: 'MMSGCTA',
      image: 'https://cdn.example.com/p.png',
    });
    await enqueue(chunkIds[0]!);
    await sendChunk(deps(), chunkIds[0]!);
    expect(kaleyra.calls[0]).toEqual({
      kind: 'wa',
      m: {
        to: phone(1),
        template: 't1_promo',
        langCode: 'hi',
        bodyParams: ['Asha', '50%'],
        image: 'https://cdn.example.com/p.png',
        cta: 'ROWCTA',
        ref: `20261202-${chunkIds[0]}-0`,
      },
    });
  });
});
