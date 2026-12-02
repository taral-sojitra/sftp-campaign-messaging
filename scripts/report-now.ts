/**
 * pnpm ops:report <campaign_key> | --day yyyy-mm-dd
 * Queues report jobs now instead of waiting for 23:30 IST (or the next day for WhatsApp):
 * to rebuild a report after a fix, or to see one locally. The Report Builder writes it.
 */
import { AwsClients, QueueResolver, SecretReader, loadEnv, postgresUrl } from '@scm/config';
import { istDay } from '@scm/core';
import { createPool } from '@scm/db';
import { SqsQueueSender } from '@scm/runtime';

const args = process.argv.slice(2);
const dayAt = args.indexOf('--day');
const day =
  dayAt >= 0 ? (args[dayAt + 1] === 'today' || !args[dayAt + 1] ? istDay() : args[dayAt + 1]!) : null;
const key = dayAt >= 0 ? null : args[0];
if (!day && !key) throw new Error('Usage: pnpm ops:report <campaign_key> | --day yyyy-mm-dd|today');

const env = loadEnv();
const aws = new AwsClients(env);
const pool = createPool(await postgresUrl(env, new SecretReader(aws.secrets())), {
  applicationName: 'report-now',
  ...(env.PG_SSL_CA ? { sslCaPath: env.PG_SSL_CA } : {}),
});
try {
  const { rows } = await pool.query<{ id: number; campaign_key: string }>(
    `SELECT id, campaign_key FROM campaigns
     WHERE mmsg_sha256 IS NOT NULL AND ($1::date IS NULL OR day = $1) AND ($2::text IS NULL OR campaign_key = $2)
     ORDER BY id`,
    [day, key ?? null],
  );
  const sender = new SqsQueueSender(aws.sqs(), new QueueResolver(aws.sqs(), env.QUEUE_PREFIX));
  await sender.sendBatch(
    'report-jobs',
    rows.map((r) => ({ campaign_id: r.id })),
  );
  for (const r of rows) console.log(`queued report for ${r.campaign_key}`);
  if (!rows.length) console.log('no campaign with an MMSG matched');
} finally {
  await pool.end();
}
