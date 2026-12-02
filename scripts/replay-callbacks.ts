/**
 * pnpm ops:replay-callbacks <account_id> <from yyyy-mm-dd> [to yyyy-mm-dd] [STATUS,...]
 * After a client's endpoint is fixed: re-queues the latest status of every message in the
 * range whose callback gave up (flag 16), and clears the flag. Scans those days' rows,
 * which is fine for a rare ops task.
 */
import {
  AwsClients,
  QueueResolver,
  SecretReader,
  callbackQueueName,
  loadEnv,
  postgresUrl,
} from '@scm/config';
import { CALLBACK_FAILED_BIT, FORWARDED_STATUSES, formatRef, now, statusName } from '@scm/core';
import { createPool } from '@scm/db';
import { type CallbackEvent, SqsQueueSender } from '@scm/runtime';

const [accountId, from, to = from, statusArg] = process.argv.slice(2);
if (!accountId || !from)
  throw new Error('Usage: pnpm ops:replay-callbacks <account> <from> [to] [STATUS,...]');
const wanted = new Set(
  (statusArg ?? FORWARDED_STATUSES.join(',')).split(',').map((s) => s.trim().toUpperCase()),
);

const env = loadEnv();
const aws = new AwsClients(env);
const pool = createPool(await postgresUrl(env, new SecretReader(aws.secrets())), {
  applicationName: 'replay-callbacks',
  ...(env.PG_SSL_CA ? { sslCaPath: env.PG_SSL_CA } : {}),
});
const sender = new SqsQueueSender(aws.sqs(), new QueueResolver(aws.sqs(), env.QUEUE_PREFIX));
try {
  const { rows } = await pool.query<{ day: string; chunk_id: number; n: number; status: number }>(
    `UPDATE messages m SET flags = m.flags & ~$4::smallint
     FROM chunks k
     WHERE k.id = m.chunk_id AND k.account_id = $1 AND m.day BETWEEN $2 AND $3 AND m.flags & $4 <> 0
     RETURNING m.day::text AS day, m.chunk_id, m.n, m.status`,
    [accountId, from, to, CALLBACK_FAILED_BIT],
  );
  const at = now().toISOString();
  const events: CallbackEvent[] = rows
    .filter((r) => wanted.has(statusName(r.status)))
    .map((r) => ({
      key: formatRef({ day: r.day, chunkId: r.chunk_id, n: r.n }),
      account_id: accountId,
      status: statusName(r.status) as CallbackEvent['status'],
      status_at: at,
      attempt: 0,
    }));
  await sender.sendBatch(callbackQueueName(accountId), events);
  console.log(
    `${accountId} ${from}..${to}: re-queued ${events.length} callback(s), cleared ${rows.length} flag(s)`,
  );
} finally {
  await pool.end();
}
