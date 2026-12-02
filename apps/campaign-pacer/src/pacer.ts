import { type AccountConfig, accountTps } from '@scm/config';
import {
  AuditAction,
  CampaignStatus,
  ChunkStatus,
  ForwardBit,
  MessageStatus,
  formatRef,
  inSendWindow,
  istDay,
  istNow,
  now,
  windowEnd,
  windowStart,
} from '@scm/core';
import { type Database, ErrorCatalog, markCampaignsDone } from '@scm/db';
import type { Logger, Metrics } from '@scm/observability';
import {
  type CallbackEvent,
  Counters,
  type QueueSender,
  type Redis,
  queueCallbacks,
  writeCampaignStates,
} from '@scm/runtime';

export interface PacerDeps {
  db: Database;
  redis: Redis;
  sender: QueueSender;
  accounts: { get(id: string): Promise<AccountConfig> };
  log: Logger;
  metrics?: Metrics;
}

/** Seconds per batch of 10 calls per channel (lat:p50:<channel>, from Senders); 0.3 s until known. */
const DEFAULT_LATENCY_S = 0.3;
/** Headroom over the computed chunks in flight: the token bucket caps the rate anyway. */
const BUDGET_HEADROOM = 1.25;
/** Calls in flight per chunk in a Sender. */
const CALLS_PER_CHUNK = 10;
/** An ENQUEUED chunk that no Sender claims in this time goes back to PENDING. */
const CLAIM_DEADLINE_MS = 5 * 60_000;
const WINDOW_CLOSED = { code: 'K-WINDOW', description: 'Send window closed at 9 PM' };

type OpenCampaign = { id: number; account_id: string; channel: number; day: string };

export const queueForChannel = (channel: number) => (channel === 2 ? 'send-whatsapp' : 'send-sms');

/**
 * The Campaign Pacer. One task at a time (lock:pacer) ticks every second and keeps each
 * account at a few chunks in flight, enough to reach its TPS; the Senders' token bucket
 * sets the exact rate. It also mirrors campaign states to Redis, returns stuck chunks,
 * marks finished campaigns DONE, and closes the send window at 8:59:30 PM.
 */
export class Pacer {
  private last = { states: 0, sweep: 0, close: 0 };
  private openedDay: string | null = null;
  private readonly catalog: ErrorCatalog;
  private readonly counters: Counters;

  constructor(private readonly d: PacerDeps) {
    this.catalog = new ErrorCatalog(d.db);
    this.counters = new Counters(d.redis, d.log);
  }

  async tick(): Promise<void> {
    const at = istNow();
    const ms = at.toMillis();
    if (ms - this.last.states >= 5_000) {
      this.last.states = ms;
      await this.syncStates();
    }
    if (ms - this.last.sweep >= 60_000) {
      this.last.sweep = ms;
      await this.sweep();
    }
    if (!inSendWindow(at)) {
      if (ms - this.last.close >= 30_000) {
        this.last.close = ms;
        await this.closeWindow();
      }
      return;
    }
    const today = istDay(at);
    if (this.openedDay !== today) {
      await this.closeStale();
      this.openedDay = today;
    }
    await this.dispatch();
  }

  /**
   * state:campaign:<id> for every unfinished campaign of today and yesterday, and for any
   * RUNNING or PAUSED one (an earlier day's campaign a client resumed).
   */
  async syncStates(): Promise<void> {
    const since = istNow().minus({ days: 1 }).toISODate();
    const { rows } = await this.d.db.query<{ id: number; status: number }>(
      `SELECT id, status FROM campaigns
       WHERE (day >= $1 AND status IN ($2, $3)) OR status IN ($4, $5)`,
      [since, CampaignStatus.WAITING, CampaignStatus.STOPPED, CampaignStatus.RUNNING, CampaignStatus.PAUSED],
    );
    await writeCampaignStates(this.d.redis, rows);
  }

