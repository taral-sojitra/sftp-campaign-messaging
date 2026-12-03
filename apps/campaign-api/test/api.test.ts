import { PGlite } from '@electric-sql/pglite';
import bcrypt from 'bcryptjs';
import type { FastifyInstance } from 'fastify';
import RedisMock from 'ioredis-mock';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AccountConfig, LoginRecord } from '@scm/config';
import { CampaignStatus, ChunkStatus, setNow } from '@scm/core';
import { Keyring } from '@scm/crypto';
import { fakeKms } from '@scm/crypto/testing';
import { type Database, dataKeyStore, ensurePartitions, migrate } from '@scm/db';
import { pgliteDatabase, seedCampaign } from '@scm/db/testing';
import { createLogger } from '@scm/observability';
import type { Redis } from '@scm/runtime';
import { MemoryObjectStore, testAccount } from '@scm/runtime/testing';
import { buildApi } from '../src/server';

const DAY = '2026-12-02';
const PASSWORD = 'correct horse';
let db: Database;
let keyring: Keyring;
const redis = new RedisMock() as unknown as Redis;
let app: FastifyInstance;
let hash: string;
let objects: MemoryObjectStore;

const mine = testAccount('acct-1', 'sms');
const other = testAccount('acct-2', 'sms');
let users: Record<string, Partial<LoginRecord>>;

beforeAll(async () => {
  db = pgliteDatabase(new PGlite());
  await migrate(db);
  await ensurePartitions(db, '2026-12-01', 2);
  keyring = new Keyring(fakeKms, dataKeyStore(db));
  hash = await bcrypt.hash(PASSWORD, 4);
});

beforeEach(async () => {
  await db.exec(
    'TRUNCATE campaigns, campaign_languages, chunks, messages, files, rejected_rows, audit_log RESTART IDENTITY CASCADE',
  );
  await (redis as unknown as { flushall(): Promise<void> }).flushall();
  users = {
    'user@client.test': { id: 'acct-1', active: true, badLogins: 0 },
    'other@client.test': { id: 'acct-2', active: true, badLogins: 0 },
  };
  objects = new MemoryObjectStore();
  const accounts = new Map<string, AccountConfig>([
    [mine.id, mine],
    [other.id, other],
  ]);
  app = buildApi({
    db,
    redis,
    accounts: {
      get: async (id) => {
        const a = accounts.get(id);
        if (!a) throw new Error('not found');
        return a;
      },
      findLogin: async (email) => {
        const u = users[email.toLowerCase()];
        return u ? ({ email: email.toLowerCase(), passwordHash: hash, ...u } as LoginRecord) : null;
      },
    },
    objects,
    sessionKey: async () => 'test-session-key',
    maxBadLogins: 5,
    log: createLogger('test', 'test', 'silent'),
  });
  setNow(`${DAY}T10:00:00+05:30`);
});
afterEach(async () => {
  setNow(undefined);
  await app.close();
});

async function seed(accountId = 'acct-1', rows = 4, chunkSize = 2, day = DAY) {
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
    campaignKey: `promo-${Math.random().toString(36).slice(2, 7)}`,
  });
}

async function login(email = 'user@client.test', password = PASSWORD) {
  return app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });
}
async function cookie(email?: string) {
  const res = await login(email);
  expect(res.statusCode).toBe(200);
  return String(res.headers['set-cookie']).split(';')[0]!;
}
const get = async (url: string, c: string) => app.inject({ method: 'GET', url, headers: { cookie: c } });
const post = async (url: string, c: string, payload?: unknown) =>
  app.inject({ method: 'POST', url, headers: { cookie: c }, ...(payload ? { payload } : {}) });
const campaignStatus = async (id: number) =>
  (await db.query<{ status: number }>('SELECT status FROM campaigns WHERE id = $1', [id])).rows[0]!.status;
const chunkStatuses = async (id: number) =>
  (
    await db.query<{ status: number }>('SELECT status FROM chunks WHERE campaign_id = $1 ORDER BY seq', [id])
  ).rows.map((r) => r.status);

