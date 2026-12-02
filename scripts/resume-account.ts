/**
 * pnpm ops:resume-account <account_id>
 * After an account-level Kaleyra error (low balance, bad key, bad sender) is fixed: clears
 * paused:account and moves today's PAUSED campaigns back to RUNNING. The Pacer picks their
 * chunks up within a second; sending continues from each chunk's cursor.
 */
import { AwsClients, SecretReader, loadEnv, postgresUrl } from '@scm/config';
import { CampaignStatus, istDay } from '@scm/core';
import { createPool } from '@scm/db';
import { createRedis, writeCampaignStates } from '@scm/runtime';

const accountId = process.argv[2];
if (!accountId) throw new Error('Usage: pnpm ops:resume-account <account_id>');

const env = loadEnv();
const pool = createPool(await postgresUrl(env, new SecretReader(new AwsClients(env).secrets())), {
  applicationName: 'resume-account',
  ...(env.PG_SSL_CA ? { sslCaPath: env.PG_SSL_CA } : {}),
});
const redis = createRedis(env.REDIS_URL);
try {
  const reason = await redis.get(`paused:account:${accountId}`);
  await redis.del(`paused:account:${accountId}`);
  const { rows } = await pool.query<{ id: number; status: number }>(
    'UPDATE campaigns SET status = $3 WHERE account_id = $1 AND day = $2 AND status = $4 RETURNING id, status',
    [accountId, istDay(), CampaignStatus.RUNNING, CampaignStatus.PAUSED],
  );
  await writeCampaignStates(redis, rows);
  console.log(`${accountId}: cleared pause (${reason ?? 'none'}), resumed ${rows.length} campaign(s)`);
} finally {
  await pool.end();
  redis.disconnect();
}
