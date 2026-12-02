import { QUEUES } from '@scm/config';
import { runBatchConsumer, runService } from '@scm/runtime';
import { DlrProcessor, type RawDlr } from './processor';

/** DLR Processor: dlr-inbound in batches of 10, one statement per batch. */
await runService('dlr-processor', async (ctx) => {
  const processor = new DlrProcessor({
    db: ctx.db,
    redis: ctx.redis,
    sender: ctx.sender,
    log: ctx.log,
    metrics: ctx.metrics,
  });
  await runBatchConsumer<RawDlr>({
    sqs: ctx.aws.sqs(),
    queueUrl: await ctx.queues.url(QUEUES.dlrInbound.name),
    name: QUEUES.dlrInbound.name,
    visibilitySeconds: QUEUES.dlrInbound.visibilitySeconds,
    concurrency: ctx.env.CONSUMER_CONCURRENCY,
    handler: async (batch) => {
      await processor.process(batch.map((b) => b.body));
    },
    log: ctx.log,
    metrics: ctx.metrics,
    signal: ctx.signal,
  });
});
