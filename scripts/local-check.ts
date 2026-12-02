/**
 * pnpm local:check [--expect N] [--status RUNNING|DONE] [--delivered N] [--wait SECONDS]
 * Prints today's files, campaigns and message statuses from PostgreSQL. With --expect,
 * waits until at least N of today's campaigns have the status (RUNNING by default) and
 * every file is handled (and, with --delivered, at least N messages are DELIVERED), and
 * exits 1 if that doesn't happen in time (CI uses it after dropping the samples).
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
const delivered = Number(arg('delivered') ?? 0);
const wanted = CampaignStatus[(arg('status') ?? 'RUNNING') as keyof typeof CampaignStatus];
if (wanted === undefined) throw new Error('--status must be a campaign status, e.g. RUNNING or DONE');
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
  queued: number;
  submitted: number;
  delivered: number;
  other: number;
}

async function snapshot() {
  const files = await pool.query<{ name: string; status: number; error_code: number | null }>(
    'SELECT name, status, error_code FROM files WHERE day = $1 ORDER BY id',
    [day],
  );
  const campaigns = await pool.query<Row>(
    `SELECT c.campaign_key, c.status AS campaign_status, l.language, l.status AS language_status,
            l.rows_total, l.rows_rejected,
            coalesce(s.messages, 0) AS messages, coalesce(s.queued, 0) AS queued,
            coalesce(s.submitted, 0) AS submitted, coalesce(s.delivered, 0) AS delivered,
            coalesce(s.other, 0) AS other
     FROM campaigns c JOIN campaign_languages l ON l.campaign_id = c.id
     LEFT JOIN LATERAL (
       SELECT count(*)::int AS messages,
              count(*) FILTER (WHERE m.status = 0)::int AS queued,
              count(*) FILTER (WHERE m.status = 1)::int AS submitted,
              count(*) FILTER (WHERE m.status = 4)::int AS delivered,
              count(*) FILTER (WHERE m.status > 1 AND m.status <> 4)::int AS other
       FROM messages m JOIN chunks k ON k.id = m.chunk_id
       WHERE m.day = c.day AND k.campaign_lang_id = l.id
     ) s ON true
     WHERE c.day = $1 ORDER BY c.id, l.id`,
    [day],
  );
  return { files: files.rows, campaigns: campaigns.rows };
}

const deadline = Date.now() + waitSeconds * 1000;
let snap = await snapshot();
const done = () => {
  const matching = new Set(
    snap.campaigns.filter((c) => c.campaign_status === wanted).map((c) => c.campaign_key),
  );
  const deliveredNow = snap.campaigns.reduce((n, c) => n + c.delivered, 0);
  return matching.size >= expect && deliveredNow >= delivered && snap.files.every((f) => f.status !== 0);
};
while ((expect || delivered) && !done() && Date.now() < deadline) {
  await sleep(5000);
  snap = await snapshot();
}
await pool.end();

console.log(`Day ${day}`);
console.table(snap.files);
console.table(snap.campaigns);
if ((expect || delivered) && !done()) {
  console.error(
    `Expected ${expect} campaigns ${arg('status') ?? 'RUNNING'} and ${delivered} delivered; timed out.`,
  );
  process.exit(1);
}
