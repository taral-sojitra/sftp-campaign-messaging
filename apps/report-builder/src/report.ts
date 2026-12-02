import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AccountConfig } from '@scm/config';
import {
  FINAL_COUNT_SLOTS,
  type ChannelName,
  channelName,
  finalCountSlot,
  folderDateOfDay,
  formatRef,
  now,
  reportStatus,
} from '@scm/core';
import { type Subkeys, decodeVars, decrypt } from '@scm/crypto';
import {
  REJECTIONS,
  type ReportFormat,
  type ReportRow,
  codeFromNumber,
  fillSms,
  reportHeader,
  reportLine,
  summaryCounts,
  summaryCsv,
} from '@scm/csv';
import type { Database } from '@scm/db';
import type { Logger, Metrics } from '@scm/observability';
import {
  type Mailer,
  type ObjectStore,
  type QueueSender,
  type Redis,
  RedisLock,
  reportFolder,
} from '@scm/runtime';
import type { SftpSession } from '@scm/sftp';

export interface ReportDeps {
  db: Database;
  redis: Redis;
  objects: ObjectStore;
  sender: QueueSender;
  mailer: Mailer;
  accounts: { get(id: string): Promise<AccountConfig> };
  keyring: { forRead(id: string): Promise<Subkeys> };
  connect(acct: AccountConfig): Promise<SftpSession>;
  log: Logger;
  metrics?: Metrics;
}

interface Campaign {
  id: number;
  account_id: string;
  campaign_key: string;
  day: string;
  channel: number;
  key_id: string;
  has_mmsg: boolean;
}

interface Language {
  id: number;
  language: string;
  template: string;
  template_id: string | null;
  header: string | null;
  var_names: string[] | null;
  rows_rejected: number | null;
  picked_at: Date | null;
}

interface Chunk {
  id: number;
  campaign_lang_id: number;
  status: number;
  created_at: Date;
}

interface MessageRow {
  n: number;
  msisdn: string;
  payload: Buffer;
  status: number;
  submit_id: string | null;
  submit_at: Date | null;
  done_at: Date | null;
  code: string | null;
  description: string | null;
}

export interface ReportResult {
  path: string;
  rows: number;
  rejectedRows: number;
  emailed: boolean;
}

const LOCK_TTL_MS = 30 * 60_000;

/**
 * Every 5 minutes: queue a report-job for each campaign (with an MMSG) whose report is due
 * and not written, or written but dirty (resumed and finished later). A Redis flag stops
 * the same campaign being queued again while its job runs.
 */
