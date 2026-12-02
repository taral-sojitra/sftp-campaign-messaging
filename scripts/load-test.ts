/**
 * pnpm load:test [--channel sms|whatsapp] [--rows 20000] [--accounts 1] [--tps 100]
 *                [--latency-ms 150] [--min-tps-ratio 0.85] [--timeout 1800] [--no-report]
 *
 * A load test on the local stack (pnpm local:up + local:run). It makes load-test accounts
 * (load-<channel>-<n>) at the given TPS, drops one campaign of --rows messages per account
 * on SFTP, slows the Kaleyra mock to --latency-ms per call, and follows the campaign from
 * pickup to report: how long each phase took, the send rate each account reached against
 * its TPS, DLR and callback throughput, and whether anything failed or reached a DLQ.
 * Writes load-test-results/<run>.md and exits 1 if a check fails.
 *
 * It only ever talks to the Kaleyra mock: it refuses to run unless KALEYRA_BASE_URL is on
 * localhost. Phone numbers are generated in the 91 9xxxxxxxxx test range.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { GetQueueAttributesCommand, ListQueuesCommand } from '@aws-sdk/client-sqs';
import { AwsClients, QueueResolver, SecretReader, configDbUri, loadEnv, postgresUrl } from '@scm/config';
import { MessageStatus, folderDate, inSendWindow, istDay } from '@scm/core';
import { createPool } from '@scm/db';
import { SqsQueueSender, ensureCallbackQueue } from '@scm/runtime';
import { MongoClient } from 'mongodb';
import { LOCAL_SMS_ACCOUNT, LOCAL_WHATSAPP_ACCOUNT } from './local-accounts';

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const channel = arg('channel', 'sms')!;
if (channel !== 'sms' && channel !== 'whatsapp') throw new Error('--channel must be sms or whatsapp');
const rows = Number(arg('rows', '20000'));
const accounts = Number(arg('accounts', '1'));
const tps = Number(arg('tps', '100'));
const latencyMs = Number(arg('latency-ms', '150'));
const minRatio = Number(arg('min-tps-ratio', '0.85'));
const timeoutS = Number(arg('timeout', '1800'));
const withReport = !process.argv.includes('--no-report');

const env = loadEnv();
const kaleyra = new URL(env.KALEYRA_BASE_URL);
if (!['localhost', '127.0.0.1'].includes(kaleyra.hostname)) {
  throw new Error(
    `KALEYRA_BASE_URL is ${kaleyra.origin}: the load test only runs against the local Kaleyra mock`,
  );
}
if (!inSendWindow()) {
  throw new Error(
    'Outside the send window (9:00 AM to 8:59:30 PM IST): set CLOCK_NOW in .env.local, e.g. 10:00',
  );
}
const CLIENT_MOCK = 'http://localhost:8082';
const run = Date.now().toString(36);
const day = istDay();
const root = join(import.meta.dirname, '..');
const aws = new AwsClients(env);
const secrets = new SecretReader(aws.secrets());
const pool = createPool(await postgresUrl(env, secrets), { applicationName: 'load-test' });

// ---- accounts ------------------------------------------------------------------------
const template = channel === 'sms' ? LOCAL_SMS_ACCOUNT : LOCAL_WHATSAPP_ACCOUNT;
const ids = Array.from({ length: accounts }, (_, i) => `load-${channel}-${i + 1}`);
const mongo = new MongoClient(await configDbUri(env, secrets));
await mongo.connect();
try {
  const users = mongo.db(env.CONFIG_DB_NAME).collection<{ _id: string }>('user');
  for (const id of ids) {
    const { email: _login, ...base } = template as typeof template & { email?: string };
    void _login;
    await users.replaceOne(
      { _id: id },
      {
        ...base,
        _id: id,
        firstName: 'Load test',
        lastName: id,
        custom_fields: {
          ...template.custom_fields,
          sftp_folder: `/sftpprod.campaigns/${channel}/${id}`,
          v2: { ...template.custom_fields.v2, tps },
        },
      },
      { upsert: true },
    );
    await ensureCallbackQueue(aws.sqs(), env.QUEUE_PREFIX, id);
  }
} finally {
  await mongo.close();
}

// ---- Kaleyra mock latency --------------------------------------------------------------
const admin = (base: string, path: string, body?: unknown) =>
  fetch(`${base}/__admin/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(async (r) => {
    if (!r.ok) throw new Error(`${base}/__admin/${path}: HTTP ${r.status}`);
    const text = await r.text(); // updates answer with an empty body
    return (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  });
const before = ((await admin(kaleyra.origin, 'settings')).settings ?? {}) as Record<string, unknown>;
await admin(kaleyra.origin, 'settings', { ...before, fixedDelay: latencyMs });

// ---- files -----------------------------------------------------------------------------
const samples = join(root, 'samples', channel);
const sampleMmsg = readdirSync(samples).find((n) => n.includes('_MMSG_'))!;
const sampleMdn = readdirSync(samples).find((n) => n.includes('_MDN_'))!;
const mdnLines = readFileSync(join(samples, sampleMdn), 'utf8').trim().split(/\r?\n/);
const header = mdnLines[0]!.split(',');
const sampleRows = mdnLines.slice(1).map((l) => l.split(','));
const today = folderDate();
const files: string[] = [];
let phone = 9_000_000_000 + Math.floor(Math.random() * 1e8);
for (const id of ids) {
  const uuid = randomUUID();
  const seg = `SEG-${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}-1`;
  const rename = (name: string) =>
    name
      .replace(/SEG-\d+-\d+/, seg)
      .replace(/\d{2}-\d{2}-\d{4}/, today)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, uuid);
  const dir = join(root, 'infra/local/sftp/data', channel, id, today);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o777); // the SFTP container's user renames files to .end
  const mmsg = readFileSync(join(samples, sampleMmsg), 'utf8').replace(
    /http:\/\/localhost:8082[^,]*/g,
    `${CLIENT_MOCK}/load/${run}/${id}`,
  );
  const lines = [header.join(',')];
  for (let i = 0; i < rows; i++) {
    const sample = sampleRows[i % sampleRows.length]!;
    lines.push(
      header
        .map((col, c) => {
          if (col === 'MOBILE') return `91${phone++}`;
          if (col === 'sftp_msg_id') return `${uuid}-${randomUUID().replaceAll('-', '')}`;
          return sample[c] ?? '';
        })
        .join(','),
    );
  }
  // MDN first: the larger file, and pairing works in either order.
  const mdnName = rename(sampleMdn);
  writeFileSync(join(dir, mdnName), `${lines.join('\n')}\n`);
  writeFileSync(join(dir, rename(sampleMmsg)), mmsg);
  files.push(mdnName, rename(sampleMmsg));
}
const total = rows * accounts;
const started = Date.now();
const since = () => Math.round((Date.now() - started) / 1000);
console.log(
  `run ${run}: ${accounts} × ${rows} ${channel} rows at ${tps} TPS each, Kaleyra mock ${latencyMs} ms per call`,
);

