import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from './redis';

/**
 * One token bucket per account in Redis (tb:send:<account>), shared by every Sender task,
 * so the account's TPS holds however many tasks send for it. A 429 from Kaleyra sets
 * tb:send-slow:<account> for 60 s, which halves the rate.
 *
 * KEYS: bucket, slow flag. ARGV: rate per second, capacity, now (ms), tokens wanted.
 * Returns 0 when granted, else the milliseconds to wait before asking again.
 */
const TAKE = `
local rate = tonumber(ARGV[1])
if redis.call('exists', KEYS[2]) == 1 then rate = rate / 2 end
local cap = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local n = tonumber(ARGV[4])
local b = redis.call('hmget', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(b[1])
local ts = tonumber(b[2])
if tokens == nil or ts == nil then tokens = cap; ts = now end
if now > ts then tokens = math.min(cap, tokens + (now - ts) * rate / 1000) end
local wait = 0
if tokens >= n then tokens = tokens - n else wait = math.ceil((n - tokens) * 1000 / rate) end
redis.call('hset', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(math.max(now, ts)))
redis.call('pexpire', KEYS[1], 60000)
return wait
`;

export class TokenBucket {
  /** kind: 'send' for Kaleyra (tb:send:<account>), 'cb' for client callbacks (tb:cb:<account>). */
  constructor(
    private readonly redis: Redis,
    private readonly clock: () => number = Date.now,
    private readonly kind: 'send' | 'cb' = 'send',
  ) {}

  /** A burst of at most a quarter second of traffic (at least one batch of 10). */
  static capacity(tps: number): number {
    return Math.max(10, Math.ceil(tps / 4));
  }

  /** One attempt: 0 if the tokens were taken, else how long to wait. */
  async tryTake(accountId: string, n: number, tps: number): Promise<number> {
    const wait = await this.redis.eval(
      TAKE,
      2,
      `tb:${this.kind}:${accountId}`,
      `tb:${this.kind}-slow:${accountId}`,
      String(tps),
      String(TokenBucket.capacity(tps)),
      String(this.clock()),
      String(n),
    );
    return Number(wait);
  }

  /** Waits until n tokens are granted. */
  async take(accountId: string, n: number, tps: number, signal?: AbortSignal): Promise<void> {
    for (;;) {
      const wait = await this.tryTake(accountId, n, tps);
      if (wait <= 0) return;
      await sleep(Math.min(wait, 1000), undefined, signal ? { signal } : {});
    }
  }

  /** After a 429: half rate for 60 s. */
  async slowDown(accountId: string): Promise<void> {
    await this.redis.set(`tb:${this.kind}-slow:${accountId}`, '1', 'PX', 60_000);
  }
}
