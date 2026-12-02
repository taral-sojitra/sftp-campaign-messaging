import { QUEUES } from '@scm/config';
import { runConsumer, runService, sftpTarget } from '@scm/runtime';
import type { ProcessorDeps } from './deps';
import { runMaintenanceLoop } from './maintenance';
import { handleFileEvent } from './pairing';
import { splitLanguage } from './split';

/**
 * File Processor: file-events (validate and pair MMSG/MDN), split-jobs (one language's MDN
 * into chunks of encrypted messages), and the 5-minute maintenance loop. Scale by tasks;
 * every handler is safe to run twice.
 */
await runService('file-processor', async (ctx) => {
  const d: ProcessorDeps = {
    db: ctx.db,
    redis: ctx.redis,
    objects: ctx.objects,
    sender: ctx.sender,
    alerter: ctx.alerter,
    accounts: ctx.accounts,
    connect: async (acct) => ctx.sftp(await sftpTarget(acct, ctx.secrets, ctx.env)),
    keyring: ctx.keyring,
    settings: ctx.settings,
    log: ctx.log,
    metrics: ctx.metrics,
  };
  const common = {
    sqs: ctx.aws.sqs(),
    concurrency: ctx.env.CONSUMER_CONCURRENCY,
    log: ctx.log,
    metrics: ctx.metrics,
    signal: ctx.signal,
  };

  await Promise.all([
    runConsumer<{ file_id: number }>({
      ...common,
      queueUrl: await ctx.queues.url(QUEUES.fileEvents.name),
      name: QUEUES.fileEvents.name,
      visibilitySeconds: QUEUES.fileEvents.visibilitySeconds,
      handler: ({ file_id }) => handleFileEvent(d, file_id),
    }),
    runConsumer<{ campaign_lang_id: number }>({
      ...common,
      queueUrl: await ctx.queues.url(QUEUES.splitJobs.name),
      name: QUEUES.splitJobs.name,
      visibilitySeconds: QUEUES.splitJobs.visibilitySeconds,
      handler: async ({ campaign_lang_id }) => {
        await splitLanguage(d, campaign_lang_id);
      },
    }),
    runMaintenanceLoop(d, ctx.signal),
  ]);
});
