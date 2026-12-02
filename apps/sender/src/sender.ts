import { setTimeout as sleep } from 'node:timers/promises';
import { type AccountConfig, type Settings, accountTps } from '@scm/config';
import {
  CampaignStatus,
  ChunkStatus,
  ForwardBit,
  MessageStatus,
  formatRef,
  inSendWindow,
  istDay,
  now,
} from '@scm/core';
import { type Subkeys, decodeVars, decrypt } from '@scm/crypto';
import { fillSms } from '@scm/csv';
import { type Database, ErrorCatalog, markCampaignsDone } from '@scm/db';
import type { SendOutcome, SmsMessage, WhatsAppMessage } from '@scm/kaleyra';
import { type Logger, type Metrics, msisdnLast4 } from '@scm/observability';
import {
  type Alerter,
  type CallbackEvent,
  Counters,
  type QueueSender,
  type Redis,
  TokenBucket,
  queueCallbacks,
  readCampaignState,
  writeCampaignStates,
} from '@scm/runtime';
import { LatencyTracker } from './latency';

export interface KaleyraApi {
  sendSms(account: { sid: string; apiKey: string }, m: SmsMessage): Promise<SendOutcome>;
  sendWhatsApp(
    account: { sid: string; apiKey: string; number: string },
    m: WhatsAppMessage,
  ): Promise<SendOutcome>;
}

export interface SenderDeps {
  db: Database;
  redis: Redis;
  sender: QueueSender;
  alerter: Alerter;
  accounts: { get(id: string): Promise<AccountConfig> };
  keyring: { forRead(id: string): Promise<Subkeys> };
  secrets: { get(id: string): Promise<string> };
  kaleyra: KaleyraApi;
  settings(): Settings;
  log: Logger;
  metrics?: Metrics;
  latency?: LatencyTracker;
  signal?: AbortSignal;
}

interface Chunk {
  id: number;
  campaign_id: number;
  campaign_lang_id: number;
  account_id: string;
  day: string;
  size: number;
  cursor: number;
}

interface Context {
  channel: number;
  key_id: string;
  template: string;
  template_id: string | null;
  header: string | null;
  lang_code: string | null;
  cta: string | null;
  image: string | null;
  var_names: string[];
}

interface Row {
  n: number;
  msisdn: string;
  payload: Buffer;
}

/** What a send attempt came to, after retries. */
type Final =
  | { n: number; status: 1 | 2; submitId: string | null }
  | { n: number; status: 6; code: string; description: string }
  | { n: number; status: 'ACCOUNT'; code: string; description: string };

export interface ChunkResult {
  sent: number;
  outcome: 'DONE' | 'STOPPED' | 'REJECTED' | 'PAUSED' | 'WINDOW' | 'LOST';
}

const BATCH = 10;
const LEASE_MS = 2 * 60_000;
const HEARTBEAT_MS = 30_000;

/**
 * Sends one chunk. Claims it (ENQUEUED, or SENDING with an expired lease), marks rows up
 * to the cursor that are still QUEUED as SUBMIT_UNKNOWN (a dead Sender may have sent them),
 * then sends the rest in batches of 10. Before each batch: the window, the campaign state,
 * tokens, and the cursor moved forward, so a crash never resends. After each batch: all
 * results in one statement.
 */
export async function sendChunk(d: SenderDeps, chunkId: number): Promise<ChunkResult | null> {
  const claimed = await d.db.query<Chunk>(
    `UPDATE chunks SET status = $2, lease_until = $3
     WHERE id = $1 AND (status = $4 OR (status = $2 AND lease_until < $5))
     RETURNING id, campaign_id, campaign_lang_id, account_id, day::text AS day, size, cursor`,
    [chunkId, ChunkStatus.SENDING, lease(), ChunkStatus.ENQUEUED, now()],
  );
  const chunk = claimed.rows[0];
  if (!chunk) return null;

  const counters = new Counters(d.redis, d.log);
  const unknown = await d.db.query(
    'UPDATE messages SET status = $4 WHERE day = $1 AND chunk_id = $2 AND n <= $3 AND status = $5 RETURNING n',
    [chunk.day, chunk.id, chunk.cursor, MessageStatus.SUBMIT_UNKNOWN, MessageStatus.QUEUED],
  );
  if (unknown.rows.length) {
    d.log.warn({ chunk: chunk.id, rows: unknown.rows.length }, 'rows up to the cursor marked SUBMIT_UNKNOWN');
    await counters.add(chunk.campaign_id, chunk.campaign_lang_id, {
      queued: -unknown.rows.length,
      unknown: unknown.rows.length,
    });
  }

  const heartbeat = setInterval(() => {
    d.db
      .query('UPDATE chunks SET lease_until = $2 WHERE id = $1 AND status = $3', [
        chunk.id,
        lease(),
        ChunkStatus.SENDING,
      ])
      .catch((err) => d.log.warn({ err, chunk: chunk.id }, 'lease extension failed'));
  }, HEARTBEAT_MS);
  try {
    return await sendRows(d, chunk, counters);
  } finally {
    clearInterval(heartbeat);
  }
}

