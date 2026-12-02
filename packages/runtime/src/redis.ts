import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';

export type { Redis } from 'ioredis';

/** Valkey/Redis (ElastiCache in AWS, a container locally). */
export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: 3, enableAutoPipelining: true });
}

const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const EXTEND = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

/** A lock held under a random token, so only its owner can release or extend it. */
export class RedisLock {
  private constructor(
    private readonly redis: Redis,
    readonly key: string,
    private readonly token: string,
  ) {}

  static async acquire(redis: Redis, key: string, ttlMs: number): Promise<RedisLock | null> {
    const token = randomUUID();
    const ok = await redis.set(key, token, 'PX', ttlMs, 'NX');
    return ok === 'OK' ? new RedisLock(redis, key, token) : null;
  }

  /** Waits up to waitMs for the lock, retrying every 250 ms. */
  static async acquireWait(
    redis: Redis,
    key: string,
    ttlMs: number,
    waitMs: number,
  ): Promise<RedisLock | null> {
    const until = Date.now() + waitMs;
    for (;;) {
      const lock = await RedisLock.acquire(redis, key, ttlMs);
      if (lock || Date.now() >= until) return lock;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  async extend(ttlMs: number): Promise<boolean> {
    return (await this.redis.eval(EXTEND, 1, this.key, this.token, String(ttlMs))) === 1;
  }

  async release(): Promise<void> {
    await this.redis.eval(RELEASE, 1, this.key, this.token);
  }
}
