import type { Redis } from '@scm/runtime';

/**
 * What the poller has seen of one file across polls, in seen:<account>:<day>:<file>.
 * A file is stable after 2 more unchanged checks spanning at least 2 poll intervals since
 * its last change, so a file still being uploaded is never picked half-written.
 */
export interface Sighting {
  firstSeen: number;
  /** Last change of size or modified time. */
  since: number;
  /** Unchanged checks since then. */
  checks: number;
  claimed: boolean;
}

const TTL_SECONDS = 2 * 86_400;

export class Sightings {
  constructor(private readonly redis: Redis) {}

  private key(accountId: string, day: string, name: string) {
    return `seen:${accountId}:${day}:${name}`;
  }

  async observe(
    accountId: string,
    day: string,
    file: { name: string; size: number; mtimeMs: number },
    nowMs: number,
  ): Promise<Sighting> {
    const key = this.key(accountId, day, file.name);
    const cur = await this.redis.hgetall(key);
    if (!cur.firstSeen) {
      await this.redis.hset(key, {
        size: file.size,
        mtime: file.mtimeMs,
        firstSeen: nowMs,
        since: nowMs,
        checks: 0,
      });
      await this.redis.expire(key, TTL_SECONDS);
      return { firstSeen: nowMs, since: nowMs, checks: 0, claimed: false };
    }
    if (Number(cur.size) !== file.size || Number(cur.mtime) !== file.mtimeMs) {
      // Changed: start over, and forget an earlier claim (it's a new upload).
      await this.redis.hset(key, {
        size: file.size,
        mtime: file.mtimeMs,
        since: nowMs,
        checks: 0,
        claimed: 0,
      });
      return { firstSeen: Number(cur.firstSeen), since: nowMs, checks: 0, claimed: false };
    }
    const checks = await this.redis.hincrby(key, 'checks', 1);
    return {
      firstSeen: Number(cur.firstSeen),
      since: Number(cur.since),
      checks,
      claimed: cur.claimed === '1',
    };
  }

  async markClaimed(accountId: string, day: string, name: string): Promise<void> {
    await this.redis.hset(this.key(accountId, day, name), 'claimed', 1);
  }

  /** Forget a file whose content moved under us during download; it is checked again. */
  async reset(accountId: string, day: string, name: string): Promise<void> {
    await this.redis.del(this.key(accountId, day, name));
  }
}

/** 2 unchanged checks and 2 intervals (with 10% slack for timer drift) since the last change. */
export function isStable(s: Sighting, nowMs: number, intervalMs: number): boolean {
  return s.checks >= 2 && nowMs - s.since >= 2 * intervalMs * 0.9;
}
