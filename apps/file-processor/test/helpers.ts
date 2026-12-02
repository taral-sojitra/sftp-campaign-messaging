import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import RedisMock from 'ioredis-mock';
import { type AccountConfig, DEFAULT_SETTINGS } from '@scm/config';
import { FileType, now } from '@scm/core';
import { type DataKeyKms, Keyring } from '@scm/crypto';
import { parseFileName } from '@scm/csv';
import { type Database, dataKeyStore, ensurePartitions, migrate } from '@scm/db';
import { pgliteDatabase } from '@scm/db/testing';
import { createLogger } from '@scm/observability';
import { type Redis, namePatterns, rawFileKey } from '@scm/runtime';
import { MemoryAlerter, MemoryObjectStore, MemoryQueue } from '@scm/runtime/testing';
import type { SftpSession } from '@scm/sftp';
import type { ProcessorDeps } from '../src/deps';

export const DAY = '2026-12-02';
export const SAMPLES = join(import.meta.dirname, '../../../samples');
export const SMS_KEY = 'SEG-00000001-1_30-11-2026_11111111-2222-4333-8444-555555555555';
export const SMS_PREFIX = '11111111-2222-4333-8444-555555555555';
export const WA_KEY = 'SEG-00000002-1_29-11-2026_66666666-7777-4888-9999-aaaaaaaaaaaa';

export function sample(channel: 'sms' | 'whatsapp', kind: 'MMSG' | 'MDN'): Buffer {
  const key = channel === 'sms' ? SMS_KEY : WA_KEY;
  return readFileSync(
    join(SAMPLES, channel, kind === 'MMSG' ? `${key}_MMSG_EXP.csv` : `English_${key}_MDN_EXP.csv`),
  );
}

/** An SMS MDN with n good rows for the sample template. */
export function smsMdn(n: number, extra: string[] = []): string {
  const lines = ['sftp_msg_id,placeholder1,form_url_tiny,MOBILE'];
  for (let i = 0; i < n; i++) {
    const id = `${SMS_PREFIX}-${randomUUID().replaceAll('-', '')}`;
    lines.push(`${id},NAME ${i},https://example.link/x/${i},9199999${String(i).padStart(5, '0')}`);
  }
  return [...lines, ...extra].join('\n') + '\n';
}

export const fakeKms: DataKeyKms = {
  async generate() {
    const plaintext = randomBytes(32);
    return { plaintext, ciphertext: Buffer.concat([Buffer.from('enc:'), plaintext]) };
  },
  async decrypt(ciphertext) {
    return Buffer.from(ciphertext).subarray(4);
  },
};

/** Records writes instead of talking SFTP. */
export class MemorySftp {
  readonly files = new Map<string, string>();
  session(): SftpSession {
    return {
      list: async () => [],
      exists: async (p) => this.files.has(p),
      read: () => {
        throw new Error('not used');
      },
      rename: async () => {},
      writeFile: async (p, data) => void this.files.set(p, data.toString()),
      upload: async () => {},
      remove: async (p) => void this.files.delete(p),
      close: async () => {},
    };
  }
}

export interface Harness extends ProcessorDeps {
  objects: MemoryObjectStore;
  sender: MemoryQueue;
  alerter: MemoryAlerter;
  sftp: MemorySftp;
  keyring: Keyring;
  /** Stores a picked file like the poller does and returns its files.id. */
  claim(acct: AccountConfig, name: string, content: Buffer | string): Promise<number>;
  setAccounts(...accts: AccountConfig[]): void;
}

export async function createHarness(): Promise<Harness> {
  const db: Database = pgliteDatabase(new PGlite());
  await migrate(db);
  await ensurePartitions(db, DAY, 2);
  const accounts = new Map<string, AccountConfig>();
  const objects = new MemoryObjectStore();
  const sftp = new MemorySftp();
  const h: Harness = {
    db,
    redis: new RedisMock() as unknown as Redis,
    objects,
    sender: new MemoryQueue(),
    alerter: new MemoryAlerter(),
    sftp,
    accounts: {
      get: async (id) => {
        const a = accounts.get(id);
        if (!a) throw new Error(`no account ${id}`);
        return a;
      },
    },
    connect: async () => sftp.session(),
    keyring: new Keyring(fakeKms, dataKeyStore(db)),
    settings: () => DEFAULT_SETTINGS,
    log: createLogger('test', 'test', 'silent'),
    setAccounts: (...accts) => accts.forEach((a) => accounts.set(a.id, a)),
    async claim(acct, name, content) {
      const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
      const sha = createHash('sha256').update(body).digest();
      await objects.put(rawFileKey(acct.id, DAY, sha, name), body);
      const parsed = parseFileName(name, namePatterns(acct));
      const { rows } = await db.query<{ id: number }>(
        `INSERT INTO files (account_id, day, name, type, campaign_key, language, sha256, picked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [
          acct.id,
          DAY,
          name,
          FileType[parsed?.type ?? 'MMSG'],
          parsed?.campaignKey ?? name,
          parsed?.type === 'MDN' ? parsed.language : null,
          sha,
          now(),
        ],
      );
      return rows[0]!.id;
    },
  };
  return h;
}

export async function resetDb(h: Harness) {
  await h.db.exec(
    'TRUNCATE files, campaigns, campaign_languages, chunks, messages, rejected_rows, data_keys RESTART IDENTITY CASCADE',
  );
  await (h.redis as unknown as { flushall(): Promise<void> }).flushall();
  h.objects.objects.clear();
  h.sender = new MemoryQueue();
  h.alerter = new MemoryAlerter();
  h.sftp.files.clear();
}
