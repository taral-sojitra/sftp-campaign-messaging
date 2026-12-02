import { type MessageKey, type MessageStatusCode } from '@scm/core';
import type { Db } from './sql';

export interface DlrEvent {
  key: MessageKey;
  status: MessageStatusCode;
  /** Forward bit for this status (ForwardBit in @scm/core) */
  bit: number;
  at: Date;
  /** error_catalog id, or null */
  err: number | null;
}

export interface DlrResult {
  key: MessageKey;
  before: number;
  after: number;
  bit: number;
}

/**
 * Applies up to N events in one statement. For each message: the status changes only if
 * the transition is allowed (msg_can_apply), done_at and err change only with it, and the
 * event's forward bit is set. A row comes back only when this status hadn't been forwarded
 * yet, which is when the client gets a callback. Rows are locked in key order, so two
 * batches can't deadlock. Keys must be unique within a call (see dlrRounds).
 */
export const APPLY_DLR_BATCH = /* sql */ `
WITH ev AS (
  SELECT *
  FROM unnest($1::date[], $2::int[], $3::smallint[], $4::smallint[], $5::smallint[], $6::timestamptz[], $7::smallint[])
       AS e(day, chunk_id, n, new_status, bit, at, err)
),
old AS (
  SELECT m.day, m.chunk_id, m.n, m.status
  FROM messages m
  JOIN ev ON ev.day = m.day AND ev.chunk_id = m.chunk_id AND ev.n = m.n
  ORDER BY m.day, m.chunk_id, m.n
  FOR UPDATE OF m
)
UPDATE messages m
SET status  = CASE WHEN msg_can_apply(ev.new_status, m.status) THEN ev.new_status ELSE m.status END,
    done_at = CASE WHEN msg_can_apply(ev.new_status, m.status) THEN ev.at ELSE m.done_at END,
    err     = CASE WHEN msg_can_apply(ev.new_status, m.status) THEN COALESCE(ev.err, m.err) ELSE m.err END,
    flags   = m.flags | ev.bit
FROM ev
JOIN old ON old.day = ev.day AND old.chunk_id = ev.chunk_id AND old.n = ev.n
WHERE m.day = ev.day AND m.chunk_id = ev.chunk_id AND m.n = ev.n
  AND m.flags & ev.bit = 0
RETURNING m.day::text AS day, m.chunk_id, m.n, old.status AS before, m.status AS after, ev.bit
`;

const keyOf = (k: MessageKey) => `${k.day}|${k.chunkId}|${k.n}`;

/**
 * One statement can't update the same row twice, so events are split into rounds: each
 * round holds at most one event per message, in status order (sent before delivered).
 */
export function dlrRounds(events: DlrEvent[]): DlrEvent[][] {
  const byKey = new Map<string, DlrEvent[]>();
  for (const e of events) {
    const list = byKey.get(keyOf(e.key)) ?? [];
    list.push(e);
    byKey.set(keyOf(e.key), list);
  }
  const rounds: DlrEvent[][] = [];
  for (const list of byKey.values()) {
    list.sort((a, b) => a.status - b.status);
    list.forEach((e, i) => (rounds[i] ??= []).push(e));
  }
  return rounds;
}

export async function applyDlrBatch(db: Db, events: DlrEvent[]): Promise<DlrResult[]> {
  const results: DlrResult[] = [];
  for (const round of dlrRounds(events)) {
    const { rows } = await db.query<{
      day: string;
      chunk_id: number;
      n: number;
      before: number;
      after: number;
      bit: number;
    }>(APPLY_DLR_BATCH, [
      round.map((e) => e.key.day),
      round.map((e) => e.key.chunkId),
      round.map((e) => e.key.n),
      round.map((e) => e.status),
      round.map((e) => e.bit),
      round.map((e) => e.at.toISOString()),
      round.map((e) => e.err),
    ]);
    for (const r of rows) {
      results.push({
        key: { day: r.day, chunkId: r.chunk_id, n: r.n },
        before: r.before,
        after: r.after,
        bit: r.bit,
      });
    }
  }
  return results;
}

/**
 * For events that returned no row: which ones already had their bit set (repeats, drop
 * them) and which messages don't exist (orphans). Anything else should be re-queued.
 */
export async function classifyMisses(
  db: Db,
  events: DlrEvent[],
): Promise<{ repeats: DlrEvent[]; orphans: DlrEvent[]; retry: DlrEvent[] }> {
  if (events.length === 0) return { repeats: [], orphans: [], retry: [] };
  const { rows } = await db.query<{ day: string; chunk_id: number; n: number; flags: number }>(
    `SELECT m.day::text AS day, m.chunk_id, m.n, m.flags
     FROM messages m
     JOIN unnest($1::date[], $2::int[], $3::smallint[]) AS e(day, chunk_id, n)
       ON e.day = m.day AND e.chunk_id = m.chunk_id AND e.n = m.n`,
    [events.map((e) => e.key.day), events.map((e) => e.key.chunkId), events.map((e) => e.key.n)],
  );
  const flags = new Map(rows.map((r) => [keyOf({ day: r.day, chunkId: r.chunk_id, n: r.n }), r.flags]));
  const out = { repeats: [] as DlrEvent[], orphans: [] as DlrEvent[], retry: [] as DlrEvent[] };
  for (const e of events) {
    const f = flags.get(keyOf(e.key));
    if (f === undefined) out.orphans.push(e);
    else if (f & e.bit) out.repeats.push(e);
    else out.retry.push(e);
  }
  return out;
}
