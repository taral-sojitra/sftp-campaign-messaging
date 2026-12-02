import { QUEUES } from '@scm/config';
import { KaleyraClient } from '@scm/kaleyra';
import { runConsumer, runService } from '@scm/runtime';
import { LatencyTracker } from './latency';
import { type SenderDeps, sendChunk } from './sender';

/**
 * Sender: consumes send-sms and send-whatsapp, a few chunks at a time per queue, with one
 * keep-alive connection pool to Kaleyra. Scale by tasks; the Redis token bucket keeps each
 * account at its TPS however many tasks run.
 */
await runService('sender', async (ctx) => {
  const kaleyra = new KaleyraClient({ baseUrl: ctx.env.KALEYRA_BASE_URL });
  const latency = new LatencyTracker();
  const publish = setInterval(() => {
    latency.publish(ctx.redis).catch((err) => ctx.log.warn({ err }, 'latency publish failed'));
  }, 10_000);
  const d: SenderDeps = {
    db: ctx.db,
    redis: ctx.redis,
    sender: ctx.sender,
    alerter: ctx.alerter,
    accounts: ctx.accounts,
    keyring: ctx.keyring,
    secrets: ctx.secrets,
    kaleyra,
    settings: ctx.settings,
    log: ctx.log,
    metrics: ctx.metrics,
    latency,
    signal: ctx.signal,
  };
  const consume = async (q: typeof QUEUES.sendSms | typeof QUEUES.sendWhatsapp) =>
    runConsumer<{ chunk_id: number }>({
      sqs: ctx.aws.sqs(),
      queueUrl: await ctx.queues.url(q.name),
      name: q.name,
      visibilitySeconds: q.visibilitySeconds,
      concurrency: ctx.env.SENDER_CHUNKS,
      handler: async ({ chunk_id }) => {
        await sendChunk(d, chunk_id);
      },
      log: ctx.log,
      metrics: ctx.metrics,
      signal: ctx.signal,
    });
  try {
    await Promise.all([consume(QUEUES.sendSms), consume(QUEUES.sendWhatsapp)]);
  } finally {
    clearInterval(publish);
    await kaleyra.close();
  }
});
