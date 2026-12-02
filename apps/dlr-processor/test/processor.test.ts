import { PGlite } from '@electric-sql/pglite';
import RedisMock from 'ioredis-mock';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ForwardBit, MessageStatus } from '@scm/core';
import { Keyring } from '@scm/crypto';
import { fakeKms } from '@scm/crypto/testing';
import { type Database, dataKeyStore, ensurePartitions, migrate } from '@scm/db';
import { pgliteDatabase, seedCampaign } from '@scm/db/testing';
import { createLogger } from '@scm/observability';
import type { CallbackEvent, Redis } from '@scm/runtime';
import { MemoryQueue } from '@scm/runtime/testing';
import { DlrProcessor, type RawDlr } from '../src/processor';

const DAY = '2026-12-02';
let db: Database;
const redis = new RedisMock() as unknown as Redis;
let keyring: Keyring;
let queue: MemoryQueue;
let chunkId: number;
let campaignId: number;

const sms = (ref: string, payload: Record<string, unknown>): RawDlr => ({
  channel: 'sms',
  received_at: '2026-12-02T06:00:00.000Z',
  payload: { ref, ...payload },
});
const wa = (ref: string, statuses: Record<string, unknown>[]): RawDlr => ({
  channel: 'whatsapp',
  received_at: '2026-12-02T06:00:00.000Z',
  payload: { meta_object: { value: { statuses } }, extra_info: { ref } },
});
const ref = (n: number) => `20261202-${chunkId}-${n}`;
const message = async (n: number) =>
  (
    await db.query<{
      status: number;
      flags: number;
      done_at: Date | null;
      code: string | null;
      description: string | null;
    }>(
      `SELECT m.status, m.flags, m.done_at, e.code, e.description
       FROM messages m LEFT JOIN error_catalog e ON e.id = m.err WHERE m.chunk_id = $1 AND m.n = $2`,
      [chunkId, n],
    )
  ).rows[0]!;
const processor = () =>
  new DlrProcessor({ db, redis, sender: queue, log: createLogger('test', 'test', 'silent') });
const callbacks = () => queue.take<CallbackEvent>('client-callback-acct-sms').map((e) => [e.key, e.status]);

beforeAll(async () => {
  db = pgliteDatabase(new PGlite());
  await migrate(db);
  await ensurePartitions(db, DAY, 1);
  keyring = new Keyring(fakeKms, dataKeyStore(db));
});
beforeEach(async () => {
  await db.exec(
    'TRUNCATE campaigns, campaign_languages, chunks, messages, error_catalog, orphan_dlr RESTART IDENTITY CASCADE',
  );
  await (redis as unknown as { flushall(): Promise<void> }).flushall();
  queue = new MemoryQueue();
  const { id, keys } = await keyring.forWrite('org-1', DAY);
  const seeded = await seedCampaign(db, {
    accountId: 'acct-sms',
    channel: 1,
    day: DAY,
    keyId: id,
    keys,
    rows: Array.from({ length: 5 }, (_, i) => ({ msisdn: `9199999000${i}0`, vars: ['x'] })),
    chunkSize: 10,
    template: 'Hi #a#',
    varNames: ['a'],
  });
  chunkId = seeded.chunkIds[0]!;
  campaignId = seeded.campaignId;
  await db.query('UPDATE messages SET status = $1 WHERE n > 0', [MessageStatus.SUBMITTED]); // n = 0 still QUEUED
});

describe('DLR Processor', () => {
  it('applies a delivered SMS DLR, keeps its description, and queues one callback', async () => {
    const r = await processor().process([
      sms(ref(1), {
        status: 'Delivered',
        status_trace: 'DELIVRD',
        description: 'Message successfully delivered to the user.',
        delivered: '2026-12-02 11:30:05',
      }),
    ]);
    expect(r).toMatchObject({ applied: 1, callbacks: 1, orphans: 0 });
    expect(await message(1)).toEqual({
      status: MessageStatus.DELIVERED,
      flags: ForwardBit.DELIVERED,
      done_at: new Date('2026-12-02T06:00:05.000Z'),
      code: null,
      description: 'Message successfully delivered to the user.',
    });
    expect(callbacks()).toEqual([[ref(1), 'DELIVERED']]);
    expect(await redis.hgetall(`ctr:${campaignId}:1`)).toMatchObject({ submitted: '-1', delivered: '1' });

    // The same DLR again: already forwarded, so dropped.
    const again = await processor().process([sms(ref(1), { status: 'Delivered' })]);
    expect(again).toMatchObject({ applied: 0, repeats: 1, callbacks: 0 });
    expect(callbacks()).toEqual([]);
  });

  it('stores a failure with its code and text', async () => {
    await processor().process([
      sms(ref(2), { status: 'UNDELIVERED', status_trace: 'DND-NUM', description: 'DND number' }),
    ]);
    expect(await message(2)).toMatchObject({
      status: MessageStatus.FAILED,
      code: 'DND-NUM',
      description: 'DND number',
    });
    expect(callbacks()).toEqual([[ref(2), 'FAILED']]);
  });

  it('applies sent and delivered for one message in one batch, in order', async () => {
    await processor().process([
      wa(ref(3), [{ status: 'delivered', timestamp: '1764655205' }]),
      wa(ref(3), [{ status: 'sent', timestamp: '1764655200' }]),
    ]);
    expect(await message(3)).toMatchObject({
      status: MessageStatus.DELIVERED,
      flags: ForwardBit.SENT | ForwardBit.DELIVERED,
    });
    expect(callbacks().sort()).toEqual([
      [ref(3), 'DELIVERED'],
      [ref(3), 'SENT'],
    ]);
  });

  it('forwards a late SENT after DELIVERED without moving the status back', async () => {
    await processor().process([sms(ref(4), { status: 'DELIVERED' })]);
    await processor().process([sms(ref(4), { status: 'SENT' })]);
    expect((await message(4)).status).toBe(MessageStatus.DELIVERED);
    expect(callbacks()).toEqual([
      [ref(4), 'DELIVERED'],
      [ref(4), 'SENT'],
    ]);
  });

  it("applies a DLR that beats the Sender's own save", async () => {
    await processor().process([sms(ref(0), { status: 'DELIVERED' })]);
    expect((await message(0)).status).toBe(MessageStatus.DELIVERED);
  });

  it('keeps unknown refs and unknown status words as orphans, and ignores ENROUTE', async () => {
    const r = await processor().process([
      sms('20261202-999999-1', { status: 'DELIVERED' }),
      sms('not-a-ref', { status: 'DELIVERED' }),
      sms(ref(1), { status: 'WEIRD' }),
      sms(ref(1), { status: 'ENROUTE' }),
    ]);
    expect(r).toMatchObject({ applied: 0, orphans: 3, ignored: 1 });
    expect((await db.query('SELECT count(*)::int AS n FROM orphan_dlr')).rows[0]).toEqual({ n: 3 });
  });
});
