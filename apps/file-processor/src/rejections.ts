import type { AccountConfig } from '@scm/config';
import { CampaignStatus, ChunkStatus, FileStatus, LanguageStatus, folderDateOfDay } from '@scm/core';
import { type FileCode, REJECTIONS, codeNumber, errorFileCsv, errorFileName } from '@scm/csv';
import type { Db } from '@scm/db';
import { reportFolder } from '@scm/runtime';
import type { FileRow, ProcessorDeps } from './deps';

/**
 * A rejected file: <file>_ERROR.csv in the client's reports folder (best effort: a write
 * failure is logged and mentioned in the alert, it doesn't block the rejection), an alert
 * email once, and files.status = REJECTED.
 */
export async function rejectFile(
  d: ProcessorDeps,
  acct: AccountConfig,
  file: FileRow,
  code: FileCode,
  detail?: string,
): Promise<void> {
  const out = reportFolder(acct, folderDateOfDay(file.day));
  let written: string | null = null;
  if (out) {
    const session = await d.connect(acct).catch((err) => {
      d.log.error({ err, account: acct.id }, 'SFTP connect for error file failed');
      return null;
    });
    if (session) {
      const path = `${out}/${errorFileName(file.name)}`;
      try {
        await session.writeFile(path, errorFileCsv(code, detail));
        written = path;
      } catch (err) {
        d.log.error({ err, account: acct.id, file: file.name }, 'error file write failed');
      } finally {
        await session.close();
      }
    }
  }
  const reason = detail ? `${REJECTIONS[code]}: ${detail}` : REJECTIONS[code];
  await d.alerter.alertOnce({
    key: `${code}:${acct.id}:${file.day}:${file.name}`,
    subject: `[SFTP campaigns] ${acct.id}: ${file.name} rejected (${code})`,
    body:
      `The file ${file.name} (${file.day}) was rejected: ${code} ${reason}.\n` +
      (written ? `The error file is at ${written}.` : 'No error file was written to the client folder.'),
    to: acct.emails,
  });
  await d.db.query('UPDATE files SET status = $2, error_code = $3 WHERE id = $1 AND status <> $2', [
    file.id,
    FileStatus.REJECTED,
    codeNumber(code),
  ]);
  d.log.warn({ account: acct.id, file: file.name, code }, 'file rejected');
  d.metrics?.count('FilesRejected', 1, { account: acct.id, code });
}

/** A language that can't be sent: its chunks and itself REJECTED, then the campaign settled. */
export async function rejectLanguage(db: Db, langId: number, campaignId: number): Promise<void> {
  await db.query('UPDATE chunks SET status = $2 WHERE campaign_lang_id = $1 AND status = $3', [
    langId,
    ChunkStatus.REJECTED,
    ChunkStatus.PENDING,
  ]);
  await db.query('UPDATE campaign_languages SET status = $2 WHERE id = $1', [
    langId,
    LanguageStatus.REJECTED,
  ]);
  await settleCampaign(db, campaignId);
}

/** A campaign whose every language was rejected is REJECTED itself. */
export async function settleCampaign(db: Db, campaignId: number): Promise<void> {
  await db.query(
    `UPDATE campaigns SET status = $2
     WHERE id = $1 AND status IN ($3, $4)
       AND NOT EXISTS (SELECT 1 FROM campaign_languages WHERE campaign_id = $1 AND status <> $5)`,
    [
      campaignId,
      CampaignStatus.REJECTED,
      CampaignStatus.WAITING,
      CampaignStatus.RUNNING,
      LanguageStatus.REJECTED,
    ],
  );
}
