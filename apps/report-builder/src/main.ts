import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES } from '@scm/config';
import { RedisLock, runConsumer, runService, sftpTarget } from '@scm/runtime';
import { type ReportDeps, buildReport, sweepReports } from './report';

/** Report Builder: report-jobs, plus the 5-minute sweep that queues due and dirty reports. */
await runService('report-builder', async (ctx) => {
  const d: ReportDeps = {
    db: ctx.db,
    redis: ctx.redis,
    objects: ctx.objects,
    sender: ctx.sender,
    mailer: ctx.mailer,
    accounts: ctx.accounts,
    keyring: ctx.keyring,
    connect: async (acct) => ctx.sftp(await sftpTarget(acct, ctx.secrets, ctx.env)),
    log: ctx.log,
    metrics: ctx.metrics,
  };
  const sweep = async () => {
    while (!ctx.signal.aborted) {
      const lock = await RedisLock.acquire(ctx.redis, 'lock:report-sweep', 4 * 60_000).catch(() => null);
      if (lock) {
        await sweepReports(d).catch((err) => ctx.log.error({ err }, 'report sweep failed'));
        await lock.release();
      }
      await sleep(5 * 60_000, undefined, { signal: ctx.signal }).catch(() => {});
    }
  };
  await Promise.all([
    sweep(),
    runConsumer<{ campaign_id: number }>({
      sqs: ctx.aws.sqs(),
      queueUrl: await ctx.queues.url(QUEUES.reportJobs.name),
      name: QUEUES.reportJobs.name,
      visibilitySeconds: QUEUES.reportJobs.visibilitySeconds,
      concurrency: 2,
      handler: async ({ campaign_id }) => {
        await buildReport(d, campaign_id);
      },
      log: ctx.log,
      metrics: ctx.metrics,
      signal: ctx.signal,
    }),
  ]);
});