export async function sweepReports(d: ReportDeps): Promise<number[]> {
  const { rows } = await d.db.query<{ id: number }>(
    `SELECT id FROM campaigns
     WHERE mmsg_sha256 IS NOT NULL AND ((report_written_at IS NULL AND report_due_at <= $1) OR report_dirty)
     ORDER BY report_due_at LIMIT 500`,
    [now()],
  );
  const queued: number[] = [];
  for (const { id } of rows) {
    if ((await d.redis.set(`report:queued:${id}`, '1', 'EX', 1800, 'NX')) !== 'OK') continue;
    await d.sender.send('report-jobs', { campaign_id: id });
    queued.push(id);
  }
  if (queued.length) d.log.info({ campaigns: queued }, 'reports queued');

  // Reports still unwritten 15 minutes after they were due (LLD: "not written by 23:45").
  const { rows: overdue } = await d.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM campaigns
     WHERE mmsg_sha256 IS NOT NULL AND report_written_at IS NULL AND report_due_at <= $1`,
    [new Date(now().getTime() - OVERDUE_MS)],
  );
  d.metrics?.gauge('ReportsOverdue', overdue[0]?.n ?? 0);
  if (overdue[0]?.n) d.log.warn({ overdue: overdue[0].n }, 'reports overdue');
  return queued;
}

const OVERDUE_MS = 15 * 60_000;

/**
 * One campaign's report, in today's format: recount exact totals into final_counts, write
 * rows newest first (chunks by descending id, rows by descending n), then the rows that
 * failed validation as REJECTED. Copy to S3, upload to the client's reports folder as
 * .part and rename, email the summary, and record report_written_at. Safe to repeat: the
 * file is replaced, and the email goes out again only if the totals changed.
 */
export async function buildReport(d: ReportDeps, campaignId: number): Promise<ReportResult | null> {
  const lock = await RedisLock.acquire(d.redis, `lock:report:${campaignId}`, LOCK_TTL_MS);
  if (!lock) return null;
  const tmp = join(tmpdir(), `scm-report-${randomUUID()}.csv`);
  try {
    const campaign = (
      await d.db.query<Campaign>(
        `SELECT id, account_id, campaign_key, day::text AS day, channel, key_id, mmsg_sha256 IS NOT NULL AS has_mmsg
         FROM campaigns WHERE id = $1`,
        [campaignId],
      )
    ).rows[0];
    if (!campaign?.has_mmsg) return null;
    const acct = await d.accounts.get(campaign.account_id);
    const channel = channelName(campaign.channel);
    const format: ReportFormat = { timeMode: acct.v2.report_time_mode, eol: '\n' };

    const languages = (
      await d.db.query<Language>(
        `SELECT l.id, l.language, l.template, l.template_id, l.header, l.var_names, l.rows_rejected, f.picked_at
         FROM campaign_languages l LEFT JOIN files f ON f.id = l.mdn_file_id
         WHERE l.campaign_id = $1 AND l.template <> '' ORDER BY l.id`,
        [campaignId],
      )
    ).rows;
    const byLang = new Map(languages.map((l) => [l.id, l]));
    const chunks = (
      await d.db.query<Chunk>(
        'SELECT id, campaign_lang_id, status, created_at FROM chunks WHERE campaign_id = $1 ORDER BY id DESC',
        [campaignId],
      )
    ).rows.filter((c) => byLang.has(c.campaign_lang_id));

    const finalCounts = await recount(d, campaign, languages, chunks);
    const keys = channel === 'SMS' ? await d.keyring.forRead(campaign.key_id) : null;
    const senderId = (l: Language) =>
      channel === 'SMS' ? (l.header ?? '') : (acct.v2.kaleyra?.whatsapp_number ?? '');

    const out = createWriteStream(tmp, { encoding: 'utf8' });
    const write = async (s: string) => {
      if (!out.write(s)) await once(out, 'drain');
    };
    await write(reportHeader(format));
    let rows = 0;
    for (const chunk of chunks) {
      const lang = byLang.get(chunk.campaign_lang_id)!;
      const { rows: messages } = await d.db.query<MessageRow>(
        `SELECT m.n, m.msisdn::text AS msisdn, m.payload, m.status, m.submit_id, m.submit_at, m.done_at,
                e.code, e.description
         FROM messages m LEFT JOIN error_catalog e ON e.id = m.err
         WHERE m.day = $1 AND m.chunk_id = $2 ORDER BY m.n DESC`,
        [campaign.day, chunk.id],
      );
      for (const m of messages) {
        const status = reportStatus(m.status, chunk.status);
        const row: ReportRow = {
          senderId: senderId(lang),
          submitId: m.submit_id,
          message: keys ? smsText(keys, lang, campaign.day, chunk.id, m) : lang.template,
          channel,
          createdAt: m.submit_at ?? chunk.created_at,
          templateId: lang.template_id,
          contacts: m.msisdn,
          campaignName: campaign.campaign_key,
          status,
          submitAt: m.submit_at,
          doneAt: m.done_at,
          errorCode: status === 'FAILED' ? m.code : null,
          errorDescription: channel === 'SMS' || status === 'FAILED' ? m.description : null,
        };
        await write(reportLine(row, format));
        rows++;
      }
    }
    let rejectedRows = 0;
    for (const lang of languages) {
      const { rows: rejected } = await d.db.query<{ msisdn: string | null; code: number }>(
        'SELECT msisdn, code FROM rejected_rows WHERE campaign_lang_id = $1 ORDER BY row_no',
        [lang.id],
      );
      for (const r of rejected) {
        const code = codeFromNumber(r.code);
        await write(
          reportLine(
            {
              senderId: senderId(lang),
              submitId: null,
              message: lang.template, // the row's values weren't kept, so the text can't be filled
              channel,
              createdAt: lang.picked_at ?? now(),
              templateId: lang.template_id,
              contacts: r.msisdn ?? '',
              campaignName: campaign.campaign_key,
              status: 'REJECTED',
              errorCode: code,
              errorDescription: REJECTIONS[code],
            },
            format,
          ),
        );
        rejectedRows++;
      }
    }
    out.end();
    await once(out, 'close');

    const fdate = folderDateOfDay(campaign.day);
    const name = `${campaign.campaign_key}_Report.csv`;
    await d.objects.putFile(`reports/${acct.id}/${fdate}/${name}`, tmp);
    const folder = reportFolder(acct, fdate);
    const path = `${folder}/${name}`;
    const session = await d.connect(acct);
    try {
      // Written under a temporary name and renamed, so the client never reads half a report.
      await session.upload(tmp, `${path}.part`);
      await session.remove(path);
      await session.rename(`${path}.part`, path);
    } finally {
      await session.close();
    }

    const emailed = await emailSummary(d, acct, campaign, channel, languages, finalCounts, path);
    await d.db.query('UPDATE campaigns SET report_written_at = $2, report_dirty = false WHERE id = $1', [
      campaignId,
      now(),
    ]);
    d.log.info({ campaign: campaignId, account: acct.id, rows, rejectedRows, path }, 'report written');
    d.metrics?.count('ReportsWritten', 1, { account: acct.id });
    return { path, rows, rejectedRows, emailed };
  } finally {
    await rm(tmp, { force: true });
    await lock.release();
    await d.redis.del(`report:queued:${campaignId}`);
  }
}

function smsText(keys: Subkeys, lang: Language, day: string, chunkId: number, m: MessageRow): string {
  const { vars } = decodeVars(decrypt(keys, formatRef({ day, chunkId, n: m.n }), m.payload));
  const names = lang.var_names ?? [];
  return fillSms(lang.template, Object.fromEntries(names.map((n, i) => [n, vars[i] ?? ''])));
}

/** Exact totals per language, saved to final_counts: one slot per status code, then STOP. */
async function recount(d: ReportDeps, c: Campaign, languages: Language[], chunks: Chunk[]) {
  const chunkStatus = new Map(chunks.map((k) => [k.id, k.status]));
  const result = new Map<number, number[]>();
  for (const lang of languages) {
    const ids = chunks.filter((k) => k.campaign_lang_id === lang.id).map((k) => k.id);
    const counts = Array<number>(FINAL_COUNT_SLOTS).fill(0);
    if (ids.length) {
      const { rows } = await d.db.query<{ chunk_id: number; status: number; n: number }>(
        `SELECT chunk_id, status, count(*)::int AS n FROM messages
         WHERE day = $1 AND chunk_id = ANY($2::int[]) GROUP BY chunk_id, status`,
        [c.day, ids],
      );
      for (const r of rows) counts[finalCountSlot(r.status, chunkStatus.get(r.chunk_id)!)]! += r.n;
    }
    await d.db.query('UPDATE campaign_languages SET final_counts = $2 WHERE id = $1', [lang.id, counts]);
    result.set(lang.id, counts);
  }
  return result;
}

/** The summary email, once per distinct summary (a rewrite with the same totals isn't resent). */
async function emailSummary(
  d: ReportDeps,
  acct: AccountConfig,
  c: Campaign,
  channel: ChannelName,
  languages: Language[],
  finalCounts: Map<number, number[]>,
  path: string,
): Promise<boolean> {
  if (!acct.emails.length) return false;
  const list = languages.map((l) => ({
    language: l.language,
    finalCounts: finalCounts.get(l.id)!,
    invalidRows: l.rows_rejected ?? 0,
  }));
  const csv = summaryCsv(c.campaign_key, channel, list);
  const key = `mailed:report:${c.id}:${createHash('sha1').update(csv).digest('hex')}`;
  if ((await d.redis.set(key, '1', 'EX', 7 * 86_400, 'NX')) !== 'OK') return false;
  const all = list
    .map((l) => summaryCounts(l.finalCounts, l.invalidRows))
    .reduce((a, b) => {
      for (const k of Object.keys(a) as (keyof typeof a)[]) a[k] += b[k];
      return a;
    });
  const text = [
    `Report for ${c.campaign_key} (${channel}), ${folderDateOfDay(c.day)}.`,
    `File: ${path}`,
    '',
    `Total rows: ${all.total} (invalid: ${all.invalid})`,
    `Submitted: ${all.submitted}  Sent: ${all.sent}  Delivered: ${all.delivered}  Read: ${all.read}`,
    `Failed: ${all.failed}  Stop: ${all.stop}  Rejected: ${all.rejected}`,
    '',
    'The summary per language is attached.',
    '',
  ].join('\n');
  try {
    await d.mailer.send({
      to: acct.emails,
      subject: `Campaign report: ${c.campaign_key} (${channel})`,
      text,
      attachments: [
        { filename: `${c.campaign_key}_Summary.csv`, content: csv, contentType: 'text/csv; charset=UTF-8' },
      ],
    });
    return true;
  } catch (err) {
    await d.redis.del(key);
    throw err;
  }
}
