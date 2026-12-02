import { type AccountConfig, accountTps, chunkSize } from '@scm/config';
import {
  CampaignStatus,
  ChunkStatus,
  LanguageStatus,
  channelName,
  formatRef,
  istNow,
  windowEnd,
  windowStart,
} from '@scm/core';
import { type Subkeys, encodeVars, encrypt } from '@scm/crypto';
import {
  FileRejection,
  type MdnColumns,
  type RowCode,
  type RowContext,
  codeNumber,
  readMdn,
  resolveMdnColumns,
  validateRow,
} from '@scm/csv';
import type { Database, Db } from '@scm/db';
import { RedisLock, rawFileKey } from '@scm/runtime';
import { FILE_COLUMNS, type FileRow, type ProcessorDeps } from './deps';
import { rejectFile, rejectLanguage, settleCampaign } from './rejections';

const SPLIT_LOCK_TTL_MS = 15 * 60_000;
const REJECTED_BATCH = 1000;

interface LanguageRow {
  id: number;
  campaign_id: number;
  language: string;
  lang_code: string | null;
  template: string;
  cta: string | null;
  image: string | null;
  mdn_file_id: number;
  status: number;
  account_id: string;
  day: string;
  channel: number;
  msg_id_prefix: string | null;
  key_id: string;
}

interface Accepted {
  rowNo: number;
  msisdn: string;
  sftpMsgId: string;
  key: string;
  raw: string | null;
  vars: string[];
  cta?: string;
  image?: string;
}

interface Rejected {
  rowNo: number;
  msisdn: string | null;
  sftpMsgId: string | null;
  code: RowCode;
}

export interface SplitResult {
  rows: number;
  accepted: number;
  rejected: number;
  chunks: number;
  admitted: boolean;
}

/**
 * Handles one split-job: streams the language's MDN file, validates every row, and saves
 * accepted rows as chunks of encrypted messages. Each chunk commits on its own with its
 * duplicate (R003) rows, keyed by (campaign_lang_id, seq), so a retry skips the chunks
 * that are already saved and never sends a row twice. Rows are grouped by validation
 * result only, so a retry cuts exactly the same chunks.
 */
export async function splitLanguage(d: ProcessorDeps, langId: number): Promise<SplitResult | null> {
  const lock = await RedisLock.acquire(d.redis, `lock:split:${langId}`, SPLIT_LOCK_TTL_MS);
  if (!lock) return null; // another task is splitting it; its own message retries if it fails
  const keepAlive = setInterval(() => void lock.extend(SPLIT_LOCK_TTL_MS).catch(() => {}), 60_000);
  try {
    const lang = (
      await d.db.query<LanguageRow>(
        `SELECT l.id, l.campaign_id, l.language, l.lang_code, l.template, l.cta, l.image, l.mdn_file_id, l.status,
                c.account_id, c.day::text AS day, c.channel, c.msg_id_prefix::text AS msg_id_prefix, c.key_id
         FROM campaign_languages l JOIN campaigns c ON c.id = l.campaign_id
         WHERE l.id = $1`,
        [langId],
      )
    ).rows[0];
    if (!lang || lang.status !== LanguageStatus.READY) return null;
    const file = (
      await d.db.query<FileRow>(`SELECT ${FILE_COLUMNS} FROM files WHERE id = $1`, [lang.mdn_file_id])
    ).rows[0]!;
    const acct = await d.accounts.get(lang.account_id);
    try {
      return await split(d, acct, lang, file);
    } catch (err) {
      if (!(err instanceof FileRejection)) throw err;
      await rejectFile(d, acct, file, err.code, err.detail);
      await d.db.tx((tx) => rejectLanguage(tx, lang.id, lang.campaign_id));
      return null;
    }
  } finally {
    clearInterval(keepAlive);
    await lock.release();
  }
}

