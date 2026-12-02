import {
  type ForwardedStatus,
  MessageStatus,
  type MessageStatusCode,
  forwardBit,
  formatRef,
  parseRef,
  statusName,
} from '@scm/core';
import { type Database, type DlrEvent, ErrorCatalog, applyDlrBatch, classifyMisses } from '@scm/db';
import { type KaleyraDlr, type NormalizedDlr, normalizeSmsDlr, normalizeWhatsAppDlr } from '@scm/kaleyra';
import type { Logger, Metrics } from '@scm/observability';
import {
  type CallbackEvent,
  type CounterField,
  Counters,
  type QueueSender,
  type Redis,
  queueCallbacks,
} from '@scm/runtime';

/** As queued by the DLR Receiver. */
export interface RawDlr {
  channel: 'sms' | 'whatsapp';
  received_at: string;
  payload: Record<string, unknown>;
  attempt?: number;
}

export interface DlrDeps {
  db: Database;
  redis: Redis;
  sender: QueueSender;
  log: Logger;
  metrics?: Metrics;
}

export interface DlrBatchResult {
  applied: number;
  callbacks: number;
  repeats: number;
  ignored: number;
  orphans: number;
  requeued: number;
}

interface Pending {
  raw: RawDlr;
  channel: 1 | 2;
  dlr: KaleyraDlr;
  event: DlrEvent;
}

const MAX_ATTEMPTS = 5;
const COUNTER: Partial<Record<number, CounterField>> = {
  [MessageStatus.QUEUED]: 'queued',
  [MessageStatus.SUBMITTED]: 'submitted',
  [MessageStatus.SUBMIT_UNKNOWN]: 'unknown',
  [MessageStatus.SENT]: 'sent',
  [MessageStatus.DELIVERED]: 'delivered',
  [MessageStatus.READ]: 'read',
  [MessageStatus.FAILED]: 'failed',
};
const BIT_STATUS: Record<number, ForwardedStatus> = {
  [forwardBit('SENT')]: 'SENT',
  [forwardBit('DELIVERED')]: 'DELIVERED',
  [forwardBit('READ')]: 'READ',
  [forwardBit('FAILED')]: 'FAILED',
};

const keyOf = (e: { key: { day: string; chunkId: number; n: number }; bit: number }) =>
  `${e.key.day}|${e.key.chunkId}|${e.key.n}|${e.bit}`;

/**
 * Processes up to 10 queued callbacks: normalise, find each message by its ref, apply the
 * status by the transition table in one statement, and queue each status once for the
 * client. A status whose forward bit is already set was forwarded before, so it's dropped.
 * Unknown refs and status words are kept in orphan_dlr.
 */
export class DlrProcessor {
  private readonly catalog: ErrorCatalog;
  private readonly counters: Counters;
  private readonly chunkInfo = new Map<
    number,
    { account_id: string; campaign_id: number; campaign_lang_id: number }
  >();

  constructor(private readonly d: DlrDeps) {
    this.catalog = new ErrorCatalog(d.db);
    this.counters = new Counters(d.redis, d.log);
  }

