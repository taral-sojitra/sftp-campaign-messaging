import { CampaignStatus, ChunkStatus, LanguageStatus } from '@scm/core';
import type { Db } from './sql';

/**
 * A RUNNING campaign is DONE when every chunk is DONE or REJECTED and no language still
 * waits for a file or a split. Pass an id after finishing one of its chunks, or nothing to
 * sweep every running campaign (the Pacer does, for campaigns whose languages had no rows).
 * A campaign that already has a report (resumed after it was written) gets report_dirty,
 * so the Report Builder rewrites it.
 */
export async function markCampaignsDone(db: Db, campaignId?: number): Promise<number[]> {
  const { rows } = await db.query<{ id: number }>(
    `UPDATE campaigns c SET status = $1, report_dirty = (c.report_written_at IS NOT NULL)
     WHERE c.status = $2 AND ($3::int IS NULL OR c.id = $3)
       AND NOT EXISTS (SELECT 1 FROM chunks k WHERE k.campaign_id = c.id AND k.status NOT IN ($4, $5))
       AND NOT EXISTS (SELECT 1 FROM campaign_languages l WHERE l.campaign_id = c.id AND l.status IN ($6, $7, $8))
     RETURNING c.id`,
    [
      CampaignStatus.DONE,
      CampaignStatus.RUNNING,
      campaignId ?? null,
      ChunkStatus.DONE,
      ChunkStatus.REJECTED,
      LanguageStatus.WAITING_MMSG,
      LanguageStatus.WAITING_MDN,
      LanguageStatus.READY,
    ],
  );
  return rows.map((r) => r.id);
}
