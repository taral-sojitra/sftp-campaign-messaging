import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AccountConfig } from '@scm/config';
import {
  FileStatus,
  FileType,
  folderDate,
  isAfterClaimDeadline,
  isAfterPickupCutoff,
  istDay,
  istNow,
  now,
  toIst,
} from '@scm/core';
import { errorFileCsv, errorFileName, guessType, isCandidate, parseFileName } from '@scm/csv';
import type { Db } from '@scm/db';
import type { Logger, Metrics } from '@scm/observability';
import {
  type Alerter,
  type ObjectStore,
  type QueueSender,
  type Redis,
  RedisLock,
  namePatterns,
  pickupFolder,
  rawFileKey,
  reportFolder,
} from '@scm/runtime';
import type { SftpEntry, SftpSession } from '@scm/sftp';
import { Sightings, isStable } from './sightings';

export interface PollerDeps {
  db: Db;
  redis: Redis;
  objects: ObjectStore;
  sender: QueueSender;
  alerter: Alerter;
  accounts: { get(id: string): Promise<AccountConfig> };
  connect(acct: AccountConfig): Promise<SftpSession>;
  log: Logger;
  metrics?: Metrics;
}

export interface PollResult {
  skipped?: 'not-v2' | 'busy';
  seen: number;
  claimed: string[];
  late: string[];
}

const LOCK_TTL_MS = 5 * 60_000;
const UNSTABLE_ALERT_MS = 30 * 60_000;

/**
 * One poll of one account's folder for today: track each candidate file until it is
 * stable, then copy it to S3, record it in files (CLAIMED), rename it to .end on the SFTP
 * server and send a file-event. Files first seen after the pickup cut-off, or still
 * unclaimed after the claim deadline, are reported once (F007) and left alone.
 */
export class Poller {
  private readonly sightings: Sightings;

  constructor(private readonly d: PollerDeps) {
    this.sightings = new Sightings(d.redis);
  }

  async poll(accountId: string): Promise<PollResult> {
    const result: PollResult = { seen: 0, claimed: [], late: [] };
    const acct = await this.d.accounts.get(accountId);
    if (acct.v2.pickup_owner !== 'v2') return { ...result, skipped: 'not-v2' };
    const lock = await RedisLock.acquire(this.d.redis, `lock:poller:${accountId}`, LOCK_TTL_MS);
    if (!lock) return { ...result, skipped: 'busy' };

    const at = istNow();
    const day = istDay(at);
    const fdate = folderDate(at);
    const nowMs = at.toMillis();
    let session: SftpSession | undefined;
    try {
      session = await this.d.connect(acct);
      const folder = pickupFolder(acct, fdate);
      const patterns = namePatterns(acct);
      const entries = (await session.list(folder)).filter((e) => isCandidate(e.name, patterns));
      result.seen = entries.length;
      const pastDeadline = isAfterClaimDeadline(at);

      for (const f of entries) {
        const seen = await this.sightings.observe(accountId, day, f, nowMs);
        if (seen.claimed) continue;
        if (seen.checks === 0 && seen.since === nowMs) {
          this.d.log.info(
            { account: accountId, file: f.name, size: f.size },
            'file seen; picking it up once it stays unchanged for 2 polls',
          );
        }
        if (pastDeadline || isAfterPickupCutoff(toIst(new Date(seen.firstSeen)))) {
          if (await this.reportLate(acct, session, day, fdate, f.name)) result.late.push(f.name);
          continue;
        }
        if (!isStable(seen, nowMs, acct.pollIntervalMs)) {
          if (nowMs - seen.firstSeen > UNSTABLE_ALERT_MS) {
            await this.d.alerter.alertOnce({
              key: `unstable:${accountId}:${day}:${f.name}`,
              subject: `[SFTP campaigns] ${accountId}: ${f.name} still changing after 30 minutes`,
              body: `The file ${folder}/${f.name} has kept changing size or time for over 30 minutes, so it hasn't been picked up yet.`,
              to: acct.emails,
            });
          }
          continue;
        }
        if (await this.claim(acct, session, folder, day, f)) result.claimed.push(f.name);
      }
    } finally {
      await session?.close();
      await lock.release();
    }
    if (result.claimed.length || result.late.length) {
      this.d.log.info({ account: accountId, ...result }, 'poll');
    }
    this.d.metrics?.count('FilesClaimed', result.claimed.length, { account: accountId });
    return result;
  }

