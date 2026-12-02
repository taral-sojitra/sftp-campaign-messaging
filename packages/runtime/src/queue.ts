import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { QueueResolver } from '@scm/config';

export interface QueueSender {
  send(queue: string, body: unknown, delaySeconds?: number): Promise<void>;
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
}