// ---- follow it -------------------------------------------------------------------------
interface Point {
  t: number;
  queued: number;
  submitted: number;
  sent: number;
  delivered: number;
  failed: number;
  other: number;
  callbacks: number;
}
const series: Point[] = [];
const milestones: Record<string, number> = {};
const mark = (name: string, ok: boolean) => {
  if (ok && milestones[name] === undefined) {
    milestones[name] = since();
    console.log(`${String(milestones[name]).padStart(5)} s  ${name}`);
  }
};
let campaignIds: number[] = [];

const deadline = started + timeoutS * 1000;
for (;;) {
  const f = await pool.query<{ n: number; accepted: number }>(
    'SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 1)::int AS accepted FROM files WHERE day = $1 AND name = ANY($2)',
    [day, files],
  );
  mark('files picked up', f.rows[0]!.n === files.length);
  const c = await pool.query<{ id: number; status: number; split: boolean; report: boolean }>(
    `SELECT c.id, c.status, bool_and(l.rows_total IS NOT NULL) AS split, c.report_written_at IS NOT NULL AS report
     FROM campaigns c JOIN campaign_languages l ON l.campaign_id = c.id
     WHERE c.account_id = ANY($1) AND c.day = $2 AND c.mmsg_sha256 IS NOT NULL
       AND c.campaign_key IN (SELECT campaign_key FROM files WHERE day = $2 AND name = ANY($3))
     GROUP BY c.id`,
    [ids, day, files],
  );
  campaignIds = c.rows.map((r) => r.id);
  mark('split into messages', c.rows.length === accounts && c.rows.every((r) => r.split));

  const m = await pool.query<{ status: number; n: number }>(
    `SELECT m.status, count(*)::int AS n FROM chunks k
     JOIN messages m ON m.day = k.day AND m.chunk_id = k.id
     WHERE k.campaign_id = ANY($1) GROUP BY m.status`,
    [campaignIds],
  );
  const by = (s: number) => m.rows.find((r) => r.status === s)?.n ?? 0;
  const count = await fetch(`${CLIENT_MOCK}/__admin/requests/count`, {
    method: 'POST',
    body: JSON.stringify({ method: 'POST', urlPathPattern: `/load/${run}/.*` }),
  }).then((r) => r.json() as Promise<{ count: number }>);
  const p: Point = {
    t: since(),
    queued: by(MessageStatus.QUEUED),
    submitted: by(MessageStatus.SUBMITTED) + by(MessageStatus.SUBMIT_UNKNOWN),
    sent: by(MessageStatus.SENT),
    delivered: by(MessageStatus.DELIVERED) + by(MessageStatus.READ),
    failed: by(MessageStatus.FAILED),
    other: by(MessageStatus.REJECTED),
    callbacks: count.count,
  };
  series.push(p);
  const handed = p.submitted + p.sent + p.delivered + p.failed;
  mark('first message sent', handed > 0);
  mark('all messages sent', handed + p.other >= total);
  mark('all DLRs applied', p.delivered + p.failed + p.other >= total);
  mark('all callbacks received', p.callbacks >= p.delivered + p.failed && p.delivered + p.failed >= total);
  const done = milestones['all callbacks received'] !== undefined;
  if (done && withReport && milestones['report requested'] === undefined) {
    const sender = new SqsQueueSender(aws.sqs(), new QueueResolver(aws.sqs(), env.QUEUE_PREFIX));
    await sender.sendBatch(
      'report-jobs',
      campaignIds.map((id) => ({ campaign_id: id })),
    );
    mark('report requested', true);
  }
  if (withReport) mark('reports written', c.rows.length === accounts && c.rows.every((r) => r.report));
  if (done && (!withReport || milestones['reports written'] !== undefined)) break;
  if (Date.now() > deadline) {
    console.error(`timed out after ${timeoutS} s`);
    break;
  }
  await sleep(2000);
}

