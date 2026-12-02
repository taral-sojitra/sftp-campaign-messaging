import { setTimeout as sleep } from 'node:timers/promises';
import { FileStatus, FileType, LanguageStatus, istDay, istNow, istToday, windowSettings } from '@scm/core';
import { ensurePartitions } from '@scm/db';
import { RedisLock } from '@scm/runtime';
import { FILE_COLUMNS, type FileRow, type ProcessorDeps } from './deps';
import { rejectFile, rejectLanguage } from './rejections';

interface WaitingLanguage {
  id: number;
  campaign_id: number;
  language: string;
  status: number;
  account_id: string;
  campaign_key: string;
  day: string;
  mdn_file_id: number | null;
  since: Date | null;
}

export interface MaintenanceResult {
  partitions: number;
  waitAlerts: number;
  rejectedLanguages: number;
  rejectedFiles: number;
}

/**
 * Runs every 5 minutes on one File Processor task (Redis lock):
 * - creates message partitions a week ahead;
 * - alerts on a language waiting for its partner file longer than partner_wait_minutes;
 * - from 8:30 PM, rejects what is still waiting: an MDN with no MMSG row (F006), and an
 *   MMSG language with no MDN. Earlier days' leftovers are rejected at any time.
 */
export async function runMaintenance(d: ProcessorDeps): Promise<MaintenanceResult | null> {
  const lock = await RedisLock.acquire(d.redis, 'lock:fp-maintenance', 4 * 60_000);
  if (!lock) return null;
  try {
    return await maintain(d);
  } finally {
    await lock.release();
  }
}

export async function maintain(d: ProcessorDeps): Promise<MaintenanceResult> {
  const now = istNow();
  const today = istDay(now);
  const result: MaintenanceResult = { partitions: 0, waitAlerts: 0, rejectedLanguages: 0, rejectedFiles: 0 };
  result.partitions = await ensurePartitions(d.db, today, 7);
  const pastCutoff = now >= istToday(windowSettings().pickupCutoff, now);

  const { rows: waiting } = await d.db.query<WaitingLanguage>(
    `SELECT l.id, l.campaign_id, l.language, l.status, c.account_id, c.campaign_key, c.day::text AS day, l.mdn_file_id,
            coalesce(mdn.picked_at, mmsg.picked_at) AS since
     FROM campaign_languages l
     JOIN campaigns c ON c.id = l.campaign_id
     LEFT JOIN files mdn ON mdn.id = l.mdn_file_id
     LEFT JOIN LATERAL (
       SELECT min(f.picked_at) AS picked_at FROM files f
       WHERE f.account_id = c.account_id AND f.type = $3 AND f.campaign_key = c.campaign_key AND f.sha256 = c.mmsg_sha256
     ) mmsg ON true
     WHERE l.status IN ($1, $2)
     ORDER BY l.id`,
    [LanguageStatus.WAITING_MMSG, LanguageStatus.WAITING_MDN, FileType.MMSG],
  );

  for (const w of waiting) {
    const acct = await d.accounts.get(w.account_id);
    const missing = w.status === LanguageStatus.WAITING_MMSG ? 'MMSG' : 'MDN';
    if (w.day < today || pastCutoff) {
      if (w.mdn_file_id !== null) {
        const file = await fileById(d, w.mdn_file_id);
        if (file) await rejectFile(d, acct, file, 'F006', `no MMSG row for ${w.language}`);
        result.rejectedFiles++;
      } else {
        await d.alerter.alertOnce({
          key: `nomdn:${w.id}`,
          subject: `[SFTP campaigns] ${acct.id}: no ${w.language} MDN for ${w.campaign_key}`,
          body: `The MMSG for ${w.campaign_key} has a ${w.language} row, but no ${w.language} MDN file arrived by 8:30 PM IST. That language was rejected.`,
          to: acct.emails,
        });
      }
      await d.db.tx((tx) => rejectLanguage(tx, w.id, w.campaign_id));
      result.rejectedLanguages++;
      continue;
    }
    if (w.since && now.toMillis() - w.since.getTime() > acct.v2.partner_wait_minutes * 60_000) {
      const sent = await d.alerter.alertOnce({
        key: `wait:${w.id}`,
        subject: `[SFTP campaigns] ${acct.id}: ${w.campaign_key} ${w.language} is waiting for its ${missing}`,
        body: `The ${w.language} language of ${w.campaign_key} has waited over ${acct.v2.partner_wait_minutes} minutes for its ${missing} file. It will be rejected if nothing arrives by 8:30 PM IST.`,
        to: acct.emails,
      });
      if (sent) result.waitAlerts++;
    }
  }

  // MDN files that never got a language (a second MDN for a language before its MMSG).
  const { rows: orphans } = await d.db.query<FileRow>(
    `SELECT ${FILE_COLUMNS} FROM files f
     WHERE f.type = $1 AND f.status = $2 AND (f.day < $3 OR $4)
       AND NOT EXISTS (SELECT 1 FROM campaign_languages l WHERE l.mdn_file_id = f.id)`,
    [FileType.MDN, FileStatus.ACCEPTED, today, pastCutoff],
  );
  for (const f of orphans) {
    await rejectFile(d, await d.accounts.get(f.account_id), f, 'F006', `no MMSG row for ${f.language}`);
    result.rejectedFiles++;
  }

  if (result.rejectedLanguages || result.rejectedFiles || result.waitAlerts || result.partitions) {
    d.log.info(result, 'maintenance');
  }
  return result;
}

async function fileById(d: ProcessorDeps, id: number): Promise<FileRow | undefined> {
  return (await d.db.query<FileRow>(`SELECT ${FILE_COLUMNS} FROM files WHERE id = $1`, [id])).rows[0];
}

export async function runMaintenanceLoop(d: ProcessorDeps, signal: AbortSignal, everyMs = 5 * 60_000) {
  while (!signal.aborted) {
    await runMaintenance(d).catch((err) => d.log.error({ err }, 'maintenance failed'));
    await sleep(everyMs, undefined, { signal }).catch(() => {});
  }
}
