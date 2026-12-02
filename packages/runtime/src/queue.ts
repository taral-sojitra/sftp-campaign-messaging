import { SendMessageBatchCommand, SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { QueueResolver } from '@scm/config';

export interface QueueSender {
  send(queue: string, body: unknown, delaySeconds?: number): Promise<void>;
  /** Many bodies, 10 per SQS request. */
  sendBatch(queue: string, bodies: unknown[], delaySeconds?: number): Promise<void>;
}

/** Sends JSON bodies; queue names are without the environment prefix. */
export class SqsQueueSender implements QueueSender {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queues: QueueResolver,
  ) {}

  async send(queue: string, body: unknown, delaySeconds?: number): Promise<void> {
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: await this.queues.url(queue),
        MessageBody: JSON.stringify(body),
        ...(delaySeconds ? { DelaySeconds: delaySeconds } : {}),
      }),
    );
  }

  async sendBatch(queue: string, bodies: unknown[], delaySeconds?: number): Promise<void> {
    const url = await this.queues.url(queue);
    for (let i = 0; i < bodies.length; i += 10) {
      const part = bodies.slice(i, i + 10);
      const res = await this.sqs.send(
        new SendMessageBatchCommand({
          QueueUrl: url,
          Entries: part.map((b, j) => ({
            Id: String(j),
            MessageBody: JSON.stringify(b),
            ...(delaySeconds ? { DelaySeconds: delaySeconds } : {}),
          })),
        }),
      );
      if (res.Failed?.length)
        throw new Error(`SQS batch to ${queue}: ${res.Failed.length} of ${part.length} failed`);
    }
  }
}
