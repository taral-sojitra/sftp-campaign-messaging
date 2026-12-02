import type { AccountConfig } from '@scm/config';
import {
  CampaignStatus,
  FileStatus,
  FileType,
  LanguageStatus,
  prefixFromCampaignKey,
  reportDueAt,
} from '@scm/core';
import { dataKeyId } from '@scm/crypto';
import { FileRejection, type MmsgLanguage, parseFileName, parseMmsg } from '@scm/csv';
import type { Db } from '@scm/db';
import { RedisLock, namePatterns, rawFileKey } from '@scm/runtime';
import { FILE_COLUMNS, type FileRow, type ProcessorDeps } from './deps';
import { rejectFile } from './rejections';

const PAIR_LOCK_TTL_MS = 60_000;
const PAIR_LOCK_WAIT_MS = 30_000;
const NEWLINE = 0x0a;

/**
 * Handles one file-event: validates the claimed file, then pairs MMSG and MDN files by
 * campaign key and language. A language with both files becomes READY and gets a
 * split-job. files.status becomes ACCEPTED only after the split-jobs are sent, so a crash
 * at any point is repaired by the event's redelivery: every step below can run twice.
 */
export async function handleFileEvent(d: ProcessorDeps, fileId: number): Promise<void> {
  const { rows } = await d.db.query<FileRow>(`SELECT ${FILE_COLUMNS} FROM files WHERE id = $1`, [fileId]);
  const file = rows[0];
  if (!file || file.status !== FileStatus.CLAIMED) return;
  const acct = await d.accounts.get(file.account_id);
  const parsed = parseFileName(file.name, namePatterns(acct));
  if (!parsed) return rejectFile(d, acct, file, 'F001');
  const key = rawFileKey(file.account_id, file.day, file.sha256, file.name);

  try {
    let languages: MmsgLanguage[] = [];
    if (parsed.type === 'MMSG') {
      languages = parseMmsg(await d.objects.getBytes(key), acct.channel);
    } else {
      const last = await d.objects.lastByte(key);
      if (last === null) throw new FileRejection('F003');
      if (last !== NEWLINE) {
        if (acct.v2.last_line_check === 'reject') throw new FileRejection('F008');
        d.log.warn(
          { account: acct.id, file: file.name },
          'MDN does not end with a line ending (last_line_check=warn)',
        );
      }
    }

    const lock = await RedisLock.acquireWait(
      d.redis,
      `lock:pair:${acct.id}:${file.campaign_key}`,
      PAIR_LOCK_TTL_MS,
      PAIR_LOCK_WAIT_MS,
    );
    if (!lock) throw new Error(`Pairing lock for ${file.campaign_key} is busy; will retry`);
    try {
      const ready = await d.db.tx((tx) =>
        parsed.type === 'MMSG' ? pairMmsg(tx, acct, file, languages) : pairMdn(tx, acct, file),
      );
      for (const id of ready) await d.sender.send('split-jobs', { campaign_lang_id: id });
      await d.db.query('UPDATE files SET status = $2 WHERE id = $1 AND status = $3', [
        file.id,
        FileStatus.ACCEPTED,
        FileStatus.CLAIMED,
      ]);
      d.log.info({ account: acct.id, file: file.name, ready: ready.length }, 'file accepted');
    } finally {
      await lock.release();
    }
  } catch (err) {
    if (err instanceof FileRejection) return rejectFile(d, acct, file, err.code, err.detail);
    throw err;
  }
}

/** The campaign columns that don't depend on the MMSG. */
function campaignBase(acct: AccountConfig, file: FileRow) {
  return {
    channel: acct.channel === 'WhatsApp' ? 2 : 1,
    prefix: prefixFromCampaignKey(file.campaign_key),
    keyId: dataKeyId(acct.orgId, file.day),
    reportDue: reportDueAt(acct.channel, file.day),
  };
}

async function readyLanguages(tx: Db, campaignId: number): Promise<number[]> {
  const { rows } = await tx.query<{ id: number }>(
    'SELECT id FROM campaign_languages WHERE campaign_id = $1 AND status = $2 ORDER BY id',
    [campaignId, LanguageStatus.READY],
  );
  return rows.map((r) => r.id);
}

/**
 * MMSG: fill the waiting placeholder campaign for this key, or create a campaign. Each row
 * becomes a language; languages whose MDN is already here become READY.
 */
