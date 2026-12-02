import { QUEUES } from '@scm/config';
import { runConsumer, runService, sftpTarget } from '@scm/runtime';
import { Poller } from './poller';
import { runTicker } from './ticker';

/**
 * SFTP Poller: schedules polls (ticker) and runs them (poll-requests consumer). Any number
 * of tasks can run; Redis locks keep one poll per account at a time.
 */
await runService('sftp-poller', async (ctx) => {
  const poller = new Poller({
    db: ctx.db,
    redis: ctx.redis,
    objects: ctx.objects,
    sender: ctx.sender,
    alerter: ctx.alerter,
    accounts: ctx.accounts,
    connect: async (acct) => ctx.sftp(await sftpTarget(acct, ctx.secrets, ctx.env)),
    log: ctx.log,
    metrics: ctx.metrics,
  });

  await Promise.all([
    runTicker({
      accounts: ctx.accounts,
      redis: ctx.redis,
      sender: ctx.sender,
      log: ctx.log,
      signal: ctx.signal,
    }),
    runConsumer<{ account_id: string }>({
      sqs: ctx.aws.sqs(),
      queueUrl: await ctx.queues.url(QUEUES.pollRequests.name),
      name: QUEUES.pollRequests.name,
      visibilitySeconds: QUEUES.pollRequests.visibilitySeconds,
      concurrency: ctx.env.CONSUMER_CONCURRENCY,
      handler: async ({ account_id }) => {
        await poller.poll(account_id);
      },
      log: ctx.log,
      metrics: ctx.metrics,
      signal: ctx.signal,
    }),
  ]);
});