function lease(): Date {
  return new Date(now().getTime() + LEASE_MS);
}

async function sendRows(d: SenderDeps, chunk: Chunk, counters: Counters): Promise<ChunkResult> {
  const ctx = (
    await d.db.query<Context>(
      `SELECT c.channel, c.key_id, l.template, l.template_id, l.header, l.lang_code, l.cta, l.image, l.var_names
       FROM campaigns c JOIN campaign_languages l ON l.id = $2 WHERE c.id = $1`,
      [chunk.campaign_id, chunk.campaign_lang_id],
    )
  ).rows[0]!;
  const rows = (
    await d.db.query<Row>(
      `SELECT n, msisdn::text AS msisdn, payload FROM messages
       WHERE day = $1 AND chunk_id = $2 AND n > $3 AND status = $4 ORDER BY n`,
      [chunk.day, chunk.id, chunk.cursor, MessageStatus.QUEUED],
    )
  ).rows;

  const acct = await d.accounts.get(chunk.account_id);
  const tps = accountTps(acct);
  const kaleyra = acct.v2.kaleyra;
  if (!kaleyra || (ctx.channel === 2 && !kaleyra.whatsapp_number)) {
    await pauseAccount(d, acct, 'CONFIG', 'Kaleyra sid, API key secret or WhatsApp number is not configured');
    await release(d, chunk.id, ChunkStatus.PENDING, chunk.cursor);
    return { sent: 0, outcome: 'PAUSED' };
  }
  const credentials = { sid: kaleyra.sid, apiKey: await d.secrets.get(kaleyra.api_key_secret_arn) };
  const keys = await d.keyring.forRead(ctx.key_id);
  const bucket = new TokenBucket(d.redis);
  const catalog = new ErrorCatalog(d.db);
  let sent = 0;

  const attempt = (row: Row): Promise<SendOutcome> => {
    const ref = formatRef({ day: chunk.day, chunkId: chunk.id, n: row.n });
    const v = decodeVars(decrypt(keys, ref, row.payload));
    if (ctx.channel === 2) {
      return d.kaleyra.sendWhatsApp(
        { ...credentials, number: kaleyra.whatsapp_number! },
        {
          to: row.msisdn,
          template: ctx.template,
          langCode: ctx.lang_code ?? 'en',
          bodyParams: v.vars,
          ...((v.image ?? ctx.image) ? { image: (v.image ?? ctx.image)! } : {}),
          ...((v.cta ?? ctx.cta) ? { cta: (v.cta ?? ctx.cta)! } : {}),
          ref,
        },
      );
    }
    const values = Object.fromEntries(ctx.var_names.map((name, i) => [name, v.vars[i] ?? '']));
    return d.kaleyra.sendSms(credentials, {
      to: row.msisdn,
      sender: ctx.header ?? '',
      templateId: ctx.template_id ?? '',
      body: fillSms(ctx.template, values),
      ref,
      type: kaleyra.sms_type,
      ...(kaleyra.callback_profile_id ? { callbackProfileId: kaleyra.callback_profile_id } : {}),
    });
  };

  /** One message with retries for RETRYABLE results; every retry takes a token too. */
  const sendOne = async (row: Row): Promise<Final> => {
    const backoff = d.settings().sendRetries.backoffMs;
    for (let i = 0; ; i++) {
      const o = await attempt(row);
      if (o.class === 'ACCEPTED') return { n: row.n, status: MessageStatus.SUBMITTED, submitId: o.submitId };
      if (o.class === 'UNKNOWN') {
        d.log.warn({ chunk: chunk.id, n: row.n, code: o.code }, 'send outcome unknown; not resending');
        return { n: row.n, status: MessageStatus.SUBMIT_UNKNOWN, submitId: null };
      }
      if (o.class === 'ACCOUNT')
        return { n: row.n, status: 'ACCOUNT', code: o.code, description: o.description };
      if (o.class === 'MESSAGE' || i >= backoff.length) {
        d.log.warn({ chunk: chunk.id, n: row.n, to: msisdnLast4(row.msisdn), code: o.code }, 'send failed');
        return { n: row.n, status: MessageStatus.FAILED, code: o.code, description: o.description };
      }
      if (o.slowDown) await bucket.slowDown(acct.id);
      await sleep(backoff[i]!, undefined, d.signal ? { signal: d.signal } : {});
      await bucket.take(acct.id, 1, tps, d.signal);
    }
  };

  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    if (!inSendWindow()) {
      await release(d, chunk.id, ChunkStatus.STOPPED);
      return { sent, outcome: 'WINDOW' };
    }
    const state = await readCampaignState(d.redis, d.db, chunk.campaign_id);
    if (state !== 'RUNNING') {
      const to = {
        STOPPED: ChunkStatus.STOPPED,
        REJECTED: ChunkStatus.REJECTED,
        PAUSED: ChunkStatus.PENDING,
      }[state as 'STOPPED' | 'REJECTED' | 'PAUSED'];
      if (to !== undefined) await release(d, chunk.id, to);
      return { sent, outcome: state === 'PAUSED' ? 'PAUSED' : state === 'REJECTED' ? 'REJECTED' : 'STOPPED' };
    }
    await bucket.take(acct.id, batch.length, tps, d.signal);
    const cycleStart = performance.now();
    const moved = await d.db.query(
      'UPDATE chunks SET cursor = $2, lease_until = $3 WHERE id = $1 AND status = $4 RETURNING id',
      [chunk.id, batch[batch.length - 1]!.n, lease(), ChunkStatus.SENDING],
    );
    if (!moved.rows.length) return { sent, outcome: 'LOST' }; // the window closed or the lease was taken

    const results = await Promise.all(batch.map(sendOne));
    await saveResults(d, chunk, ctx.channel, results, catalog, counters);
    d.latency?.record(ctx.channel, performance.now() - cycleStart);
    sent += results.filter((r) => r.status !== 'ACCOUNT').length;

    const accountErrors = results.filter((r) => r.status === 'ACCOUNT');
    if (accountErrors.length) {
      const first = accountErrors[0]!;
      await pauseAccount(d, acct, first.code, first.description);
      // Rows put back stay QUEUED; the cursor moves back before the first of them so they
      // are sent once the account is fixed, not marked SUBMIT_UNKNOWN.
      await release(d, chunk.id, ChunkStatus.PENDING, Math.min(...accountErrors.map((r) => r.n)) - 1);
      return { sent, outcome: 'PAUSED' };
    }
  }

  await d.db.query('UPDATE chunks SET status = $2, lease_until = NULL WHERE id = $1 AND status = $3', [
    chunk.id,
    ChunkStatus.DONE,
    ChunkStatus.SENDING,
  ]);
  const done = await markCampaignsDone(d.db, chunk.campaign_id);
  if (done.length)
    await writeCampaignStates(d.redis, [{ id: chunk.campaign_id, status: CampaignStatus.DONE }]);
  d.log.info({ chunk: chunk.id, account: acct.id, sent }, 'chunk sent');
  d.metrics?.count('MessagesSent', sent, { account: acct.id });
  d.metrics?.count('MessagesSent', sent); // all accounts: the Kaleyra failure-rate alarm divides by this
  return { sent, outcome: 'DONE' };
}