async function pairMmsg(
  tx: Db,
  acct: AccountConfig,
  file: FileRow,
  languages: MmsgLanguage[],
): Promise<number[]> {
  const base = campaignBase(acct, file);
  let campaignId = (
    await tx.query<{ id: number }>(
      'SELECT id FROM campaigns WHERE account_id = $1 AND campaign_key = $2 AND mmsg_sha256 = $3',
      [acct.id, file.campaign_key, file.sha256],
    )
  ).rows[0]?.id;
  campaignId ??= (
    await tx.query<{ id: number }>(
      `UPDATE campaigns SET mmsg_sha256 = $3
       WHERE account_id = $1 AND campaign_key = $2 AND mmsg_sha256 IS NULL AND status = $4
       RETURNING id`,
      [acct.id, file.campaign_key, file.sha256, CampaignStatus.WAITING],
    )
  ).rows[0]?.id;
  campaignId ??= (
    await tx.query<{ id: number }>(
      `INSERT INTO campaigns (account_id, campaign_key, mmsg_sha256, day, channel, status, msg_id_prefix, key_id, report_due_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        acct.id,
        file.campaign_key,
        file.sha256,
        file.day,
        base.channel,
        CampaignStatus.WAITING,
        base.prefix,
        base.keyId,
        base.reportDue,
      ],
    )
  ).rows[0]!.id;

  for (const l of languages) {
    await tx.query(
      `INSERT INTO campaign_languages
         (campaign_id, language, lang_code, dlr_url, template, template_id, header, cta, image, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (campaign_id, language) DO UPDATE SET
         lang_code = EXCLUDED.lang_code, dlr_url = EXCLUDED.dlr_url, template = EXCLUDED.template,
         template_id = EXCLUDED.template_id, header = EXCLUDED.header, cta = EXCLUDED.cta, image = EXCLUDED.image,
         status = CASE WHEN campaign_languages.status = $11 THEN $12 ELSE campaign_languages.status END`,
      [
        campaignId,
        l.language,
        acct.channel === 'WhatsApp' ? (acct.v2.language_codes[l.language] ?? null) : null,
        l.dlrUrl,
        l.template,
        l.templateId ?? null,
        l.header ?? null,
        l.cta ?? null,
        l.image ?? null,
        LanguageStatus.WAITING_MDN,
        LanguageStatus.WAITING_MMSG,
        LanguageStatus.READY,
      ],
    );
  }

  // MDN files that arrived while the placeholder already held one for their language.
  const waiting = await tx.query<{ id: number; language: string }>(
    `SELECT f.id, f.language FROM files f
     WHERE f.account_id = $1 AND f.campaign_key = $2 AND f.type = $3 AND f.status = $4
       AND NOT EXISTS (SELECT 1 FROM campaign_languages l WHERE l.mdn_file_id = f.id)
     ORDER BY f.id`,
    [acct.id, file.campaign_key, FileType.MDN, FileStatus.ACCEPTED],
  );
  for (const w of waiting.rows) {
    await tx.query(
      `UPDATE campaign_languages SET mdn_file_id = $3, status = $4
       WHERE campaign_id = $1 AND language = $2 AND mdn_file_id IS NULL AND status = $5`,
      [campaignId, w.language, w.id, LanguageStatus.READY, LanguageStatus.WAITING_MDN],
    );
  }
  return readyLanguages(tx, campaignId);
}

/**
 * MDN: attach to the newest campaign with this key whose language still waits for its MDN.
 * With none, park it on the key's placeholder campaign (WAITING) as WAITING_MMSG. If the
 * placeholder already holds an MDN for this language, the file just waits (ACCEPTED,
 * unattached) until a new MMSG picks it up or the 8:30 PM cut-off rejects it.
 */
async function pairMdn(tx: Db, acct: AccountConfig, file: FileRow): Promise<number[]> {
  const language = file.language!;
  const attached = await tx.query<{ id: number; status: number }>(
    'SELECT id, status FROM campaign_languages WHERE mdn_file_id = $1',
    [file.id],
  );
  if (attached.rows[0]) return attached.rows[0].status === LanguageStatus.READY ? [attached.rows[0].id] : [];

  const target = await tx.query<{ id: number }>(
    `UPDATE campaign_languages SET mdn_file_id = $4, status = $5
     WHERE id = (
       SELECT l.id FROM campaign_languages l JOIN campaigns c ON c.id = l.campaign_id
       WHERE c.account_id = $1 AND c.campaign_key = $2 AND l.language = $3
         AND l.mdn_file_id IS NULL AND l.status = $6
       ORDER BY c.id DESC LIMIT 1
     )
     RETURNING id`,
    [acct.id, file.campaign_key, language, file.id, LanguageStatus.READY, LanguageStatus.WAITING_MDN],
  );
  if (target.rows[0]) return [target.rows[0].id];

  const base = campaignBase(acct, file);
  const placeholder =
    (
      await tx.query<{ id: number }>(
        'SELECT id FROM campaigns WHERE account_id = $1 AND campaign_key = $2 AND mmsg_sha256 IS NULL AND status = $3',
        [acct.id, file.campaign_key, CampaignStatus.WAITING],
      )
    ).rows[0]?.id ??
    (
      await tx.query<{ id: number }>(
        `INSERT INTO campaigns (account_id, campaign_key, mmsg_sha256, day, channel, status, msg_id_prefix, key_id, report_due_at)
         VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8)
         ON CONFLICT ON CONSTRAINT campaigns_key DO NOTHING
         RETURNING id`,
        [
          acct.id,
          file.campaign_key,
          file.day,
          base.channel,
          CampaignStatus.WAITING,
          base.prefix,
          base.keyId,
          base.reportDue,
        ],
      )
    ).rows[0]?.id;
  // A placeholder for this key that is no longer WAITING (rejected at an earlier cut-off)
  // blocks a new one: the file waits unattached and the next cut-off rejects it (F006).
  if (placeholder === undefined) return [];
  await tx.query(
    `INSERT INTO campaign_languages (campaign_id, language, dlr_url, template, mdn_file_id, status)
     VALUES ($1, $2, '', '', $3, $4)
     ON CONFLICT (campaign_id, language) DO NOTHING`,
    [placeholder, language, file.id, LanguageStatus.WAITING_MMSG],
  );
  return [];
}
