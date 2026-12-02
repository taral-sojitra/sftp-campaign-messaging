import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import RedisMock from 'ioredis-mock';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AccountConfig } from '@scm/config';
import { FileStatus, setNow } from '@scm/core';
import { type Database, migrate } from '@scm/db';
import { pgliteDatabase } from '@scm/db/testing';
import { createLogger } from '@scm/observability';
import type { Redis } from '@scm/runtime';
import { MemoryAlerter, MemoryObjectStore, MemoryQueue, testAccount } from '@scm/runtime/testing';
import { connectSftp } from '@scm/sftp';
import { type TestSftpServer, startTestSftpServer } from '@scm/sftp/testing';
import { Poller } from '../src/poller';
import { tick } from '../src/ticker';

const SAMPLES = join(import.meta.dirname, '../../../samples/sms');
const KEY = 'SEG-00000001-1_30-11-2026_11111111-2222-4333-8444-555555555555';
const MMSG = `${KEY}_MMSG_EXP.csv`;
const MDN = `English_${KEY}_MDN_EXP.csv`;
const DAY_FOLDER = '02-12-2026';

let root: string;
let server: TestSftpServer;
let db: Database;
const redis = new RedisMock() as unknown as Redis;
let objects: MemoryObjectStore;
let queue: MemoryQueue;
let alerter: MemoryAlerter;
const log = createLogger('test', 'test', 'silent');

const sms = testAccount('acct-sms', 'sms');
const folder = () => join(root, 'in/sms/acct-sms', DAY_FOLDER);

function poller(acct: AccountConfig = sms) {
  return new Poller({
    db,
    redis,
    objects,
    sender: queue,
    alerter,
    accounts: { get: async () => acct },
    connect: () =>
      connectSftp({
        host: '127.0.0.1',
        port: server.port,
        username: server.username,
        privateKey: server.privateKey,
        hostKeyFingerprint: server.hostKeyFingerprint,
      }),
    log,
  });
}

const at = (hhmm: string) => setNow(`2026-12-02T${hhmm}:00+05:30`);
const drop = (
  name: string,
  content: string | Buffer = readFileSync(join(SAMPLES, name.startsWith('English') ? MDN : MMSG)),
) => {
  mkdirSync(folder(), { recursive: true });
  writeFileSync(join(folder(), name), content);
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'poller-'));
  server = await startTestSftpServer(root);
  db = pgliteDatabase(new PGlite());
  await migrate(db);
});

afterAll(async () => {
  setNow(undefined);
  await server?.close();
});

beforeEach(async () => {
  await (redis as unknown as { flushall(): Promise<void> }).flushall();
  await db.exec('TRUNCATE files RESTART IDENTITY CASCADE');
  rmSync(join(root, 'in'), { recursive: true, force: true });
  rmSync(join(root, 'reports'), { recursive: true, force: true });
  objects = new MemoryObjectStore();
  queue = new MemoryQueue();
  alerter = new MemoryAlerter();
});

afterEach(() => setNow(undefined));

