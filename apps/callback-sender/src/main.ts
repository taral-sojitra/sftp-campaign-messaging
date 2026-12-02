import { setTimeout as sleep } from 'node:timers/promises';
import { CALLBACK_QUEUE, callbackQueueName } from '@scm/config';
import { type CallbackEvent, ensureCallbackQueue, runConsumer, runService } from '@scm/runtime';
import { CallbackSender } from './callbacks';

/**
 * Callback sender: one consumer per account's callback queue, so a slow client only
 * slows its own queue. A queue isn't read while its account's breaker is open; callbacks
 * wait in SQS. Accounts are re-listed every minute; a new account's queue is created.
 */
await runService('callback-sender', async (ctx) => {
  const cb = new CallbackSender({
    db: ctx.db,
    redis: ctx.redis,
    sender: ctx.sender,
    secrets: ctx.secrets,
    log: ctx.log,
    metrics: ctx.metrics,
  });
  const running = new Map<string, { stop: AbortController; done: Promise<void> }>();

  const start = async (accountId: string) => {
    const url = await ensureCallbackQueue(ctx.aws.sqs(), ctx.env.QUEUE_PREFIX, accountId);
    const stop = new AbortController();
    const done = runConsumer<CallbackEvent>({
      sqs: ctx.aws.sqs(),
      queueUrl: url,
      name: callbackQueueName(accountId),
      visibilitySeconds: CALLBACK_QUEUE.visibilitySeconds,
      concurrency: ctx.env.CONSUMER_CONCURRENCY * 2,
      gate: () => cb.allowance(accountId),
      handler: async (ev) => {
        await cb.handle(await ctx.accounts.get(accountId), ev);
      },
      log: ctx.log,
      metrics: ctx.metrics,
      signal: AbortSignal.any([ctx.signal, stop.signal]),
    });
    running.set(accountId, { stop, done });
    ctx.log.info({ account: accountId }, 'callback queue started');
  };

  while (!ctx.signal.aborted) {
    try {
      const accounts = new Set((await ctx.accounts.listV2()).map((a) => a.id));
      for (const id of accounts) if (!running.has(id)) await start(id);
      for (const [id, r] of running) {
        if (!accounts.has(id)) {
          r.stop.abort();
          running.delete(id);
        }
      }
    } catch (err) {
      ctx.log.error({ err }, 'account refresh failed');
    }
    await sleep(60_000, undefined, { signal: ctx.signal }).catch(() => {});
  }
  await Promise.allSettled([...running.values()].map((r) => r.done));
});