/**
 * All results of a batch in one statement. A status applies only if the transition table
 * allows it (a fast DLR may already have moved the row on), but submit_id and submit_at
 * are always filled. A send-time FAILED sets its forward bit in the same statement and
 * gets a client callback.
 */
async function saveResults(
  d: SenderDeps,
  chunk: Chunk,
  channel: number,
  results: Final[],
  catalog: ErrorCatalog,
  counters: Counters,
) {
  const saved = results.filter((r): r is Exclude<Final, { status: 'ACCOUNT' }> => r.status !== 'ACCOUNT');
  if (!saved.length) return;
  const at = now();
  const errs = await Promise.all(
    saved.map((r) => (r.status === MessageStatus.FAILED ? catalog.id(channel, r.code, r.description) : null)),
  );
  const { rows } = await d.db.query<{ n: number; status: number }>(
    `UPDATE messages m SET
       status = CASE WHEN msg_can_apply(r.st, m.status) THEN r.st ELSE m.status END,
       submit_id = coalesce(m.submit_id, r.sid),
       submit_at = coalesce(m.submit_at, $3::timestamptz),
       err = CASE WHEN r.st = $4 AND msg_can_apply(r.st, m.status) THEN r.err ELSE m.err END,
       done_at = CASE WHEN r.st = $4 AND msg_can_apply(r.st, m.status) THEN $3::timestamptz ELSE m.done_at END,
       flags = CASE WHEN r.st = $4 AND msg_can_apply(r.st, m.status) THEN m.flags | $5 ELSE m.flags END
     FROM unnest($6::smallint[], $7::smallint[], $8::text[], $9::smallint[]) AS r(n, st, sid, err)
     WHERE m.day = $1 AND m.chunk_id = $2 AND m.n = r.n
     RETURNING m.n, m.status`,
    [
      chunk.day,
      chunk.id,
      at,
      MessageStatus.FAILED,
      ForwardBit.FAILED,
      saved.map((r) => r.n),
      saved.map((r) => r.status),
      saved.map((r) => ('submitId' in r ? r.submitId : null)),
      errs,
    ],
  );
  const failedNow = new Set(rows.filter((r) => r.status === MessageStatus.FAILED).map((r) => r.n));
  const events: CallbackEvent[] = saved
    .filter((r) => r.status === MessageStatus.FAILED && failedNow.has(r.n))
    .map((r) => ({
      key: formatRef({ day: chunk.day, chunkId: chunk.id, n: r.n }),
      account_id: chunk.account_id,
      status: 'FAILED',
      status_at: at.toISOString(),
      attempt: 0,
    }));
  await queueCallbacks(d.sender, chunk.account_id, events);
  const failedCount = saved.filter((r) => r.status === MessageStatus.FAILED).length;
  await counters.add(chunk.campaign_id, chunk.campaign_lang_id, {
    queued: -saved.length,
    submitted: saved.filter((r) => r.status === MessageStatus.SUBMITTED).length,
    unknown: saved.filter((r) => r.status === MessageStatus.SUBMIT_UNKNOWN).length,
    failed: failedCount,
  });
  if (failedCount) {
    d.metrics?.count('SendFailures', failedCount, { account: chunk.account_id });
    d.metrics?.count('SendFailures', failedCount);
  }
}