describe('SFTP Poller', () => {
  it('claims files only after two unchanged checks two intervals apart', async () => {
    drop(MMSG);
    drop(MDN);
    at('10:00');
    expect((await poller().poll('acct-sms')).claimed).toEqual([]);
    at('10:02');
    expect((await poller().poll('acct-sms')).claimed).toEqual([]);
    at('10:04');
    expect((await poller().poll('acct-sms')).claimed.sort()).toEqual([MDN, MMSG].sort());

    const { rows } = await db.query<{
      id: number;
      name: string;
      type: number;
      campaign_key: string;
      language: string | null;
      status: number;
      day: string;
    }>('SELECT id, name, type, campaign_key, language, status, day::text FROM files ORDER BY name');
    expect(rows.map((r) => [r.name, r.type, r.campaign_key, r.language, r.status, r.day])).toEqual([
      [MDN, 2, KEY, 'English', FileStatus.CLAIMED, '2026-12-02'],
      [MMSG, 1, KEY, null, FileStatus.CLAIMED, '2026-12-02'],
    ]);
    // Copied to S3 byte for byte, renamed on the server, one event each.
    const copies = [...objects.objects.entries()];
    expect(copies).toHaveLength(2);
    const mmsgCopy = copies.find(([k]) => k.endsWith(`/${MMSG}`))!;
    expect(mmsgCopy[0]).toMatch(/^raw\/acct-sms\/2026-12-02\/[0-9a-f]{64}\//);
    expect(mmsgCopy[1].equals(readFileSync(join(SAMPLES, MMSG)))).toBe(true);
    expect(readdirSync(folder()).sort()).toEqual([`${MDN}.end`, `${MMSG}.end`]);
    expect(
      queue
        .take<{ file_id: number }>('file-events')
        .map((e) => e.file_id)
        .sort(),
    ).toEqual(rows.map((r) => r.id).sort());

    at('10:06');
    expect((await poller().poll('acct-sms')).seen).toBe(0);
  });

  it('starts the stability check over when a file changes', async () => {
    drop(MMSG, 'Language,dlr_url');
    at('10:00');
    await poller().poll('acct-sms');
    drop(MMSG, 'Language,dlr_url,template_id\n');
    at('10:02');
    await poller().poll('acct-sms');
    at('10:04');
    expect((await poller().poll('acct-sms')).claimed).toEqual([]);
    at('10:06');
    expect((await poller().poll('acct-sms')).claimed).toEqual([MMSG]);
  });

  it('renames a re-dropped copy to .dup-HHmmss.end and only re-sends files still CLAIMED', async () => {
    drop(MMSG);
    for (const t of ['10:00', '10:02', '10:04']) {
      at(t);
      await poller().poll('acct-sms');
    }
    expect(queue.take('file-events')).toHaveLength(1);
    await db.query('UPDATE files SET status = $1', [FileStatus.ACCEPTED]);

    drop(MMSG); // same name, same content
    for (const t of ['10:10', '10:12', '10:14']) {
      at(t);
      await poller().poll('acct-sms');
    }
    const names = readdirSync(folder()).sort();
    expect(names).toHaveLength(2);
    expect(names[0]).toMatch(/_MMSG_EXP\.csv\.dup-1014\d\d\.end$/); // the clock keeps moving in tests
    expect(names[1]).toBe(`${MMSG}.end`);
    expect(queue.take('file-events')).toEqual([]);
    expect((await db.query('SELECT 1 FROM files')).rows).toHaveLength(1);

    await db.query('UPDATE files SET status = $1', [FileStatus.CLAIMED]);
    drop(MMSG);
    for (const t of ['10:20', '10:22', '10:24']) {
      at(t);
      await poller().poll('acct-sms');
    }
    expect(queue.take('file-events')).toHaveLength(1); // recovers a claim whose event was lost
  });

  it('reports a file first seen after 8:30 PM once (F007) and leaves it in place', async () => {
    drop(MMSG);
    at('20:31');
    expect((await poller().poll('acct-sms')).late).toEqual([MMSG]);
    at('20:33');
    expect((await poller().poll('acct-sms')).late).toEqual([]);
    at('20:35');
    await poller().poll('acct-sms');

    expect(alerter.sent.map((a) => a.key)).toEqual([`F007:acct-sms:2026-12-02:${MMSG}`]);
    expect(alerter.sent[0]!.to).toEqual(['ops@client.test']);
    const errorFile = join(root, 'in/reports', DAY_FOLDER, 'acct-sms', `${KEY}_MMSG_EXP_ERROR.csv`);
    expect(readFileSync(errorFile, 'utf8')).toBe(
      'code,reason\nF007,"Landed after 8:30 PM, so it was never picked up"\n',
    );
    expect(readdirSync(folder())).toEqual([MMSG]);
    expect((await db.query('SELECT 1 FROM files')).rows).toEqual([]);
  });

  it('still claims a file first seen before 8:30 PM, until 8:45 PM', async () => {
    drop(MMSG);
    for (const t of ['20:28', '20:30', '20:32']) {
      at(t);
      await poller().poll('acct-sms');
    }
    expect(existsSync(join(folder(), `${MMSG}.end`))).toBe(true);
  });

  it('claims a misnamed file so the File Processor can reject it (F001)', async () => {
    drop(`${KEY}_MMSG.csv`, 'x\n');
    for (const t of ['10:00', '10:02', '10:04']) {
      at(t);
      await poller().poll('acct-sms');
    }
    const { rows } = await db.query<{ type: number; campaign_key: string }>(
      'SELECT type, campaign_key FROM files',
    );
    expect(rows).toEqual([{ type: 1, campaign_key: `${KEY}_MMSG.csv` }]);
  });

  it('leaves accounts still on the old system alone', async () => {
    drop(MMSG);
    const legacy = testAccount('acct-sms', 'sms', { pickup_owner: 'legacy' });
    at('10:00');
    expect((await poller(legacy).poll('acct-sms')).skipped).toBe('not-v2');
  });
});

describe('poll schedule', () => {
  it('sends one poll request per account per interval, across any number of tasks', async () => {
    const accts = [sms, testAccount('acct-wa', 'whatsapp')];
    at('10:00');
    expect(await tick({ redis, sender: queue }, accts)).toEqual(['acct-sms', 'acct-wa']);
    expect(await tick({ redis, sender: queue }, accts)).toEqual([]);
    expect(queue.take('poll-requests')).toEqual([{ account_id: 'acct-sms' }, { account_id: 'acct-wa' }]);
    expect(await redis.pttl('poll:due:acct-sms')).toBeGreaterThan(115_000);
  });

  it('slows to a 15-minute late sweep after 8:45 PM', async () => {
    at('20:50');
    await tick({ redis, sender: queue }, [sms]);
    expect(await redis.pttl('poll:due:acct-sms')).toBeGreaterThan(14 * 60_000);
  });
});