// ---- measure ---------------------------------------------------------------------------
// Send rate from submit_at (the services' clock), per account and second.
const perSecond = await pool.query<{ account_id: string; s: Date; n: number }>(
  `SELECT k.account_id, date_trunc('second', m.submit_at) AS s, count(*)::int AS n
   FROM chunks k JOIN messages m ON m.day = k.day AND m.chunk_id = k.id
   WHERE k.campaign_id = ANY($1) AND m.submit_at IS NOT NULL
   GROUP BY 1, 2 ORDER BY 1, 2`,
  [campaignIds],
);
const rates = ids.map((id) => {
  const secs = perSecond.rows.filter((r) => r.account_id === id);
  if (!secs.length) return { id, sent: 0, seconds: 0, average: 0, steady: 0, peak: 0 };
  const first = secs[0]!.s.getTime();
  const last = secs[secs.length - 1]!.s.getTime();
  const seconds = (last - first) / 1000 + 1;
  const sent = secs.reduce((a, r) => a + r.n, 0);
  // Steady state: every second between the first and last 10% of the run, empty seconds included.
  const counts = new Map(secs.map((r) => [r.s.getTime(), r.n]));
  const cut = Math.floor(seconds * 0.1);
  const middle: number[] = [];
  for (let i = cut; i < seconds - cut; i++) middle.push(counts.get(first + i * 1000) ?? 0);
  const steady = middle.length ? middle.reduce((a, b) => a + b, 0) / middle.length : sent / seconds;
  return { id, sent, seconds, average: sent / seconds, steady, peak: Math.max(...secs.map((r) => r.n)) };
});
const rate = (key: 'delivered' | 'callbacks') => {
  let best = 0;
  for (let i = 0; i < series.length; i++) {
    const j = series.findIndex((q) => q.t >= series[i]!.t + 10);
    if (j < 0) break;
    best = Math.max(best, (series[j]![key] - series[i]![key]) / (series[j]!.t - series[i]!.t));
  }
  return best;
};
const dlqs: { name: string; n: number }[] = [];
const { QueueUrls = [] } = await aws.sqs().send(new ListQueuesCommand({ QueueNamePrefix: env.QUEUE_PREFIX }));
for (const url of QueueUrls.filter((u) => u.endsWith('-dlq'))) {
  const { Attributes } = await aws
    .sqs()
    .send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ['ApproximateNumberOfMessages'] }));
  const n = Number(Attributes?.ApproximateNumberOfMessages ?? 0);
  if (n) dlqs.push({ name: url.split('/').pop()!, n });
}
await admin(kaleyra.origin, 'settings', before);
await pool.end();

