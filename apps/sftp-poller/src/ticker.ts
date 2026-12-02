import { setTimeout as sleep } from 'node:timers/promises';
import type { AccountConfig } from '@scm/config';
import { isAfterClaimDeadline } from '@scm/core';
import type { Logger } from '@scm/observability';
import type { QueueSender, Redis } from '@scm/runtime';

export interface TickerDeps {
  accounts: { listV2(): Promise<AccountConfig[]> };
  redis: Redis;
  sender: QueueSender;
  log: Logger;
  signal: AbortSignal;
}

const LATE_SWEEP_MS = 15 * 60_000;
const ACCOUNTS_TTL_MS = 60_000;

/**
 * The poll schedule. Every few seconds, for each account picked up by the new system, a
 * Redis key poll:due:<account> that lives for one poll interval decides whether a poll is
 * due; SET NX makes exactly one poller task send the request, however many are running.
 * This replaces one EventBridge schedule per account: nothing to create or delete when
 * accounts move over, and it runs the same on Floci and AWS. After the claim deadline
 * (8:45 PM) polls slow to every 15 minutes, which only report late files.
 */
export async function runTicker(d: TickerDeps, everyMs = 5_000): Promise<void> {
  let accounts: AccountConfig[] = [];
  let loadedAt = 0;
  while (!d.signal.aborted) {
    try {
      if (Date.now() - loadedAt > ACCOUNTS_TTL_MS) {
        accounts = await d.accounts.listV2();
        loadedAt = Date.now();
      }
      await tick(d, accounts);
    } catch (err) {
      d.log.error({ err }, 'ticker failed');
    }
    await sleep(everyMs, undefined, { signal: d.signal }).catch(() => {});
  }
}

export async function tick(
  d: Pick<TickerDeps, 'redis' | 'sender'>,
  accounts: AccountConfig[],
): Promise<string[]> {
  const late = isAfterClaimDeadline();
  const sent: string[] = [];
  for (const acct of accounts) {
    const interval = late ? LATE_SWEEP_MS : acct.pollIntervalMs;
    if ((await d.redis.set(`poll:due:${acct.id}`, '1', 'PX', interval, 'NX')) === 'OK') {
      await d.sender.send('poll-requests', { account_id: acct.id });
      sent.push(acct.id);
    }
  }
  return sent;
}
