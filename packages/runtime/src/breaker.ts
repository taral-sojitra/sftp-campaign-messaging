import type { Redis } from './redis';

/**
 * Per-account circuit breaker for client callbacks, in breaker:cb:<account> plus a window
 * of the last 200 results. Closed: normal. 20 failures in a row, or over 50% failures in
 * the last 200 calls (at least 50) → Open: the account's queue isn't read, so callbacks
 * wait in SQS and lose no retries. After 60 s → Half-open: one call at a time; 5 successes
 * close it, any failure opens it again.
 */
export class CircuitBreaker {
  constructor(
    private readonly redis: Redis,
    private readonly clock: () => number = Date.now,
  ) {}

  private key(a: string) {
    return `breaker:cb:${a}`;
  }

  async state(accountId: string): Promise<'closed' | 'open' | 'half'> {
    const s = await this.redis.hget(this.key(accountId), 'state');
    return s === 'open' || s === 'half' ? s : 'closed';
  }

  /** How many callbacks may be taken now: 10 closed, 1 half-open, 0 open. */
  async allowance(accountId: string): Promise<number> {
    const k = this.key(accountId);
    const [state, openedAt] = await this.redis.hmget(k, 'state', 'opened_at');
    if (state === 'open') {
      if (this.clock() - Number(openedAt) < 60_000) return 0;
      await this.redis.hset(k, { state: 'half', probes_ok: 0 });
      return 1;
    }
    return state === 'half' ? 1 : 10;
  }

  async record(accountId: string, ok: boolean): Promise<void> {
    const k = this.key(accountId);
    const win = `${k}:win`;
    await this.redis.lpush(win, ok ? '1' : '0');
    await this.redis.ltrim(win, 0, 199);
    const state = await this.state(accountId);
    if (ok) {
      await this.redis.hset(k, 'consecutive', 0);
      if (state === 'half' && (await this.redis.hincrby(k, 'probes_ok', 1)) >= 5) {
        await this.redis.hset(k, { state: 'closed', probes_ok: 0 });
      }
      return;
    }
    const consecutive = await this.redis.hincrby(k, 'consecutive', 1);
    let open = state === 'half' || consecutive >= 20;
    if (!open) {
      const results = await this.redis.lrange(win, 0, 199);
      const failures = results.filter((r) => r === '0').length;
      open = results.length >= 50 && failures / results.length > 0.5;
    }
    if (open) {
      await this.redis.hset(k, { state: 'open', opened_at: this.clock(), consecutive: 0 });
      await this.redis.del(win);
    }
  }
}
