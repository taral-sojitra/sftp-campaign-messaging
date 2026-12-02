import type { Redis } from '@scm/runtime';

/**
 * How long one batch of 10 calls takes per channel, from claiming the rows to saving the
 * results (Kaleyra's latency for the slowest of the 10, plus the database and Redis round
 * trips), without time spent waiting for the token bucket. Every 10 s each Sender writes the
 * median to lat:p50:<channel> (seconds), which the Pacer uses to size chunks in flight. The
 * per-call latency alone undercounts: the 2026-12 load test reached 80% of the TPS with it.
 */
export class LatencyTracker {
  private samples = new Map<number, number[]>();

  record(channel: number, ms: number): void {
    const list = this.samples.get(channel) ?? [];
    list.push(ms);
    if (list.length > 2000) list.shift();
    this.samples.set(channel, list);
  }

  async publish(redis: Redis): Promise<void> {
    for (const [channel, list] of this.samples) {
      if (!list.length) continue;
      const sorted = [...list].sort((a, b) => a - b);
      const p50 = sorted[Math.floor(sorted.length / 2)]! / 1000;
      await redis.set(`lat:p50:${channel}`, p50.toFixed(3), 'EX', 120);
    }
    this.samples.clear();
  }
}
