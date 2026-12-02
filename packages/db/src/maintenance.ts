import type { Db } from './sql';

/** Creates the next days' partitions (7 ahead by default). Safe to run again. */
export async function ensurePartitions(db: Db, fromDay: string, days = 7): Promise<number> {
  const { rows } = await db.query<{ n: number }>('SELECT ensure_message_partitions($1::date, $2::int) AS n', [
    fromDay,
    days,
  ]);
  return Number(rows[0]?.n ?? 0);
}

/** First day kept: anything before this is dropped or deleted. */
export function retentionCutoff(today: string, months: number): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString().slice(0, 10);
}

/**
 * Nightly job: drop message partitions older than the retention period, then delete the
 * small tables' rows for the same days, children first.
 */
export async function runRetention(db: Db, today: string, months = 6): Promise<{ partitions: number }> {
  const before = retentionCutoff(today, months);
  const { rows } = await db.query<{ n: number }>('SELECT drop_message_partitions($1::date) AS n', [before]);
  await db.query(
    `DELETE FROM rejected_rows WHERE campaign_lang_id IN (
       SELECT cl.id FROM campaign_languages cl JOIN campaigns c ON c.id = cl.campaign_id WHERE c.day < $1::date)`,
    [before],
  );
  await db.query('DELETE FROM chunks WHERE day < $1::date', [before]);
  await db.query(
    'DELETE FROM campaign_languages WHERE campaign_id IN (SELECT id FROM campaigns WHERE day < $1::date)',
    [before],
  );
  await db.query('DELETE FROM campaigns WHERE day < $1::date', [before]);
  await db.query('DELETE FROM files WHERE day < $1::date', [before]);
  await db.query('DELETE FROM audit_log WHERE at < $1::date', [before]);
  await db.query('DELETE FROM orphan_dlr WHERE received_at < $1::date', [before]);
  return { partitions: Number(rows[0]?.n ?? 0) };
}