const last = series[series.length - 1]!;
const checks: [string, boolean][] = [
  [`all ${total} messages delivered`, last.delivered === total],
  [`no message failed (${last.failed})`, last.failed === 0],
  [`one callback per message (${last.callbacks} of ${total})`, last.callbacks >= total],
  ...rates.map(
    (r) =>
      [
        `${r.id} sent at ${r.steady.toFixed(1)}/s steady, at least ${Math.round(minRatio * 100)}% of ${tps} TPS`,
        r.steady >= minRatio * tps,
      ] as [string, boolean],
  ),
  [`DLQs empty${dlqs.length ? ` (${dlqs.map((d) => `${d.name}: ${d.n}`).join(', ')})` : ''}`, !dlqs.length],
  ...(withReport
    ? [['reports written', milestones['reports written'] !== undefined] as [string, boolean]]
    : []),
];

const md = [
  `# Load test ${run}`,
  '',
  `${accounts} account(s) × ${rows.toLocaleString('en-IN')} ${channel} rows, ${tps} TPS each, Kaleyra mock ${latencyMs} ms per call, ${new Date().toISOString()}.`,
  '',
  '| Phase | Seconds after drop |',
  '| --- | ---: |',
  ...Object.entries(milestones).map(([k, v]) => `| ${k} | ${v} |`),
  '',
  '| Account | Sent | Seconds sending | Average/s | Steady/s | Peak/s | TPS |',
  '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ...rates.map(
    (r) =>
      `| ${r.id} | ${r.sent} | ${r.seconds} | ${r.average.toFixed(1)} | ${r.steady.toFixed(1)} | ${r.peak} | ${tps} |`,
  ),
  '',
  `DLRs applied: up to ${rate('delivered').toFixed(0)}/s. Callbacks delivered: up to ${rate('callbacks').toFixed(0)}/s (best 10-second windows).`,
  '',
  ...checks.map(([what, ok]) => `- ${ok ? '✓' : '✗'} ${what}`),
  '',
].join('\n');
mkdirSync(join(root, 'load-test-results'), { recursive: true });
writeFileSync(join(root, 'load-test-results', `${run}.md`), md);
console.log(`\n${md}\nSaved to load-test-results/${run}.md`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