describe('sign-in', () => {
  it('signs in with the portal email and password, and sets an HttpOnly, SameSite=Strict cookie', async () => {
    const res = await login('User@Client.test');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ account: { id: 'acct-1', channel: 'SMS', paused: null } });
    expect(String(res.headers['set-cookie'])).toMatch(
      /^scm_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict/,
    );
    expect(String(res.headers['set-cookie'])).not.toContain('Secure');
    // Behind the ALB the browser is on HTTPS (X-Forwarded-Proto): the cookie is Secure.
    const https = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'x-forwarded-proto': 'https' },
      payload: { email: 'user@client.test', password: PASSWORD },
    });
    expect(String(https.headers['set-cookie'])).toMatch(/; Secure$/);
  });

  it('answers a wrong password and an unknown email the same way', async () => {
    for (const r of [await login('user@client.test', 'nope'), await login('nobody@client.test')]) {
      expect(r.statusCode).toBe(401);
      expect(r.json()).toEqual({ error: { code: 'INVALID_LOGIN', message: 'Email or password is wrong' } });
    }
  });

  it('refuses disabled and portal-locked users, after a correct password', async () => {
    users['user@client.test']!.active = false;
    expect((await login()).json().error.code).toBe('ACCOUNT_DISABLED');
    users['user@client.test'] = { id: 'acct-1', active: true, badLogins: 5 };
    expect((await login()).json().error.code).toBe('ACCOUNT_LOCKED');
  });

  it('waits 15 minutes after 5 failed sign-ins for one email', async () => {
    for (let i = 0; i < 5; i++) {
      await redis.del(`rl:ip:127.0.0.1:${Math.floor(Date.now() / 1000)}`);
      expect((await login('user@client.test', 'wrong')).statusCode).toBe(401);
    }
    const res = await login();
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('needs a valid session for the API', async () => {
    expect((await app.inject({ url: '/v1/campaigns' })).statusCode).toBe(401);
    expect((await get('/v1/campaigns', 'scm_session=forged.token')).statusCode).toBe(401);
    const c = await cookie();
    const [body, sig] = c.slice('scm_session='.length).split('.');
    const tampered = Buffer.from(JSON.stringify({ sub: 'acct-2', email: 'x', exp: 9e9 })).toString(
      'base64url',
    );
    expect((await get('/v1/campaigns', `scm_session=${tampered}.${sig}`)).statusCode).toBe(401);
    expect(body).toBeTruthy();
    const me = (await get('/v1/me', c)).json().account;
    expect(me.id).toBe('acct-1');
    expect(me.at_close).toBe('STOP');
  });

  it('logs out by clearing the cookie', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/logout' });
    expect(String(res.headers['set-cookie'])).toContain('Max-Age=0');
  });

  it('refuses a POST from another site', async () => {
    const c = await cookie();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/campaigns/1/stop',
      headers: { cookie: c, origin: 'https://evil.test', host: 'campaigns.example.com' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('allows 10 requests a second per user', async () => {
    const c = await cookie();
    const sec = Math.floor(Date.now() / 1000);
    for (const s of [sec, sec + 1]) await redis.set(`rl:user:acct-1:${s}`, '10');
    const res = await get('/v1/campaigns', c);
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('RATE_LIMITED');
  });
});

describe('campaigns', () => {
  it("lists the day's campaigns of the signed-in account only, with live counters", async () => {
    const a = await seed('acct-1', 4);
    await seed('acct-2', 4);
    await seed('acct-1', 2, 2, '2026-12-01');
    await redis.hset(`ctr:${a.campaignId}:${a.langId}`, { submitted: 1, delivered: 2, queued: -3 });
    const c = await cookie();
    const res = await get('/v1/campaigns', c);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.date).toBe('02-12-2026');
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      id: a.campaignId,
      channel: 'SMS',
      status: 'RUNNING',
      counts: { total: 4, accepted: 4, queued: 1, submitted: 1, delivered: 2, stopped: 0 },
      actions: { stop: true, resume: false, reject: true },
    });
    expect((await get('/v1/campaigns?date=01-12-2026', c)).json().items).toHaveLength(1);
    expect((await get('/v1/campaigns?date=2026-12-01', c)).json().error.code).toBe('BAD_DATE');
    expect((await get('/v1/campaigns?status=done', c)).json().items).toHaveLength(0);
  });

  it('pages with a cursor, newest first', async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await seed()).campaignId);
    const c = await cookie();
    const first = (await get('/v1/campaigns?limit=2', c)).json();
    expect(first.items.map((x: { id: number }) => x.id)).toEqual([ids[2], ids[1]]);
    const second = (await get(`/v1/campaigns?limit=2&cursor=${first.next_cursor}`, c)).json();
    expect(second.items.map((x: { id: number }) => x.id)).toEqual([ids[0]]);
    expect(second.next_cursor).toBeNull();
  });

  it('uses the report totals once the report is written', async () => {
    const a = await seed('acct-1', 4);
    await db.query('UPDATE campaigns SET status = $2, report_written_at = $3 WHERE id = $1', [
      a.campaignId,
      CampaignStatus.STOPPED,
      new Date(),
    ]);
    await db.query('UPDATE campaign_languages SET final_counts = $2 WHERE id = $1', [
      a.langId,
      [0, 0, 1, 0, 1, 0, 0, 0, 2],
    ]);
    const body = (await get(`/v1/campaigns/${a.campaignId}`, await cookie())).json();
    expect(body.counts).toMatchObject({ submitted: 1, delivered: 1, stopped: 2, queued: 0 });
  });

  it('shows files and row rejections by code, and hides other accounts’ campaigns', async () => {
    const a = await seed('acct-1', 4);
    const key = (
      await db.query<{ campaign_key: string }>('SELECT campaign_key FROM campaigns WHERE id = $1', [
        a.campaignId,
      ])
    ).rows[0]!.campaign_key;
    const mdn = await db.query<{ id: number }>(
      `INSERT INTO files (account_id, day, name, type, campaign_key, language, sha256, status, picked_at)
       VALUES ('acct-1', $1, $2, 2, $3, 'English', '\\x01', 1, $4) RETURNING id`,
      [DAY, `MDN_${key}_English.csv`, key, new Date()],
    );
    await db.query(
      'UPDATE campaign_languages SET mdn_file_id = $2, rows_total = 6, rows_rejected = 2 WHERE id = $1',
      [a.langId, mdn.rows[0]!.id],
    );
    await db.query(
      `INSERT INTO files (account_id, day, name, type, campaign_key, language, sha256, status, error_code, picked_at)
       VALUES ('acct-1', $1, $2, 2, $3, 'Hindi', '\\x02', 2, 6, $4)`,
      [DAY, `MDN_${key}_Hindi.csv`, key, new Date()],
    );
    await db.query(
      `INSERT INTO rejected_rows (campaign_lang_id, row_no, msisdn, code) VALUES ($1, 2, '123', 101), ($1, 5, '9', 101)`,
      [a.langId],
    );
    const c = await cookie();
    const body = (await get(`/v1/campaigns/${a.campaignId}`, c)).json();
    expect(body.counts).toMatchObject({ total: 6, accepted: 4, rejected: 2 });
    expect(body.files).toEqual([
      expect.objectContaining({ type: 'MDN', language: 'English', status: 'ACCEPTED', error: null }),
      expect.objectContaining({
        language: 'Hindi',
        status: 'REJECTED',
        error: expect.objectContaining({ code: 'F006' }),
      }),
    ]);
    expect(body.rejections).toEqual([expect.objectContaining({ code: 'R001', rows: 2 })]);
    expect(body.languages[0]).toMatchObject({ language: 'English', template: 'Hi #a#' });

    const theirs = await cookie('other@client.test');
    for (const res of [
      await get(`/v1/campaigns/${a.campaignId}`, theirs),
      await post(`/v1/campaigns/${a.campaignId}/stop`, theirs),
      await get('/v1/campaigns/abc', theirs),
    ]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    }
    expect(await campaignStatus(a.campaignId)).toBe(CampaignStatus.RUNNING);
  });
});