  /**
   * Queues PENDING chunks of RUNNING campaigns, up to each account's chunk budget. A
   * campaign from an earlier day is RUNNING only if a client resumed it today (see
   * stopStale), so its chunks are sent too.
   */
  async dispatch(): Promise<number> {
    const { rows: accounts } = await this.d.db.query<{
      account_id: string;
      in_flight: number;
      pending: number;
    }>(
      `SELECT k.account_id,
              count(*) FILTER (WHERE k.status IN ($1, $2))::int AS in_flight,
              count(*) FILTER (WHERE k.status = $3 AND c.status = $4)::int AS pending
       FROM chunks k JOIN campaigns c ON c.id = k.campaign_id
       WHERE k.status < $5
       GROUP BY k.account_id`,
      [
        ChunkStatus.ENQUEUED,
        ChunkStatus.SENDING,
        ChunkStatus.PENDING,
        CampaignStatus.RUNNING,
        ChunkStatus.DONE,
      ],
    );
    let queued = 0;
    // Shuffle so no account is always served first.
    for (const a of accounts.sort(() => Math.random() - 0.5)) {
      if (!a.pending) continue;
      if (await this.d.redis.exists(`paused:account:${a.account_id}`)) continue;
      const acct = await this.d.accounts.get(a.account_id);
      const channel = acct.channel === 'WhatsApp' ? 2 : 1;
      const latency = Number((await this.d.redis.get(`lat:p50:${channel}`)) ?? DEFAULT_LATENCY_S);
      const budget = Math.ceil((accountTps(acct) * latency * BUDGET_HEADROOM) / CALLS_PER_CHUNK) + 1;
      const free = budget - a.in_flight;
      if (free <= 0) continue;

      // Round-robin across the account's campaigns: each one's next chunk, then the next.
      const { rows: next } = await this.d.db.query<{ id: number }>(
        `SELECT id FROM (
           SELECT k.id, k.campaign_id,
                  row_number() OVER (PARTITION BY k.campaign_id ORDER BY k.campaign_lang_id, k.seq) AS rn
           FROM chunks k JOIN campaigns c ON c.id = k.campaign_id AND c.status = $2
           WHERE k.account_id = $1 AND k.status = $3
         ) t ORDER BY rn, campaign_id LIMIT $4`,
        [a.account_id, CampaignStatus.RUNNING, ChunkStatus.PENDING, free],
      );
      for (const { id } of next) {
        const claimed = await this.d.db.query(
          'UPDATE chunks SET status = $2, lease_until = $3 WHERE id = $1 AND status = $4 RETURNING id',
          [id, ChunkStatus.ENQUEUED, new Date(now().getTime() + CLAIM_DEADLINE_MS), ChunkStatus.PENDING],
        );
        if (!claimed.rows.length) continue;
        try {
          await this.d.sender.send(queueForChannel(channel), { chunk_id: id });
          queued++;
        } catch (err) {
          this.d.log.error({ err, chunk: id }, 'chunk enqueue failed');
          await this.d.db.query(
            'UPDATE chunks SET status = $2, lease_until = NULL WHERE id = $1 AND status = $3',
            [id, ChunkStatus.PENDING, ChunkStatus.ENQUEUED],
          );
        }
      }
    }
    if (queued) this.d.metrics?.count('ChunksQueued', queued);
    return queued;
  }

  /**
   * Every minute: chunks whose claim deadline or Sender lease ran out go back to PENDING
   * (or follow their campaign if it was stopped, rejected or closed meanwhile), and RUNNING
   * campaigns with nothing left to send become DONE.
   */
  async sweep(): Promise<{ returned: number; done: number[] }> {
    const { rows } = await this.d.db.query<{ id: number }>(
      `UPDATE chunks k SET lease_until = NULL,
         status = CASE c.status WHEN $3 THEN $4::smallint WHEN $5 THEN $6::smallint WHEN $7 THEN $8::smallint ELSE $9::smallint END
       FROM campaigns c
       WHERE c.id = k.campaign_id AND k.status IN ($1, $2) AND k.lease_until < $10
       RETURNING k.id`,
      [
        ChunkStatus.ENQUEUED,
        ChunkStatus.SENDING,
        CampaignStatus.STOPPED,
        ChunkStatus.STOPPED,
        CampaignStatus.REJECTED,
        ChunkStatus.REJECTED,
        CampaignStatus.DONE,
        ChunkStatus.DONE,
        ChunkStatus.PENDING,
        now(),
      ],
    );
    if (rows.length) this.d.log.warn({ chunks: rows.map((r) => r.id) }, 'stuck chunks returned');
    const done = await markCampaignsDone(this.d.db);
    if (done.length) this.d.log.info({ campaigns: done }, 'campaigns done');
    return { returned: rows.length, done };
  }

  /**
   * Outside the window: close every RUNNING or PAUSED campaign of an earlier day, or of
   * today once 8:59:30 PM has passed. window_close_action STOP keeps unsent rows (they
   * report as STOP and can be resumed); FAIL fails them with a callback each.
   */
  async closeWindow(): Promise<number> {
    const at = istNow();
    const today = istDay(at);
    const afterClose = at >= windowEnd(at);
    const { rows } = await this.d.db.query<OpenCampaign>(
      `SELECT id, account_id, channel, day::text AS day FROM campaigns
       WHERE status IN ($1, $2) AND (day < $3 OR (day = $3 AND $4))`,
      [CampaignStatus.RUNNING, CampaignStatus.PAUSED, today, afterClose],
    );
    for (const c of rows) await this.close(c);
    if (rows.length) this.d.log.info({ campaigns: rows.map((c) => c.id) }, 'send window closed');
    return rows.length;
  }