async function split(
  d: ProcessorDeps,
  acct: AccountConfig,
  lang: LanguageRow,
  file: FileRow,
): Promise<SplitResult> {
  const channel = channelName(lang.channel);
  const tps = accountTps(acct);
  const size = chunkSize(tps, d.settings());
  const { id: keyId, keys } = await d.keyring.forWrite(acct.orgId, lang.day);
  if (keyId !== lang.key_id)
    throw new Error(`Campaign ${lang.campaign_id} expects key ${lang.key_id}, got ${keyId}`);
  const waBodyParams =
    channel === 'WhatsApp'
      ? (
          await d.db.query<{ body_params: number }>(
            'SELECT body_params FROM wa_templates WHERE account_id = $1 AND name = $2 AND lang_code = $3',
            [acct.id, lang.template, lang.lang_code ?? ''],
          )
        ).rows[0]?.body_params
      : undefined;

  let cols: MdnColumns | undefined;
  let ctx: RowContext | undefined;
  let rowNo = 0;
  let seq = 0;
  let pending: Accepted[] = [];
  let rejected: Rejected[] = [];
  const flushRejected = async () => {
    if (rejected.length) await insertRejected(d.db, lang.id, rejected);
    rejected = [];
  };
  const flushChunk = async () => {
    if (pending.length) await saveChunk(d.db, lang, acct.id, seq++, pending, keys);
    pending = [];
  };

  const stream = await d.objects.getStream(rawFileKey(file.account_id, file.day, file.sha256, file.name));
  for await (const ev of readMdn(stream)) {
    if (ev.type === 'header') {
      const max = d.settings().mdnMaxColumns[channel === 'SMS' ? 'sms' : 'whatsapp'];
      if (ev.columns.length > max)
        throw new FileRejection('F009', `${ev.columns.length} columns, limit ${max}`);
      cols = resolveMdnColumns(ev.columns, channel, lang.template);
      ctx = {
        channel,
        cols,
        accountId: acct.id,
        campaignPrefix: lang.msg_id_prefix,
        checkMsgIdPrefix: acct.v2.check_msg_id_prefix,
        smsTemplate: lang.template,
        ...(lang.cta ? { mmsgCta: lang.cta } : {}),
        ...(lang.image ? { mmsgImage: lang.image } : {}),
        ...(waBodyParams !== undefined ? { waBodyParams } : {}),
      };
      await d.db.query('UPDATE campaign_languages SET var_names = $2 WHERE id = $1', [
        lang.id,
        cols.vars.map((v) => v.name),
      ]);
    } else if (ev.type === 'row') {
      rowNo++;
      const r = validateRow(ev.values, ctx!);
      if (r.ok) {
        pending.push({
          rowNo,
          msisdn: r.msisdn,
          sftpMsgId: r.sftpMsgId,
          key: r.stored.key,
          raw: r.stored.raw,
          vars: r.vars,
          ...(r.cta !== undefined ? { cta: r.cta } : {}),
          ...(r.image !== undefined ? { image: r.image } : {}),
        });
        if (pending.length === size) await flushChunk();
      } else {
        rejected.push({ rowNo, msisdn: r.msisdn || null, sftpMsgId: r.sftpMsgId || null, code: r.code });
      }
    } else if (ev.type === 'bad') {
      rowNo++;
      rejected.push({
        rowNo,
        msisdn: cols ? (ev.values[cols.mobile] ?? null) : null,
        sftpMsgId: cols ? (ev.values[cols.msgId] ?? null) : null,
        code: ev.code,
      });
    }
    if (rejected.length >= REJECTED_BATCH) await flushRejected();
  }
  await flushChunk();
  await flushRejected();

  return finish(d, acct, lang, rowNo, seq, tps);
}