describe('stop, resume and reject', () => {
  it('stops waiting chunks, mirrors the state to Redis, and is idempotent', async () => {
    const a = await seed('acct-1', 6, 2);
    await db.query('UPDATE chunks SET status = $2 WHERE id = $1', [a.chunkIds[0], ChunkStatus.SENDING]);
    await db.query('UPDATE chunks SET status = $2 WHERE id = $1', [a.chunkIds[1], ChunkStatus.ENQUEUED]);
    const c = await cookie();
    for (let i = 0; i < 2; i++) {
      const res = await post(`/v1/campaigns/${a.campaignId}/stop`, c);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'STOPPED' });
    }
    expect(await chunkStatuses(a.campaignId)).toEqual([
      ChunkStatus.SENDING,
      ChunkStatus.STOPPED,
      ChunkStatus.STOPPED,
    ]);
    expect(await redis.get(`state:campaign:${a.campaignId}`)).toBe('STOPPED');
    const listed = (await get('/v1/campaigns', c)).json().items[0];
    expect(listed).toMatchObject({
      counts: { stopped: 6, queued: 0 },
      actions: { stop: false, resume: true },
    });
    const history = (await get(`/v1/campaigns/${a.campaignId}/history`, c)).json();
    expect(history.items).toEqual([{ action: 'STOP', by: 'user@client.test', at: expect.any(String) }]);
  });

  it('resumes inside the window: stopped chunks go back to PENDING with their cursor', async () => {
    const a = await seed('acct-1', 4, 2);
    await db.query('UPDATE chunks SET cursor = 0 WHERE id = $1', [a.chunkIds[0]]);
    const c = await cookie();
    await post(`/v1/campaigns/${a.campaignId}/stop`, c);
    const res = await post(`/v1/campaigns/${a.campaignId}/resume`, c);
    expect(res.json()).toEqual({ status: 'RUNNING' });
    expect(await chunkStatuses(a.campaignId)).toEqual([ChunkStatus.PENDING, ChunkStatus.PENDING]);
    const cursor = await db.query<{ cursor: number }>('SELECT cursor FROM chunks WHERE id = $1', [
      a.chunkIds[0],
    ]);
    expect(cursor.rows[0]!.cursor).toBe(0);
    expect(await redis.get(`state:campaign:${a.campaignId}`)).toBe('RUNNING');
    expect((await post(`/v1/campaigns/${a.campaignId}/resume`, c)).json()).toEqual({ status: 'RUNNING' });
  });

  it('refuses to resume outside 9 AM to 9 PM or while the account is paused', async () => {
    const a = await seed();
    const c = await cookie();
    await post(`/v1/campaigns/${a.campaignId}/stop`, c);
    setNow(`${DAY}T21:05:00+05:30`);
    let res = await post(`/v1/campaigns/${a.campaignId}/resume`, c);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      error: { code: 'OUTSIDE_WINDOW', message: 'Resume is allowed between 9 AM and 9 PM' },
    });
    setNow(`${DAY}T11:00:00+05:30`);
    await redis.set('paused:account:acct-1', 'E110');
    res = await post(`/v1/campaigns/${a.campaignId}/resume`, c);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('ACCOUNT_PAUSED');
    expect(await campaignStatus(a.campaignId)).toBe(CampaignStatus.STOPPED);
  });

  it('rejects only with confirm, for good', async () => {
    const a = await seed('acct-1', 4, 2);
    const c = await cookie();
    await post(`/v1/campaigns/${a.campaignId}/stop`, c);
    let res = await post(`/v1/campaigns/${a.campaignId}/reject`, c, {});
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('CONFIRM_REQUIRED');
    res = await post(`/v1/campaigns/${a.campaignId}/reject`, c, { confirm: true });
    expect(res.json()).toEqual({ status: 'REJECTED' });
    expect(await chunkStatuses(a.campaignId)).toEqual([ChunkStatus.REJECTED, ChunkStatus.REJECTED]);
    expect((await post(`/v1/campaigns/${a.campaignId}/reject`, c, { confirm: true })).statusCode).toBe(200);
    for (const action of ['stop', 'resume']) {
      res = await post(`/v1/campaigns/${a.campaignId}/${action}`, c);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('ALREADY_REJECTED');
    }
    const detail = (await get(`/v1/campaigns/${a.campaignId}`, c)).json();
    expect(detail).toMatchObject({ status: 'REJECTED', counts: { rejected: 4, queued: 0 } });
    const history = (await get(`/v1/campaigns/${a.campaignId}/history`, c)).json();
    expect(history.items.map((h: { action: string }) => h.action)).toEqual(['STOP', 'REJECT']);
  });

  it('answers 409 for a finished campaign and for stopping one that waits for its files', async () => {
    const done = await seed();
    const waiting = await seed();
    await db.query('UPDATE campaigns SET status = $2 WHERE id = $1', [done.campaignId, CampaignStatus.DONE]);
    await db.query('UPDATE campaigns SET status = $2 WHERE id = $1', [
      waiting.campaignId,
      CampaignStatus.WAITING,
    ]);
    const c = await cookie();
    for (const [id, action, code] of [
      [done.campaignId, 'stop', 'ALREADY_DONE'],
      [done.campaignId, 'resume', 'ALREADY_DONE'],
      [waiting.campaignId, 'stop', 'NOT_STARTED'],
      [waiting.campaignId, 'resume', 'NOT_STOPPED'],
    ] as const) {
      const res = await post(`/v1/campaigns/${id}/${action}`, c);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe(code);
    }
    const res = await post(`/v1/campaigns/${done.campaignId}/reject`, c, { confirm: true });
    expect(res.json().error.code).toBe('ALREADY_DONE');
    expect((await post(`/v1/campaigns/${waiting.campaignId}/reject`, c, { confirm: true })).statusCode).toBe(
      200,
    );
  });

  it('marks a written report for rewriting when a resumed campaign stops again', async () => {
    const a = await seed();
    await db.query('UPDATE campaigns SET status = $2, report_written_at = $3 WHERE id = $1', [
      a.campaignId,
      CampaignStatus.STOPPED,
      new Date(),
    ]);
    const c = await cookie();
    await post(`/v1/campaigns/${a.campaignId}/resume`, c);
    await post(`/v1/campaigns/${a.campaignId}/stop`, c);
    const r = await db.query<{ report_dirty: boolean }>('SELECT report_dirty FROM campaigns WHERE id = $1', [
      a.campaignId,
    ]);
    expect(r.rows[0]!.report_dirty).toBe(true);
  });
});

