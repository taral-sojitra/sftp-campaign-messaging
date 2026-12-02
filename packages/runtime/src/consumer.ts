import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { Logger, Metrics } from '@scm/observability';

export interface ConsumerOptions<T> {
  sqs: SQSClient;
  queueUrl: string;
  /** For logs and metrics. */
  name: string;
  handler: (body: T, meta: { receiveCount: number; messageId: string }) => Promise<void>;
  /** Messages worked on at once. */
  concurrency: number;
  /** The queue's visibility timeout; long jobs extend it every half period. */
  visibilitySeconds: number;
  log: Logger;
  metrics?: Metrics;
  signal: AbortSignal;
}

/** Seconds before a failed message is tried again, by attempt. */
const RETRY_DELAYS = [10, 60, 300];

/**
 * Long-polls one SQS queue and runs the handler with bounded concurrency. A message is
 * deleted only after its handler succeeds; a failure makes it visible again after a short
 * delay, and after the queue's maxReceiveCount it moves to the dead-letter queue. On
 * shutdown (signal) it stops receiving and waits for messages in progress.
 */
export async function runConsumer<T>(opts: ConsumerOptions<T>): Promise<void> {
  const { sqs, queueUrl, log, signal } = opts;
  const inFlight = new Set<Promise<void>>();

  const work = async (msg: Message) => {
    const receiveCount = Number(msg.Attributes?.ApproximateReceiveCount ?? '1');
    const started = Date.now();
    const heartbeat = setInterval(
      () => {
        sqs
          .send(
            new ChangeMessageVisibilityCommand({
              QueueUrl: queueUrl,
              ReceiptHandle: msg.ReceiptHandle,
              VisibilityTimeout: opts.visibilitySeconds,
            }),
          )
          .catch((err) => log.warn({ err, queue: opts.name }, 'visibility extension failed'));
      },
      (opts.visibilitySeconds * 1000) / 2,
    );
    try {
      await opts.handler(JSON.parse(msg.Body ?? 'null') as T, {
        receiveCount,
        messageId: msg.MessageId ?? '',
      });
      clearInterval(heartbeat);
      await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: msg.ReceiptHandle }));
      opts.metrics?.count('MessagesHandled', 1, { queue: opts.name });
      opts.metrics?.timing('HandleTime', Date.now() - started, { queue: opts.name });
    } catch (err) {
      clearInterval(heartbeat);
      opts.metrics?.count('MessagesFailed', 1, { queue: opts.name });
      log.error({ err, queue: opts.name, messageId: msg.MessageId, receiveCount }, 'message failed');
      const delay = RETRY_DELAYS[Math.min(receiveCount, RETRY_DELAYS.length) - 1]!;
      await sqs
        .send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: queueUrl,
            ReceiptHandle: msg.ReceiptHandle,
            VisibilityTimeout: Math.min(delay, opts.visibilitySeconds),
          }),
        )
        .catch(() => {});
    }
  };

  while (!signal.aborted) {
    if (inFlight.size >= opts.concurrency) {
      await Promise.race(inFlight);
      continue;
    }
    let messages: Message[] = [];
    try {
      const res = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: Math.min(10, opts.concurrency - inFlight.size),
          WaitTimeSeconds: 20,
          MessageSystemAttributeNames: ['ApproximateReceiveCount'],
        }),
        { abortSignal: signal },
      );
      messages = res.Messages ?? [];
    } catch (err) {
      if (signal.aborted) break;
      log.error({ err, queue: opts.name }, 'receive failed');
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    for (const msg of messages) {
      const p = work(msg).finally(() => inFlight.delete(p));
      inFlight.add(p);
    }
  }
  await Promise.allSettled(inFlight);
}