  async process(items: RawDlr[]): Promise<DlrBatchResult> {
    const result: DlrBatchResult = {
      applied: 0,
      callbacks: 0,
      repeats: 0,
      ignored: 0,
      orphans: 0,
      requeued: 0,
    };
    const pending: Pending[] = [];
    const orphanRaws = new Set<RawDlr>();

    for (const raw of items) {
      const receivedAt = new Date(raw.received_at);
      const channel = raw.channel === 'whatsapp' ? 2 : 1;
      const n: NormalizedDlr =
        channel === 2
          ? normalizeWhatsAppDlr(raw.payload, receivedAt)
          : normalizeSmsDlr(raw.payload, receivedAt);
      result.ignored += n.ignored;
      if (n.unknown.length) {
        this.d.log.warn({ channel: raw.channel, statuses: n.unknown }, 'unknown DLR status');
        orphanRaws.add(raw);
      }
      for (const dlr of n.events) {
        const key = parseRef(dlr.ref);
        if (!key) {
          orphanRaws.add(raw);
          continue;
        }
        const code = dlr.code;
        const err = code || dlr.description ? await this.catalog.id(channel, code, dlr.description) : null;
        const status = MessageStatus[dlr.status] as MessageStatusCode;
        pending.push({
          raw,
          channel,
          dlr,
          event: { key, status, bit: forwardBit(dlr.status), at: dlr.at, err },
        });
      }
    }

    const applied = pending.length
      ? await applyDlrBatch(
          this.d.db,
          pending.map((p) => p.event),
        )
      : [];
    result.applied = applied.length;
    const byKey = new Map(pending.map((p) => [keyOf(p.event), p]));
    const hit = new Set(applied.map((r) => keyOf(r)));

    // Statuses that weren't applied: repeats are dropped, unknown messages are orphans,
    // anything else is tried again shortly.
    const missed = pending.filter((p) => !hit.has(keyOf(p.event)));
    if (missed.length) {
      const m = await classifyMisses(
        this.d.db,
        missed.map((p) => p.event),
      );
      result.repeats = m.repeats.length;
      for (const e of m.orphans) orphanRaws.add(byKey.get(keyOf(e))!.raw);
      const retry = new Set(m.retry.map((e) => byKey.get(keyOf(e))!.raw));
      for (const raw of retry) {
        if ((raw.attempt ?? 0) + 1 >= MAX_ATTEMPTS) orphanRaws.add(raw);
        else {
          await this.d.sender.send('dlr-inbound', { ...raw, attempt: (raw.attempt ?? 0) + 1 }, 30);
          result.requeued++;
        }
      }
    }

    if (orphanRaws.size) {
      const list = [...orphanRaws];
      await this.d.db.query(
        `INSERT INTO orphan_dlr (received_at, channel, raw)
         SELECT r, c, p FROM unnest($1::timestamptz[], $2::smallint[], $3::jsonb[]) AS t(r, c, p)`,
        [
          list.map((r) => r.received_at),
          list.map((r) => (r.channel === 'whatsapp' ? 2 : 1)),
          list.map((r) => JSON.stringify(r.payload)),
        ],
      );
      result.orphans = list.length;
    }

    if (applied.length) {
      await this.loadChunks(applied.map((r) => r.key.chunkId));
      const callbacks = new Map<string, CallbackEvent[]>();
      for (const r of applied) {
        const info = this.chunkInfo.get(r.key.chunkId)!;
        const p = byKey.get(keyOf(r))!;
        const list = callbacks.get(info.account_id) ?? [];
        list.push({
          key: formatRef(r.key),
          account_id: info.account_id,
          status: BIT_STATUS[r.bit]!,
          status_at: p.dlr.at.toISOString(),
          attempt: 0,
        });
        callbacks.set(info.account_id, list);
        if (r.before !== r.after) {
          const from = COUNTER[r.before];
          const to = COUNTER[r.after];
          await this.counters.add(info.campaign_id, info.campaign_lang_id, {
            ...(from ? { [from]: -1 } : {}),
            ...(to ? { [to]: 1 } : {}),
          });
        }
      }
      for (const [account, events] of callbacks) {
        await queueCallbacks(this.d.sender, account, events);
        result.callbacks += events.length;
      }
    }

    this.d.metrics?.count('DlrApplied', result.applied);
    if (result.orphans) this.d.metrics?.count('DlrOrphans', result.orphans);
    this.d.log.debug(
      { ...result, events: pending.length, statuses: pending.map((p) => statusName(p.event.status)) },
      'dlr batch',
    );
    return result;
  }

  private async loadChunks(ids: number[]) {
    const missing = [...new Set(ids)].filter((id) => !this.chunkInfo.has(id));
    if (!missing.length) return;
    const { rows } = await this.d.db.query<{
      id: number;
      account_id: string;
      campaign_id: number;
      campaign_lang_id: number;
    }>('SELECT id, account_id, campaign_id, campaign_lang_id FROM chunks WHERE id = ANY($1::int[])', [
      missing,
    ]);
    if (this.chunkInfo.size > 50_000) this.chunkInfo.clear();
    for (const r of rows) this.chunkInfo.set(r.id, r);
  }
}
