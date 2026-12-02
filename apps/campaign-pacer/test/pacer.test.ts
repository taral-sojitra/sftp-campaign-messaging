import { PGlite } from '@electric-sql/pglite';
import RedisMock from 'ioredis-mock';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AccountConfig } from '@scm/config';
import { CampaignStatus, ChunkStatus, ForwardBit, MessageStatus, now, setNow } from '@scm/core';
import { Keyring } from '@scm/crypto';
import { fakeKms } from '@scm/crypto/testing';
import { type Database, dataKeyStore, ensurePartitions, migrate } from '@scm/db';
import { pgliteDatabase, seedCampaign } from '@scm/db/testing';
import { createLogger } from '@scm/observability';
import type { Redis } from '@scm/runtime';
import { MemoryQueue, testAccount } from '@scm/runtime/testing';
import { Pacer } from '../src/pacer';

const DAY = '2026-12-02';
let db: Database;
const redis = new RedisMock() as unknown as Redis;
let keyring: Keyring;
let queue: MemoryQueue;

// 100 TPS × 0.3 s per batch × 1.25 ÷ 10 calls → 4, + 1 = 5 chunks in flight
const sms = testAccount('acct-sms', 'sms', { tps: 100 });
const failing = testAccount('acct-fail', 'sms', { window_close_action: 'FAIL' });

function pacer(...accts: AccountConfig[]) {
  const map = new Map([sms, failing, ...accts].map((a) => [a.id, a]));
  return new Pacer({
    db,
    redis,
    sender: queue,
    accounts: { get: async (id) => map.get(id)! },
    log: createLogger('test', 'test', 'silent'),
  });
}

async function seed(accountId: string, rows: number, chunkSize: number, day = DAY) {
  const { id, keys } = await keyring.forWrite('org-1', day);
  return seedCampaign(db, {
    accountId,
    channel: 1,
    day,
    keyId: id,
    keys,
    rows: Array.from({ length: rows }, (_, i) => ({
      msisdn: `9199999${String(i).padStart(5, '0')}`,
      vars: ['x'],
    })),
    chunkSize,
    template: 'Hi #a#',
    varNames: ['a'],
  });
}
const chunks = async (campaignId: number) =>
  (
    await db.query<{ id: number; status: number }>(
      'SELECT id, status FROM chunks WHERE campaign_id = $1 ORDER BY seq',
      [campaignId],
    )
  ).rows.map((c) => c.status);
const status = async (campaignId: number) =>
  (await db.query<{ status: number }>('SELECT status FROM campaigns WHERE id = $1', [campaignId])).rows[0]!
    .status;
const at = (hhmmss: string) => setNow(`${DAY}T${hhmmss}+05:30`);

beforeAll(async () => {
  db = pgliteDatabase(new PGlite());
  await migrate(db);
  await ensurePartitions(db, '2026-12-01', 2);
  keyring = new Keyring(fakeKms, dataKeyStore(db));
});
beforeEach(async () => {
  await db.exec(
    'TRUNCATE campaigns, campaign_languages, chunks, messages, error_catalog, audit_log RESTART IDENTITY CASCADE',
  );
  await (redis as unknown as { flushall(): Promise<void> }).flushall();
  queue = new MemoryQueue();
  at('10:00:00');
});
afterEach(() => setNow(undefined));

describe('dispatch', () => {
  it("queues up to the account's chunk budget, round-robin across its campaigns", async () => {
    const a = await seed('acct-sms', 15, 3);
    const b = await seed('acct-sms', 15, 3);
    expect(await pacer().dispatch()).toBe(5);
    expect(queue.take<{ chunk_id: number }>('send-sms').map((m) => m.chunk_id)).toEqual([
      a.chunkIds[0],
      b.chunkIds[0],
      a.chunkIds[1],
      b.chunkIds[1],
      a.chunkIds[2],
    ]);
    expect(await chunks(a.campaignId)).toEqual([
      ChunkStatus.ENQUEUED,
      ChunkStatus.ENQUEUED,
      ChunkStatus.ENQUEUED,
      ChunkStatus.PENDING,
      ChunkStatus.PENDING,
    ]);
    expect(await pacer().dispatch()).toBe(0); // budget in use

    await db.query('UPDATE chunks SET status = $1 WHERE id = $2', [ChunkStatus.DONE, a.chunkIds[0]]);
    expect(await pacer().dispatch()).toBe(1);
  });

  it('sizes the budget from the latency Senders report', async () => {
    await seed('acct-sms', 30, 3);
    await redis.set('lat:p50:1', '0.5'); // 100 × 0.5 × 1.25 ÷ 10 → 7, + 1 = 8
    expect(await pacer().dispatch()).toBe(8);
  });

  it('skips paused accounts and stopped campaigns', async () => {
    await seed('acct-sms', 3, 3);
    await redis.set('paused:account:acct-sms', 'E110');
    expect(await pacer().dispatch()).toBe(0);
    await redis.del('paused:account:acct-sms');
    await db.query('UPDATE campaigns SET status = $1', [CampaignStatus.STOPPED]);
    expect(await pacer().dispatch()).toBe(0);
  });

  it("sends an earlier day's campaign a client resumed today; closes one nobody resumed", async () => {
    const resumed = await seed('acct-sms', 3, 3, '2026-12-01');
    const left = await seed('acct-sms', 3, 3, '2026-12-01');
    await db.query(
      `INSERT INTO audit_log (campaign_id, user_id, action, at) VALUES ($1, 'acct-sms', 2, $2)`,
      [
        resumed.campaignId,
        new Date('2026-12-02T04:00:00Z'), // 9:30 AM IST
      ],
    );
    at('09:31:00');
    await pacer().tick();
    expect(await status(left.campaignId)).toBe(CampaignStatus.STOPPED);
    expect(await status(resumed.campaignId)).toBe(CampaignStatus.RUNNING);
    expect(queue.take<{ chunk_id: number }>('send-sms').map((m) => m.chunk_id)).toEqual(resumed.chunkIds);
  });

  it('does nothing before 9 AM', async () => {
    await seed('acct-sms', 3, 3);
    at('08:59:59');
    await pacer().tick();
    expect(queue.sent).toEqual([]);
  });
});

