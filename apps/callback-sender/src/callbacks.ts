import { type AccountConfig, callbackQueueName } from '@scm/config';
import { CALLBACK_FAILED_BIT, joinSftpMsgId, parseRef, statusName } from '@scm/core';
import { reportDate } from '@scm/csv';
import type { Db } from '@scm/db';
import type { Logger, Metrics } from '@scm/observability';
import { type CallbackEvent, CircuitBreaker, type QueueSender, type Redis, TokenBucket } from '@scm/runtime';

export interface CallbackInfo {
  msisdn: string;
  sftp_key: string;
  sftp_raw: string | null;
  submit_at: Date | null;
  status: number;
  code: string | null;
  description: string | null;
  msg_id_prefix: string | null;
  channel: number;
  dlr_url: string;
}

export type PostResult = { status: number } | { error: string };
export type Post = (url: string, body: unknown, headers: Record<string, string>) => Promise<PostResult>;

/** POST JSON with a 5 s timeout. */
export const httpPost: Post = async (url, body, headers) => {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    await res.body?.cancel().catch(() => {});
    return { status: res.status };
  } catch (err) {
    return { error: (err as Error).name || 'network' };
  }
};

export interface CallbackDeps {
  db: Db;
  redis: Redis;
  sender: QueueSender;
  secrets: { get(id: string): Promise<string> };
  log: Logger;
  metrics?: Metrics;
  post?: Post;
  breaker?: CircuitBreaker;
}

export type CallbackOutcome = 'sent' | 'retry' | 'failed' | 'refused' | 'gone';

/** Delays before attempts 2, 3 and 4. */
const RETRY_DELAYS = [60, 300, 900];

/**
 * The client callback, field for field as today's sender builds it; the account flags add
 * the optional fields. The status is the event's, not the message's latest, so a late SENT
 * after DELIVERED still goes out as SENT. Error code and description belong to the
 * message's current status, so they're only sent with that status.
 */
export function callbackPayload(
  acct: AccountConfig,
  ev: CallbackEvent,
  m: CallbackInfo,
): Record<string, unknown> {
  const channel = m.channel === 2 ? 'WhatsApp' : 'SMS';
  const current = statusName(m.status) === ev.status;
  const format = { timeMode: acct.v2.report_time_mode, eol: '\n' as const };
  const p: Record<string, unknown> = {};
  if (acct.callback.addSftpMsgId) p.sftp_msg_id = joinSftpMsgId(m.msg_id_prefix, m.sftp_key, m.sftp_raw);
  p.mobile = m.msisdn;
  p.channel = channel;
  p.status = acct.callback.lowercaseStatus ? ev.status.toLowerCase() : ev.status;
  if (acct.callback.addErrorCode) p.error_code = current && ev.status === 'FAILED' ? m.code : null;
  if (acct.callback.addErrorDescription) p.error_description = current ? m.description : null;
  p.submit_date = reportDate(m.submit_at, channel, format);
  p.done_date = reportDate(new Date(ev.status_at), channel, format);
  return p;
}

export class CallbackSender {
  private readonly post: Post;
  private readonly breaker: CircuitBreaker;
  private readonly bucket: TokenBucket;

  constructor(private readonly d: CallbackDeps) {
    this.post = d.post ?? httpPost;
    this.breaker = d.breaker ?? new CircuitBreaker(d.redis);
    this.bucket = new TokenBucket(d.redis, Date.now, 'cb');
  }

  allowance(accountId: string): Promise<number> {
    return this.breaker.allowance(accountId);
  }

  async handle(acct: AccountConfig, ev: CallbackEvent): Promise<CallbackOutcome> {
    const key = parseRef(ev.key);
    const info = key
      ? (
          await this.d.db.query<CallbackInfo>(
            `SELECT m.msisdn::text AS msisdn, m.sftp_key::text AS sftp_key, m.sftp_raw, m.submit_at, m.status,
                    e.code, e.description, c.msg_id_prefix::text AS msg_id_prefix, c.channel, l.dlr_url
             FROM messages m
             JOIN chunks k ON k.id = m.chunk_id
             JOIN campaigns c ON c.id = k.campaign_id
             JOIN campaign_languages l ON l.id = k.campaign_lang_id
             LEFT JOIN error_catalog e ON e.id = m.err
             WHERE m.day = $1 AND m.chunk_id = $2 AND m.n = $3`,
            [key.day, key.chunkId, key.n],
          )
        ).rows[0]
      : undefined;
    if (!key || !info) {
      this.d.log.warn({ account: acct.id, key: ev.key }, 'callback for unknown message dropped');
      return 'gone';
    }

    if (acct.v2.callback_max_rps) await this.bucket.take(acct.id, 1, acct.v2.callback_max_rps);
    const headers: Record<string, string> = {};
    if (acct.v2.callback_token_secret_arn) {
      headers[acct.callback.headerName] = await this.d.secrets.get(acct.v2.callback_token_secret_arn);
    }
    const res = await this.post(info.dlr_url, callbackPayload(acct, ev, info), headers);
    const code = 'status' in res ? res.status : 0;

    if (code >= 200 && code < 300) {
      await this.breaker.record(acct.id, true);
      this.d.metrics?.count('CallbacksSent', 1, { account: acct.id });
      this.d.metrics?.count('CallbacksSent', 1);
      return 'sent';
    }
    const retryable = code === 0 || code >= 500 || code === 408 || code === 429;
    await this.breaker.record(acct.id, !retryable);
    if (retryable && ev.attempt < RETRY_DELAYS.length) {
      await this.d.sender.send(
        callbackQueueName(acct.id),
        { ...ev, attempt: ev.attempt + 1 },
        RETRY_DELAYS[ev.attempt],
      );
      return 'retry';
    }
    // Out of retries, or the client refused it (any other 4xx): flag 16 for replay and reports.
    await this.d.db.query(
      'UPDATE messages SET flags = flags | $4 WHERE day = $1 AND chunk_id = $2 AND n = $3',
      [key.day, key.chunkId, key.n, CALLBACK_FAILED_BIT],
    );
    this.d.log.warn(
      { account: acct.id, key: ev.key, status: ev.status, http: code || ('error' in res ? res.error : '') },
      'callback failed',
    );
    this.d.metrics?.count('CallbacksFailed', 1, { account: acct.id });
    this.d.metrics?.count('CallbacksFailed', 1); // all accounts, for the ops alarm
    return retryable ? 'failed' : 'refused';
  }
}
