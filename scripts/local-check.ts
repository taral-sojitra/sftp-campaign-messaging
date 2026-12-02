/**
 * pnpm local:check [--expect N] [--wait SECONDS]
 * Prints today's pickup state from PostgreSQL. With --expect, waits until at least N of
 * today's campaigns are RUNNING with every file accepted, and exits 1 if that doesn't
 * happen in time (CI uses it after dropping the samples).
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { AwsClients, SecretReader, loadEnv, postgresUrl } from '@scm/config';
import { CampaignStatus, istDay } from '@scm/core';
import { createPool } from '@scm/db';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const expect = Number(arg('expect') ?? 0);
const waitSeconds = Number(arg('wait') ?? 0);

const env = loadEnv();
const pool = createPool(await postgresUrl(env, new SecretReader(new AwsClients(env).secrets())), {
  applicationName: 'local-check',
});
const day = istDay();

interface Row {
  campaign_key: string;
  campaign_status: number;
  language: string;
  language_status: number;
  rows_total: number | null;
  rows_rejected: number | null;
  messages: number;
}

async function snapshot() {
  const files = await pool.query<{ name: string; status: number; error_code: number | null }>(
    'SELECT name, status, error_code FROM files WHERE day = $1 ORDER BY id',
    [day],
  );
  const campaigns = await pool.query<Row>(
    `SELECT c.campaign_key, c.status AS campaign_status, l.language, l.status AS language_status,
            l.rows_total, l.rows_rejected,
            (SELECT count(*)::int FROM messages m JOIN chunks k ON k.id = m.chunk_id AND k.day = m.day
              WHERE m.day = c.day AND k.campaign_lang_id = l.id) AS messages
     FROM campaigns c JOIN campaign_languages l ON l.campaign_id = c.id
     WHERE c.day = $1 ORDER BY c.id, l.id`,
    [day],
  );
  return { files: files.rows, campaigns: campaigns.rows };
}

const deadline = Date.now() + waitSeconds * 1000;
let snap = await snapshot();
const done = () => {
  const running = new Set(
    snap.campaigns.filter((c) => c.campaign_status === CampaignStatus.RUNNING).map((c) => c.campaign_key),
  );
  return running.size >= expect && snap.files.every((f) => f.status !== 0);
};
while (expect && !done() && Date.now() < deadline) {
  await sleep(5000);
  snap = await snapshot();
}
await pool.end();

console.log(`Day ${day}`);
console.table(snap.files);
console.table(snap.campaigns);
if (expect && !done()) {
  console.error(`Expected ${expect} running campaigns with every file accepted; timed out.`);
  process.exit(1);
}