/** One chunk and its messages in one transaction; R003 for IDs already used today. */
async function saveChunk(
  db: Database,
  lang: LanguageRow,
  accountId: string,
  seq: number,
  rows: Accepted[],
  keys: Subkeys,
) {
  await db.tx(async (tx) => {
    const chunk = await tx.query<{ id: number }>(
      `INSERT INTO chunks (campaign_id, campaign_lang_id, seq, account_id, day, size)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (campaign_lang_id, seq) DO NOTHING
       RETURNING id`,
      [lang.campaign_id, lang.id, seq, accountId, lang.day, rows.length],
    );
    const chunkId = chunk.rows[0]?.id;
    if (chunkId === undefined) return; // saved by an earlier attempt

    // Duplicates: within this chunk, or already in today's partition (earlier chunks,
    // other campaigns). Numbering only the rest keeps n contiguous.
    const used = new Set(
      (
        await tx.query<{ sftp_key: string }>(
          'SELECT sftp_key::text FROM messages WHERE day = $1 AND sftp_key = ANY($2::uuid[])',
          [lang.day, rows.map((r) => r.key)],
        )
      ).rows.map((r) => r.sftp_key),
    );
    const keep: Accepted[] = [];
    const dups: Accepted[] = [];
    for (const r of rows) {
      if (used.has(r.key)) dups.push(r);
      else {
        used.add(r.key);
        keep.push(r);
      }
    }

    const inserted = new Set<number>();
    if (keep.length) {
      const payloads = keep.map((r, n) =>
        encrypt(
          keys,
          formatRef({ day: lang.day, chunkId, n }),
          encodeVars({
            vars: r.vars,
            ...(r.cta !== undefined ? { cta: r.cta } : {}),
            ...(r.image !== undefined ? { image: r.image } : {}),
          }),
        ).toString('hex'),
      );
      const res = await tx.query<{ n: number }>(
        `INSERT INTO messages (msisdn, sftp_key, day, chunk_id, n, payload, sftp_raw)
         SELECT m, k, $1::date, $2::int, n, decode(p, 'hex'), r
         FROM unnest($3::bigint[], $4::uuid[], $5::smallint[], $6::text[], $7::text[]) AS t(m, k, n, p, r)
         ON CONFLICT (day, sftp_key) DO NOTHING
         RETURNING n`,
        [
          lang.day,
          chunkId,
          keep.map((r) => r.msisdn),
          keep.map((r) => r.key),
          keep.map((_, n) => n),
          payloads,
          keep.map((r) => r.raw),
        ],
      );
      for (const row of res.rows) inserted.add(row.n);
      // A concurrent insert of the same ID between the check and the insert: also R003.
      keep.forEach((r, n) => {
        if (!inserted.has(n)) dups.push(r);
      });
    }
    if (dups.length) {
      await insertRejected(
        tx,
        lang.id,
        dups.map((r) => ({
          rowNo: r.rowNo,
          msisdn: r.msisdn,
          sftpMsgId: r.sftpMsgId,
          code: 'R003' as const,
        })),
      );
    }
    if (inserted.size !== rows.length) {
      await tx.query(
        'UPDATE chunks SET size = $2::int, status = CASE WHEN $2::int = 0 THEN $3 ELSE status END WHERE id = $1',
        [chunkId, inserted.size, ChunkStatus.DONE],
      );
    }
  });
}

async function insertRejected(db: Db, langId: number, rows: Rejected[]) {
  await db.query(
    `INSERT INTO rejected_rows (campaign_lang_id, row_no, msisdn, sftp_msg_id, code)
     SELECT $1, r, m, s, c FROM unnest($2::int[], $3::text[], $4::text[], $5::smallint[]) AS t(r, m, s, c)
     ON CONFLICT DO NOTHING`,
    [
      langId,
      rows.map((r) => r.rowNo),
      rows.map((r) => r.msisdn),
      rows.map((r) => r.sftpMsgId),
      rows.map((r) => codeNumber(r.code)),
    ],
  );
}

/**
 * Counts, then admission: when the account's unsent messages can't all go out at its TPS
 * before the window closes, alert; with admission=reject, reject this language instead.
 */
