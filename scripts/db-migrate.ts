/**
 * pnpm db:migrate: applies pending migrations and makes sure the next 7 days have message
 * partitions. Runs the same way locally (PG_URL) and in AWS as a one-off ECS task
 * (PG_SECRET_ARN), so schema changes ship with the code.
 */
import { AwsClients, SecretReader, loadEnv, postgresUrl } from '@scm/config';
import { istDay } from '@scm/core';
import { createPool, ensurePartitions, fromPg, migrate } from '@scm/db';

const env = loadEnv();
const secrets = new SecretReader(new AwsClients(env).secrets());
const pool = createPool(await postgresUrl(env, secrets), {
  applicationName: 'db-migrate',
  sslCaPath: env.PG_SSL_CA,
});
const client = await pool.connect();
try {
  const db = fromPg(client);
  const applied = await migrate(db, (m) => console.log(m));
  const created = await ensurePartitions(db, istDay(), 7);
  console.log(`migrations applied: ${applied.length}, partitions created: ${created}`);
} finally {
  client.release();
  await pool.end();
}