async function release(d: SenderDeps, chunkId: number, status: number, cursor?: number) {
  await d.db.query(
    `UPDATE chunks SET status = $2, lease_until = NULL, cursor = coalesce($3::smallint, cursor)
     WHERE id = $1 AND status = $4`,
    [chunkId, status, cursor ?? null, ChunkStatus.SENDING],
  );
}

/**
 * An account-level Kaleyra error (low balance, bad key, bad sender): paused:account stops
 * the Pacer queueing its chunks, its RUNNING campaigns become PAUSED, and ops get one
 * alert. Ops clear it once fixed (scripts/resume-account.ts).
 */
async function pauseAccount(d: SenderDeps, acct: AccountConfig, code: string, description: string) {
  const first = (await d.redis.set(`paused:account:${acct.id}`, `${code} ${description}`, 'NX')) === 'OK';
  const { rows } = await d.db.query<{ id: number; status: number }>(
    'UPDATE campaigns SET status = $2 WHERE account_id = $1 AND status = $3 RETURNING id, status',
    [acct.id, CampaignStatus.PAUSED, CampaignStatus.RUNNING],
  );
  await writeCampaignStates(d.redis, rows);
  if (first) {
    d.log.error({ account: acct.id, code }, 'account paused');
    await d.alerter.alertOnce({
      key: `paused:${acct.id}:${istDay()}:${code}`,
      subject: `[SFTP campaigns] ${acct.id}: sending paused (${code})`,
      body:
        `Kaleyra refused to send for account ${acct.id}: ${code} ${description}.\n` +
        'Its campaigns are PAUSED and unsent messages stay queued. Fix the account, then resume it ' +
        '(pnpm ops:resume-account <account>); sending continues from where it stopped.',
      to: acct.emails,
    });
  }
}