async function finish(
  d: ProcessorDeps,
  acct: AccountConfig,
  lang: LanguageRow,
  rows: number,
  chunks: number,
  tps: number,
): Promise<SplitResult> {
  const counts = (
    await d.db.query<{ rejected: number; accepted: number; unsent: number }>(
      `SELECT
         (SELECT count(*)::int FROM rejected_rows WHERE campaign_lang_id = $1) AS rejected,
         (SELECT coalesce(sum(size), 0)::int FROM chunks WHERE campaign_lang_id = $1) AS accepted,
         (SELECT coalesce(sum(size - cursor - 1), 0)::int FROM chunks WHERE account_id = $2 AND status < $3) AS unsent`,
      [lang.id, acct.id, ChunkStatus.DONE],
    )
  ).rows[0]!;

  const nowIst = istNow();
  const start = nowIst < windowStart(nowIst) ? windowStart(nowIst) : nowIst;
  const finishAt = start.plus({ seconds: Math.ceil(counts.unsent / tps) });
  const late = finishAt > windowEnd(nowIst);
  const admitted = !(late && acct.v2.admission === 'reject');
  if (late) {
    await d.alerter.alertOnce({
      key: `admission:${acct.id}:${lang.id}`,
      subject: `[SFTP campaigns] ${acct.id}: ${lang.language} won't finish by 9 PM${admitted ? '' : ' (rejected)'}`,
      body:
        `${counts.unsent} unsent messages at ${tps}/s would finish at ${finishAt.toFormat('HH:mm')} IST, after the ` +
        `${windowEnd(nowIst).toFormat('HH:mm')} window close. ` +
        (admitted
          ? 'Messages still queued at the close will be reported as STOP.'
          : 'The language was rejected (admission = reject).'),
      to: acct.emails,
    });
  }

  await d.db.tx(async (tx) => {
    await tx.query(
      'UPDATE campaign_languages SET rows_total = $2, rows_rejected = $3, status = $4 WHERE id = $1',
      [lang.id, rows, counts.rejected, admitted ? LanguageStatus.SENDING : LanguageStatus.READY],
    );
    if (!admitted) return rejectLanguage(tx, lang.id, lang.campaign_id);
    await tx.query(
      `UPDATE campaigns SET
         status = CASE WHEN status = $2 THEN $3 ELSE status END,
         projected_finish_at = greatest(projected_finish_at, $4::timestamptz)
       WHERE id = $1`,
      [lang.campaign_id, CampaignStatus.WAITING, CampaignStatus.RUNNING, finishAt.toJSDate()],
    );
    // A client stopped or rejected the campaign before this language was split: its new
    // chunks follow the campaign, so they report as STOP or REJECTED, not QUEUED.
    await tx.query(
      `UPDATE chunks k SET status = CASE c.status WHEN $3 THEN $4::smallint ELSE $5::smallint END
       FROM campaigns c
       WHERE k.campaign_lang_id = $1 AND k.status = $6 AND c.id = $2 AND c.status IN ($3, $7)`,
      [
        lang.id,
        lang.campaign_id,
        CampaignStatus.STOPPED,
        ChunkStatus.STOPPED,
        ChunkStatus.REJECTED,
        ChunkStatus.PENDING,
        CampaignStatus.REJECTED,
      ],
    );
    await settleCampaign(tx, lang.campaign_id);
  });

  const result = { rows, accepted: counts.accepted, rejected: counts.rejected, chunks, admitted };
  d.log.info(
    {
      account: acct.id,
      campaign: lang.campaign_id,
      language: lang.language,
      ...result,
      finishAt: finishAt.toISO(),
    },
    'language split',
  );
  d.metrics?.count('MessagesQueued', counts.accepted, { account: acct.id });
  d.metrics?.count('RowsRejected', counts.rejected, { account: acct.id });
  return result;
}