describe('failures and reports', () => {
  it("lists why messages failed, most common first, for the account's own campaign", async () => {
    const a = await seed('acct-1', 4, 2);
    const err = await db.query<{ id: number }>(
      `INSERT INTO error_catalog (channel, code, description) VALUES (1, 'E413', 'DND number'), (1, 'E401', 'Invalid number') RETURNING id`,
    );
    const [dnd, invalid] = err.rows.map((r) => r.id);
    const m = await db.query<{ chunk_id: number; n: number }>(
      'SELECT chunk_id, n FROM messages WHERE day = $1 ORDER BY chunk_id, n',
      [DAY],
    );
    const fail = (i: number, e: number) =>
      db.query('UPDATE messages SET status = 6, err = $3 WHERE day = $4 AND chunk_id = $1 AND n = $2', [
        m.rows[i]!.chunk_id,
        m.rows[i]!.n,
        e,
        DAY,
      ]);
    await fail(0, dnd!);
    await fail(1, dnd!);
    await fail(2, invalid!);
    const c = await cookie();
    const res = await get(`/v1/campaigns/${a.campaignId}/failures`, c);
    expect(res.json()).toEqual({
      items: [
        { code: 'E413', message: 'DND number', messages: 2 },
        { code: 'E401', message: 'Invalid number', messages: 1 },
      ],
    });
    expect(
      (await get(`/v1/campaigns/${a.campaignId}/failures`, await cookie('other@client.test'))).statusCode,
    ).toBe(404);
  });

  it('downloads the written report from S3, and says when it is not ready', async () => {
    const a = await seed('acct-1', 2, 2);
    const c = await cookie();
    let res = await get(`/v1/campaigns/${a.campaignId}/report`, c);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('REPORT_NOT_READY');

    await db.query('UPDATE campaigns SET report_written_at = $2 WHERE id = $1', [a.campaignId, new Date()]);
    const key = (
      await db.query<{ campaign_key: string }>('SELECT campaign_key FROM campaigns WHERE id = $1', [
        a.campaignId,
      ])
    ).rows[0]!.campaign_key;
    res = await get(`/v1/campaigns/${a.campaignId}/report`, c);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('REPORT_MISSING');

    await objects.put(`reports/acct-1/02-12-2026/${key}_Report.csv`, 'Sender Id,Status\nACME,DELIVERED\n');
    res = await get(`/v1/campaigns/${a.campaignId}/report`, c);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="${key}_Report.csv"`);
    expect(res.body).toBe('Sender Id,Status\nACME,DELIVERED\n');
    expect(
      (await get(`/v1/campaigns/${a.campaignId}/report`, await cookie('other@client.test'))).statusCode,
    ).toBe(404);
  });
});