  /**
   * First tick inside the window each day. An earlier day's campaign still RUNNING or
   * PAUSED here was missed by closeWindow (the Pacer was down at 9 PM), unless a client
   * resumed it today: the audit log says which. Close the missed ones so they never
   * restart on their own.
   */
  async closeStale(): Promise<number> {
    const at = istNow();
    const { rows } = await this.d.db.query<OpenCampaign>(
      `SELECT c.id, c.account_id, c.channel, c.day::text AS day FROM campaigns c
       WHERE c.status IN ($1, $2) AND c.day < $3
         AND NOT EXISTS (
           SELECT 1 FROM audit_log a WHERE a.campaign_id = c.id AND a.action = $4 AND a.at >= $5)`,
      [
        CampaignStatus.RUNNING,
        CampaignStatus.PAUSED,
        istDay(at),
        AuditAction.RESUME,
        windowStart(at).toJSDate(),
      ],
    );
    for (const c of rows) await this.close(c);
    if (rows.length) this.d.log.warn({ campaigns: rows.map((c) => c.id) }, 'stale campaigns closed');
    return rows.length;
  }

  private async close(c: OpenCampaign) {
    const acct = await this.d.accounts.get(c.account_id);
    if (acct.v2.window_close_action === 'FAIL') await this.failUnsent(c);
    else await this.stop(c.id);
  }

  private async stop(campaignId: number) {
    await this.d.db.tx(async (tx) => {
      const { rows } = await tx.query(
        `UPDATE campaigns SET status = $2, report_dirty = (report_written_at IS NOT NULL)
         WHERE id = $1 AND status IN ($3, $4) RETURNING id`,
        [campaignId, CampaignStatus.STOPPED, CampaignStatus.RUNNING, CampaignStatus.PAUSED],
      );
      if (!rows.length) return;
      // SENDING chunks stop themselves: their Sender checks the window before every batch.
      await tx.query(
        'UPDATE chunks SET status = $2, lease_until = NULL WHERE campaign_id = $1 AND status IN ($3, $4)',
        [campaignId, ChunkStatus.STOPPED, ChunkStatus.PENDING, ChunkStatus.ENQUEUED],
      );
    });
    await writeCampaignStates(this.d.redis, [{ id: campaignId, status: CampaignStatus.STOPPED }]);
  }

  /** FAIL: campaign and chunks DONE; unsent rows FAILED with the FAILED bit set, callbacks queued. */
  private async failUnsent(c: OpenCampaign) {
    const err = await this.catalog.id(c.channel, WINDOW_CLOSED.code, WINDOW_CLOSED.description);
    const at = now();
    const { rows: chunks } = await this.d.db.query<{ id: number; campaign_lang_id: number; cursor: number }>(
      `UPDATE chunks SET status = $2, lease_until = NULL WHERE campaign_id = $1 AND status NOT IN ($2, $3)
       RETURNING id, campaign_lang_id, cursor`,
      [c.id, ChunkStatus.DONE, ChunkStatus.REJECTED],
    );
    let failed = 0;
    for (const k of chunks) {
      // Rows up to the cursor may already be at Kaleyra: unknown, never failed or resent.
      const unknown = await this.d.db.query(
        'UPDATE messages SET status = $4 WHERE day = $1 AND chunk_id = $2 AND n <= $3 AND status = $5 RETURNING n',
        [c.day, k.id, k.cursor, MessageStatus.SUBMIT_UNKNOWN, MessageStatus.QUEUED],
      );
      const { rows } = await this.d.db.query<{ n: number }>(
        `UPDATE messages SET status = $4, err = $5, done_at = $6, flags = flags | $7
         WHERE day = $1 AND chunk_id = $2 AND n > $3 AND status = $8
         RETURNING n`,
        [c.day, k.id, k.cursor, MessageStatus.FAILED, err, at, ForwardBit.FAILED, MessageStatus.QUEUED],
      );
      const events: CallbackEvent[] = rows.map((r) => ({
        key: formatRef({ day: c.day, chunkId: k.id, n: r.n }),
        account_id: c.account_id,
        status: 'FAILED',
        status_at: at.toISOString(),
        attempt: 0,
      }));
      await queueCallbacks(this.d.sender, c.account_id, events);
      await this.counters.add(c.id, k.campaign_lang_id, {
        queued: -(unknown.rows.length + rows.length),
        unknown: unknown.rows.length,
        failed: rows.length,
      });
      failed += rows.length;
    }
    await this.d.db.query(
      `UPDATE campaigns SET status = $2, report_dirty = (report_written_at IS NOT NULL)
       WHERE id = $1 AND status IN ($3, $4)`,
      [c.id, CampaignStatus.DONE, CampaignStatus.RUNNING, CampaignStatus.PAUSED],
    );
    await writeCampaignStates(this.d.redis, [{ id: c.id, status: CampaignStatus.DONE }]);
    this.d.log.info({ campaign: c.id, failed }, 'window closed: unsent rows failed');
  }
}
