import { CreateQueueCommand, GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { CALLBACK_QUEUE, callbackQueueName } from '@scm/config';

/**
 * Creates a queue and its <name>-dlq if missing (CreateQueue is idempotent with the same
 * attributes), with long polling, 4-day retention and 14 days in the DLQ. Used by the local
 * bootstrap and by the Callback sender for each account's callback queue, so moving an
 * account to the new system needs no queue set-up.
 */
export async function ensureQueue(
  sqs: SQSClient,
  fullName: string,
  visibilitySeconds: number,
  maxReceives: number,
): Promise<string> {
  const dlq = await sqs.send(
    new CreateQueueCommand({
      QueueName: `${fullName}-dlq`,
      Attributes: { MessageRetentionPeriod: String(14 * 86400) },
    }),
  );
  const { Attributes } = await sqs.send(
    new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'] }),
  );
  const q = await sqs.send(
    new CreateQueueCommand({
      QueueName: fullName,
      Attributes: {
        VisibilityTimeout: String(visibilitySeconds),
        ReceiveMessageWaitTimeSeconds: '20',
        MessageRetentionPeriod: String(4 * 86400),
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: Attributes?.QueueArn,
          maxReceiveCount: maxReceives,
        }),
      },
    }),
  );
  return q.QueueUrl!;
}

export function ensureCallbackQueue(sqs: SQSClient, prefix: string, accountId: string): Promise<string> {
  return ensureQueue(
    sqs,
    `${prefix}${callbackQueueName(accountId)}`,
    CALLBACK_QUEUE.visibilitySeconds,
    CALLBACK_QUEUE.maxReceives,
  );
}