  private async claim(
    acct: AccountConfig,
    session: SftpSession,
    folder: string,
    day: string,
    f: SftpEntry,
  ): Promise<boolean> {
    const path = `${folder}/${f.name}`;
    const tmp = join(tmpdir(), `scm-${randomUUID()}`);
    try {
      const hash = createHash('sha256');
      let size = 0;
      await pipeline(
        session.read(path),
        new Transform({
          transform(chunk: Buffer, _enc, cb) {
            hash.update(chunk);
            size += chunk.length;
            cb(null, chunk);
          },
        }),
        createWriteStream(tmp),
      );
      if (size !== f.size) {
        // Changed while we read it: check it again from scratch.
        await this.sightings.reset(acct.id, day, f.name);
        return false;
      }
      const sha256 = hash.digest();
      await this.d.objects.putFile(rawFileKey(acct.id, day, sha256, f.name), tmp);

      const patterns = namePatterns(acct);
      const parsed = parseFileName(f.name, patterns);
      const type = parsed?.type ?? guessType(f.name, patterns);
      const file = await this.record(acct.id, day, f.name, type, parsed, sha256);
      await this.sightings.markClaimed(acct.id, day, f.name);
      await this.renameToEnd(acct, session, folder, day, f.name);
      // A row still CLAIMED (new, or an earlier poll stopped before this point) needs an
      // event; ACCEPTED or REJECTED means the same content was already handled.
      if (file.status === FileStatus.CLAIMED) await this.d.sender.send('file-events', { file_id: file.id });
      return true;
    } finally {
      await rm(tmp, { force: true });
    }
  }

  private async record(
    accountId: string,
    day: string,
    name: string,
    type: 'MMSG' | 'MDN',
    parsed: ReturnType<typeof parseFileName>,
    sha256: Buffer,
  ): Promise<{ id: number; status: number }> {
    const inserted = await this.d.db.query<{ id: number; status: number }>(
      `INSERT INTO files (account_id, day, name, type, campaign_key, language, sha256, picked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (account_id, name, sha256) DO NOTHING
       RETURNING id, status`,
      [
        accountId,
        day,
        name,
        FileType[type],
        parsed?.campaignKey ?? name,
        parsed?.type === 'MDN' ? parsed.language : null,
        sha256,
        now(),
      ],
    );
    if (inserted.rows[0]) return inserted.rows[0];
    const existing = await this.d.db.query<{ id: number; status: number }>(
      'SELECT id, status FROM files WHERE account_id = $1 AND name = $2 AND sha256 = $3',
      [accountId, name, sha256],
    );
    return existing.rows[0]!;
  }

  /** name → name.end, or name.dup-HHmmss.end if a file of that name was already renamed. */
  private async renameToEnd(
    acct: AccountConfig,
    session: SftpSession,
    folder: string,
    day: string,
    name: string,
  ) {
    const from = `${folder}/${name}`;
    try {
      let to = `${from}.end`;
      if (await session.exists(to)) to = `${from}.dup-${istNow().toFormat('HHmmss')}.end`;
      await session.rename(from, to);
    } catch (err) {
      this.d.log.error({ err, account: acct.id, file: name }, 'rename to .end failed');
      await this.d.alerter.alertOnce({
        key: `rename:${acct.id}:${day}:${name}`,
        subject: `[SFTP campaigns] ${acct.id}: could not rename ${name}`,
        body: `The file ${from} was picked up but could not be renamed to .end (${(err as Error).message}). It will not be sent twice; please check write permission on the folder.`,
        to: acct.emails,
      });
    }
  }

  /** F007, once per file per day: an alert, and the error file where the account has a reports folder. */
  private async reportLate(
    acct: AccountConfig,
    session: SftpSession,
    day: string,
    fdate: string,
    name: string,
  ): Promise<boolean> {
    const first = await this.d.alerter.alertOnce({
      key: `F007:${acct.id}:${day}:${name}`,
      subject: `[SFTP campaigns] ${acct.id}: ${name} arrived too late (F007)`,
      body: `The file ${name} landed after the 8:30 PM IST cut-off (or wasn't complete by 8:45 PM), so it was not picked up. Drop it again tomorrow in that day's folder.`,
      to: acct.emails,
    });
    if (!first) return false;
    const out = reportFolder(acct, fdate);
    if (out) {
      await session
        .writeFile(`${out}/${errorFileName(name)}`, errorFileCsv('F007'))
        .catch((err) => this.d.log.error({ err, account: acct.id, file: name }, 'error file write failed'));
    }
    return true;
  }
}
