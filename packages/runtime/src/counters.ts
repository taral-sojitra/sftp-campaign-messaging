import type { Logger } from '@scm/observability';
import type { Redis } from './redis';

/** Fields of the live counters hash, one per campaign language. */
export type CounterField =
  | 'total'
  | 'queued'
  | 'rejected'
  | 'submitted'
  | 'unknown'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'stop';

/**
 * Live counters for the UI, in ctr:<campaign>:<language id>. Each writer moves the
 * counters for its own transitions. They are best effort: reports always recount exactly
 * from PostgreSQL, so a lost increment only makes the live view a little off.
 */
export class Counters {
  constructor(
    private readonly redis: Redis,
    private readonly log?: Logger,
  ) {}

  async add(
    campaignId: number,
    langId: number,
    changes: Partial<Record<CounterField, number>>,
  ): Promise<void> {
    const entries = Object.entries(changes).filter(([, v]) => v);
    if (!entries.length) return;
    const k = `ctr:${campaignId}:${langId}`;
    try {
      const pipe = this.redis.pipeline();
      for (const [field, by] of entries) pipe.hincrby(k, field, by!);
      pipe.expire(k, 3 * 86_400);
      await pipe.exec();
    } catch (err) {
      this.log?.warn({ err, campaign: campaignId }, 'counter update failed');
    }
  }
}