describe('sweep', () => {
  it('returns expired chunks, following their campaign, and marks finished campaigns DONE', async () => {
    const a = await seed('acct-sms', 6, 3);
    const b = await seed('acct-sms', 3, 3);
    const c = await seed('acct-sms', 3, 3);
    const past = new Date(now().getTime() - 1000);
    await db.query('UPDATE chunks SET status = $1, lease_until = $2 WHERE campaign_id = $3', [
      ChunkStatus.SENDING,
      past,
      a.campaignId,
    ]);
    await db.query('UPDATE chunks SET status = $1, lease_until = $2 WHERE campaign_id = $3', [
      ChunkStatus.ENQUEUED,
      past,
      b.campaignId,
    ]);
    await db.query('UPDATE campaigns SET status = $1 WHERE id = $2', [CampaignStatus.STOPPED, b.campaignId]);
    await db.query('UPDATE chunks SET status = $1 WHERE campaign_id = $2', [ChunkStatus.DONE, c.campaignId]);

    const result = await pacer().sweep();
    expect(result).toEqual({ returned: 3, done: [c.campaignId] });
    expect(await chunks(a.campaignId)).toEqual([ChunkStatus.PENDING, ChunkStatus.PENDING]);
    expect(await chunks(b.campaignId)).toEqual([ChunkStatus.STOPPED]);
    expect(await status(c.campaignId)).toBe(CampaignStatus.DONE);
  });

  it('mirrors campaign states to Redis', async () => {
    const a = await seed('acct-sms', 3, 3);
    await pacer().syncStates();
    expect(await redis.get(`state:campaign:${a.campaignId}`)).toBe('RUNNING');
  });
});

describe('closing the window at 8:59:30 PM', () => {
  it('STOP: stops the campaign and its waiting chunks; a sending chunk stops itself', async () => {
    const a = await seed('acct-sms', 9, 3);
    await db.query('UPDATE chunks SET status = $1 WHERE id = $2', [ChunkStatus.SENDING, a.chunkIds[0]]);
    await db.query('UPDATE chunks SET status = $1 WHERE id = $2', [ChunkStatus.ENQUEUED, a.chunkIds[1]]);
    at('20:59:00');
    expect(await pacer().closeWindow()).toBe(0);
    at('20:59:31');
    expect(await pacer().closeWindow()).toBe(1);
    expect(await status(a.campaignId)).toBe(CampaignStatus.STOPPED);
    expect(await chunks(a.campaignId)).toEqual([
      ChunkStatus.SENDING,
      ChunkStatus.STOPPED,
      ChunkStatus.STOPPED,
    ]);
    expect(await redis.get(`state:campaign:${a.campaignId}`)).toBe('STOPPED');
  });

  it('FAIL: unsent rows fail with a callback each; rows up to the cursor become unknown', async () => {
    const a = await seed('acct-fail', 4, 4);
    await db.query('UPDATE chunks SET cursor = 1 WHERE id = $1', [a.chunkIds[0]]);
    await db.query('UPDATE messages SET status = $1 WHERE n = 0', [MessageStatus.SUBMITTED]);
    at('21:00:00');
    await pacer().closeWindow();

    const rows = (
      await db.query<{ status: number; flags: number; err: number | null }>(
        'SELECT status, flags, err FROM messages ORDER BY n',
      )
    ).rows;
    expect(rows.map((r) => r.status)).toEqual([
      MessageStatus.SUBMITTED,
      MessageStatus.SUBMIT_UNKNOWN,
      MessageStatus.FAILED,
      MessageStatus.FAILED,
    ]);
    expect(rows[2]!.flags & ForwardBit.FAILED).toBe(ForwardBit.FAILED);
    const err = await db.query('SELECT code, description FROM error_catalog WHERE id = $1', [rows[2]!.err]);
    expect(err.rows[0]).toEqual({ code: 'K-WINDOW', description: 'Send window closed at 9 PM' });
    expect(
      queue.take<{ key: string; status: string }>('client-callback-acct-fail').map((e) => [e.key, e.status]),
    ).toEqual([
      [`20261202-${a.chunkIds[0]}-2`, 'FAILED'],
      [`20261202-${a.chunkIds[0]}-3`, 'FAILED'],
    ]);
    expect(await status(a.campaignId)).toBe(CampaignStatus.DONE);
    expect(await chunks(a.campaignId)).toEqual([ChunkStatus.DONE]);
  });

  it("closes an earlier day's campaign the next morning", async () => {
    const a = await seed('acct-sms', 3, 3, '2026-12-01');
    at('07:00:00');
    expect(await pacer().closeWindow()).toBe(1);
    expect(await status(a.campaignId)).toBe(CampaignStatus.STOPPED);
  });
});
