import { setTimeout as sleep } from 'node:timers/promises';
import { RedisLock, runService } from '@scm/runtime';
import { Pacer } from './pacer';

const LOCK_TTL_MS = 10_000;

/**
 * Campaign Pacer. Run two tasks for availability: only the one holding lock:pacer ticks;
 * the other takes over within 10 s if the leader dies.
 */
await runService('campaign-pacer', async (ctx) => {
  const pacer = new Pacer({
    db: ctx.db,
    redis: ctx.redis,
    sender: ctx.sender,
    accounts: ctx.accounts,
    log: ctx.log,
    metrics: ctx.metrics,
  });
  let lock: RedisLock | null = null;
  let renewedAt = 0;
  while (!ctx.signal.aborted) {
    try {
      if (!lock) {
        lock = await RedisLock.acquire(ctx.redis, 'lock:pacer', LOCK_TTL_MS);
        if (lock) {
          renewedAt = Date.now();
          ctx.log.info('pacer leader');
        }
      } else if (Date.now() - renewedAt > 3_000) {
        if (await lock.extend(LOCK_TTL_MS)) renewedAt = Date.now();
        else {
          ctx.log.warn('pacer lost leadership');
          lock = null;
        }
      }
      if (lock) await pacer.tick();
    } catch (err) {
      ctx.log.error({ err }, 'pacer tick failed');
    }
    await sleep(1_000, undefined, { signal: ctx.signal }).catch(() => {});
  }
  await lock?.release();
});
