import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { APPLIES_FROM, ForwardBit, MessageStatus as S, type MessageStatusCode } from '@scm/core';
import {
  type Db,
  type DlrEvent,
  applyDlrBatch,
  classifyMisses,
  dataKeyStore,
  ensurePartitions,
  migrate,
  runRetention,
} from '../src/index';

/** Real PostgreSQL (PGlite, in-process): migrations and SQL run exactly as on RDS. */
function pglite(pg: PGlite): Db {
  return {
    query: (text, params) => pg.query(text, params) as never,
    exec: (sql) => pg.exec(sql),
  };
}

let db: Db;
const DAY = '2026-12-02';

beforeAll(async () => {
  db = pglite(new PGlite());
  expect(await migrate(db)).toEqual(['0001_init']);
  expect(await migrate(db)).toEqual([]); // already applied
  await ensurePartitions(db, DAY, 3);

  await db.query(
    `INSERT INTO campaigns (account_id, campaign_key, day, channel, status, key_id, report_due_at)
     VALUES ('acct-1', 'SEG-1', $1, 2, 1, 'org-1:20261202', now())`,
    [DAY],
  );
  await db.query(
    `INSERT INTO campaign_languages (campaign_id, language, dlr_url, template, status) VALUES (1, 'English', 'https://x', 't1', 3)`,
  );
  await db.query(
    `INSERT INTO chunks (campaign_id, campaign_lang_id, seq, account_id, day, size) VALUES (1, 1, 0, 'acct-1', $1, 10)`,
    [DAY],
  );
  for (let n = 0; n < 10; n++) {
    await db.query(
      `INSERT INTO messages (msisdn, sftp_key, day, chunk_id, n, payload, status)
       VALUES (919999900000 + $1::bigint, gen_random_uuid(), $2, 1, $1, '\\x00', $3)`,
      [n, DAY, S.SUBMITTED],
    );
  }
});

const ev = (n: number, status: MessageStatusCode, err: number | null = null): DlrEvent => ({
  key: { day: DAY, chunkId: 1, n },
  status,
  bit:
    status === S.SENT
      ? ForwardBit.SENT
      : status === S.DELIVERED
        ? ForwardBit.DELIVERED
        : status === S.READ
          ? ForwardBit.READ
          : ForwardBit.FAILED,
  at: new Date('2026-12-02T05:00:00Z'),
  err,
});

const row = async (n: number) =>
  (
    await db.query<{ status: number; flags: number; err: number | null }>(
      'SELECT status, flags, err FROM messages WHERE day = $1 AND chunk_id = 1 AND n = $2',
      [DAY, n],
    )
  ).rows[0]!;

describe('schema', () => {
  it('creates one partition per day, and the retention job drops old ones', async () => {
    const parts = await db.query<{ relname: string }>(
      `SELECT relname FROM pg_class WHERE relkind = 'r' AND relname LIKE 'messages_p%' ORDER BY 1`,
    );
    expect(parts.rows.map((r) => r.relname)).toEqual([
      'messages_p20261202',
      'messages_p20261203',
      'messages_p20261204',
    ]);
    await ensurePartitions(db, '2026-05-01', 1);
    expect((await runRetention(db, DAY, 6)).partitions).toBe(1);
  });

  it('has the same transition table in SQL as in @scm/core', async () => {
    for (let next = 0; next <= 7; next++) {
      for (let cur = 0; cur <= 7; cur++) {
        const { rows } = await db.query<{ ok: boolean }>(
          'SELECT msg_can_apply($1::smallint, $2::smallint) AS ok',
          [next, cur],
        );
        const expected = APPLIES_FROM[next as MessageStatusCode].includes(cur as MessageStatusCode);
        expect([next, cur, rows[0]!.ok]).toEqual([next, cur, expected]);
      }
    }
  });

  it('rejects a duplicate sftp_key on the same day', async () => {
    const { rows } = await db.query<{ sftp_key: string }>(
      'SELECT sftp_key FROM messages WHERE day = $1 AND chunk_id = 1 AND n = 0',
      [DAY],
    );
    await expect(
      db.query(
        `INSERT INTO messages (msisdn, sftp_key, day, chunk_id, n, payload) VALUES (1, $1, $2, 1, 99, '\\x00')`,
        [rows[0]!.sftp_key, DAY],
      ),
    ).rejects.toThrow(/messages_.*sftp_key|duplicate key/);
  });
});

