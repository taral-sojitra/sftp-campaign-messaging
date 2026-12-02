import { PGlite } from '@electric-sql/pglite';
import RedisMock from 'ioredis-mock';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CALLBACK_FAILED_BIT, MessageStatus } from '@scm/core';
import { Keyring } from '@scm/crypto';
import { fakeKms } from '@scm/crypto/testing';
import { type Database, ErrorCatalog, dataKeyStore, ensurePartitions, migrate } from '@scm/db';
import { pgliteDatabase, seedCampaign } from '@scm/db/testing';
import { createLogger } from '@scm/observability';
import { type CallbackEvent, CircuitBreaker, type Redis } from '@scm/runtime';
import { MemoryQueue, testAccount } from '@scm/runtime/testing';
import { CallbackSender, type Post } from '../src/callbacks';

const DAY = '2026-12-02';
const PREFIX = '72b2376e-6be6-42ea-aeba-a141fa0e6966';
let db: Database;
const redis = new RedisMock() as unknown as Redis;
let queue: MemoryQueue;
let chunkId: number;
let calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[];
let answer: Awaited<ReturnType<Post>>;

const wa = testAccount(
  'acct-wa',
  'whatsapp',
  { callback_token_secret_arn: 'cb-token' },
  {
    add_sftp_msg_id: true,
    add_error_code_in_dlr: true,
    add_error_description_in_dlr: true,
    is_delivery_status_lower: true,
    type_x_api_key: 'X-API-KEY',
  },
);
const plain = testAccount('acct-wa', 'whatsapp');

function sender() {
  return new CallbackSender({
    db,
    redis,
    sender: queue,
    secrets: { get: async () => 'token-123' },
    log: createLogger('test', 'test', 'silent'),
    post: async (url, body, headers) => {
      calls.push({ url, body: body as Record<string, unknown>, headers });
      return answer;
    },
  });
}
const event = (status: CallbackEvent['status'], attempt = 0): CallbackEvent => ({
  key: `20261202-${chunkId}-0`,
  account_id: 'acct-wa',
  status,
  status_at: '2026-11-29T11:02:07.400Z',
  attempt,
});
const flags = async () =>
  (await db.query<{ flags: number }>('SELECT flags FROM messages WHERE chunk_id = $1 AND n = 0', [chunkId]))
    .rows[0]!.flags;

beforeAll(async () => {
  db = pgliteDatabase(new PGlite());
  await migrate(db);
  await ensurePartitions(db, DAY, 1);
});
beforeEach(async () => {
  await db.exec(
    'TRUNCATE campaigns, campaign_languages, chunks, messages, error_catalog RESTART IDENTITY CASCADE',
  );
  await (redis as unknown as { flushall(): Promise<void> }).flushall();
  queue = new MemoryQueue();
  calls = [];
  answer = { status: 200 };
  const keyring = new Keyring(fakeKms, dataKeyStore(db));
  const { id, keys } = await keyring.forWrite('org-1', DAY);
  const seeded = await seedCampaign(db, {
    accountId: 'acct-wa',
    channel: 2,
    day: DAY,
    keyId: id,
    keys,
    rows: [{ msisdn: '919999900011', vars: [] }],
    chunkSize: 10,
    template: 't1',
    varNames: [],
  });
  chunkId = seeded.chunkIds[0]!;
  const err = await new ErrorCatalog(db).id(
    2,
    '131049',
    'This message was not delivered to maintain healthy ecosystem engagement.',
  );
  await db.query(
    `UPDATE messages SET status = $1, err = $2, submit_at = '2026-11-29T11:02:00.600Z',
       sftp_key = '70ef1045-ad22-41e9-9764-0c5f9d25c075'`,
    [MessageStatus.FAILED, err],
  );
  await db.query('UPDATE campaigns SET msg_id_prefix = $1', [PREFIX]);
});

describe('Callback sender', () => {
  it("builds today's payload, with the account's optional fields and auth header", async () => {
    expect(await sender().handle(wa, event('FAILED'))).toBe('sent');
    expect(calls[0]!.url).toBe('http://dlr');
    expect(calls[0]!.headers).toEqual({ 'X-API-KEY': 'token-123' });
    expect(calls[0]!.body).toEqual({
      sftp_msg_id: `${PREFIX}-70ef1045ad2241e997640c5f9d25c075`,
      mobile: '919999900011',
      channel: 'WhatsApp',
      status: 'failed',
      error_code: '131049',
      error_description: 'This message was not delivered to maintain healthy ecosystem engagement.',
      submit_date: '2026-11-29T11:02:00.000Z',
      done_date: '2026-11-29T11:02:07.000Z',
    });
  });

  it('leaves out the optional fields an account turned off', async () => {
    await sender().handle(plain, event('SENT'));
    expect(Object.keys(calls[0]!.body)).toEqual(['mobile', 'channel', 'status', 'submit_date', 'done_date']);
    expect(calls[0]!.body.status).toBe('SENT');
    expect(calls[0]!.headers).toEqual({});
  });

  it('retries 5xx, 408, 429 and timeouts 3 times, then sets flag 16', async () => {
    answer = { status: 503 };
    expect(await sender().handle(wa, event('FAILED', 0))).toBe('retry');
    expect(queue.take<CallbackEvent>('client-callback-acct-wa')).toEqual([
      { ...event('FAILED'), attempt: 1 },
    ]);
    answer = { error: 'TimeoutError' };
    expect(await sender().handle(wa, event('FAILED', 2))).toBe('retry');
    expect(await sender().handle(wa, event('FAILED', 3))).toBe('failed');
    expect((await flags()) & CALLBACK_FAILED_BIT).toBe(CALLBACK_FAILED_BIT);
  });

  it('does not retry a callback the client refused (4xx)', async () => {
    answer = { status: 400 };
    expect(await sender().handle(wa, event('FAILED'))).toBe('refused');
    expect(queue.sent).toEqual([]);
    expect((await flags()) & CALLBACK_FAILED_BIT).toBe(CALLBACK_FAILED_BIT);
  });
});

describe('circuit breaker', () => {
  it('opens after 20 failures in a row, probes after 60 s, closes after 5 successes', async () => {
    let t = 1_000_000;
    const b = new CircuitBreaker(redis, () => t);
    expect(await b.allowance('a')).toBe(10);
    for (let i = 0; i < 20; i++) await b.record('a', false);
    expect(await b.allowance('a')).toBe(0);
    t += 60_000;
    expect(await b.allowance('a')).toBe(1);
    await b.record('a', false); // a failed probe opens it again
    expect(await b.allowance('a')).toBe(0);
    t += 60_000;
    expect(await b.allowance('a')).toBe(1);
    for (let i = 0; i < 5; i++) await b.record('a', true);
    expect(await b.allowance('a')).toBe(10);
  });

  it('opens when over half of the last 200 calls failed (at least 50)', async () => {
    const b = new CircuitBreaker(redis);
    for (let i = 0; i < 60; i++) await b.record('b', i % 3 === 0); // two in three fail, never 20 in a row
    expect(await b.state('b')).toBe('open');
  });
});
