import { callbackQueueName } from '@scm/config';
import type { QueueSender } from './queue';

/**
 * One status to forward to a client's dlr_url. The status is the one that happened, not
 * the message's latest, so a late SENT after DELIVERED still goes out as SENT.
 */
export interface CallbackEvent {
  /** Message key as a ref: yyyymmdd-chunk-n. */
  key: string;
  account_id: string;
  status: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
  status_at: string;
  attempt: number;
}

/** Puts events on the account's own callback queue, 10 per request. */
export async function queueCallbacks(
  sender: QueueSender,
  accountId: string,
  events: CallbackEvent[],
): Promise<void> {
  if (events.length) await sender.sendBatch(callbackQueueName(accountId), events);
}