describe('DLR batch update', () => {
  it('applies sent and delivered for one message in the same batch, and forwards both', async () => {
    const results = await applyDlrBatch(db, [ev(1, S.DELIVERED), ev(1, S.SENT)]);
    expect(results.map((r) => r.bit).sort()).toEqual([ForwardBit.SENT, ForwardBit.DELIVERED]);
    expect(await row(1)).toMatchObject({
      status: S.DELIVERED,
      flags: ForwardBit.SENT | ForwardBit.DELIVERED,
    });
  });

  it('forwards a late SENT once without moving the status back or touching err', async () => {
    await db.query(
      "INSERT INTO error_catalog (channel, code, description) VALUES (1, NULL, 'Message successfully delivered to the user')",
    );
    await applyDlrBatch(db, [ev(2, S.DELIVERED, 1)]);
    const late = await applyDlrBatch(db, [ev(2, S.SENT, null)]);
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ before: S.DELIVERED, after: S.DELIVERED });
    expect(await row(2)).toMatchObject({ status: S.DELIVERED, err: 1 });
  });

  it('returns nothing for a repeated DLR, and tells repeats from orphans', async () => {
    await applyDlrBatch(db, [ev(3, S.READ)]);
    expect(await applyDlrBatch(db, [ev(3, S.READ)])).toEqual([]);
    const unknown = { ...ev(3, S.READ), key: { day: DAY, chunkId: 999, n: 0 } };
    const misses = await classifyMisses(db, [ev(3, S.READ), unknown]);
    expect(misses.repeats).toHaveLength(1);
    expect(misses.orphans).toHaveLength(1);
    expect(misses.retry).toHaveLength(0);
  });

  it('lets a DLR land on a QUEUED message (DLR before the Sender saved SUBMITTED)', async () => {
    await db.query('UPDATE messages SET status = 0 WHERE day = $1 AND chunk_id = 1 AND n = 4', [DAY]);
    await applyDlrBatch(db, [ev(4, S.FAILED)]);
    expect(await row(4)).toMatchObject({ status: S.FAILED, flags: ForwardBit.FAILED });
  });

  it('keeps the error catalog to one row per distinct description, even with no code', async () => {
    const insert =
      "INSERT INTO error_catalog (channel, code, description) VALUES (1, NULL, 'Sent.') ON CONFLICT DO NOTHING RETURNING id";
    expect((await db.query(insert)).rows).toHaveLength(1);
    expect((await db.query(insert)).rows).toHaveLength(0);
  });
});

describe('data keys', () => {
  it('inserts once and reports the conflict', async () => {
    const store = dataKeyStore(db);
    expect(await store.insertIfAbsent('org-1:20261202', Buffer.from('a'))).toBe(true);
    expect(await store.insertIfAbsent('org-1:20261202', Buffer.from('b'))).toBe(false);
    expect(Buffer.from((await store.get('org-1:20261202'))!).toString()).toBe('a');
  });
});

describe('error catalog', () => {
  it('stores each (channel, code, description) once and caches its id', async () => {
    const { ErrorCatalog } = await import('../src/index');
    const a = new ErrorCatalog(db);
    const b = new ErrorCatalog(db);
    const id = await a.id(1, 'E413', 'Invalid number');
    expect(await b.id(1, 'E413', 'Invalid number')).toBe(id);
    expect(await a.id(1, null, 'Message successfully delivered to the user.')).not.toBe(id);
    expect(await b.id(1, null, 'Message successfully delivered to the user.')).toBe(
      await a.id(1, null, 'Message successfully delivered to the user.'),
    );
    expect(await a.id(2, 'E413', 'Invalid number')).not.toBe(id);
  });
});
