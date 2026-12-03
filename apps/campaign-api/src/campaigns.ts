import {
  AuditAction,
  CampaignStatus,
  ChunkStatus,
  FileStatus,
  FileType,
  LanguageStatus,
  MessageStatus,
  STOP_SLOT,
  channelName,
  folderDateOfDay,
  inSendWindow,
  now,
} from '@scm/core';
import { REJECTIONS, codeFromNumber } from '@scm/csv';
import type { Database, Db } from '@scm/db';
import { type Redis, writeCampaignStates } from '@scm/runtime';
import { ApiError, notFound } from './errors';

const nameOf = <T extends Record<string, number>>(codes: T) => {
  const names = Object.fromEntries(Object.entries(codes).map(([k, v]) => [v, k]));
  return (code: number) => (names[code] ?? 'UNKNOWN') as keyof T & string;
};
export const campaignStatusName = nameOf(CampaignStatus);
const languageStatusName = nameOf(LanguageStatus);
const fileStatusName = nameOf(FileStatus);
const auditActionName = nameOf(AuditAction);
const statusByName = new Map(Object.entries(CampaignStatus));

/** Message counts for one language or a whole campaign. */
export interface Counts {
  /** Rows in the MDN file(s). */
  total: number;
  /** Rows that passed validation. */
  accepted: number;
  /** Rows that failed validation, plus rows of a rejected language or campaign. */
  rejected: number;
  /** Accepted, not handed to Kaleyra yet. */
  queued: number;
  /** Handed to Kaleyra, no DLR yet (includes the few whose submit result is unknown). */
  submitted: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  /** Not sent because the campaign was stopped (by the client or the 9 PM close). */
  stopped: number;
}

const FIELDS = [
  'total',
  'accepted',
  'rejected',
  'queued',
  'submitted',
  'sent',
  'delivered',
  'read',
  'failed',
  'stopped',
] as const;
const zero = (): Counts => Object.fromEntries(FIELDS.map((f) => [f, 0])) as unknown as Counts;
function add(into: Counts, c: Counts) {
  for (const f of FIELDS) into[f] += c[f];
}

interface CampaignRow {
  id: number;
  campaign_key: string;
  day: string;
  channel: number;
  status: number;
  mmsg_sha256: Buffer | null;
  projected_finish_at: Date | null;
  report_due_at: Date;
  report_written_at: Date | null;
  report_dirty: boolean;
}

interface LanguageRow {
  id: number;
  campaign_id: number;
  language: string;
  lang_code: string | null;
  template: string;
  template_id: string | null;
  header: string | null;
  mdn_file_id: number | null;
  status: number;
  rows_total: number | null;
  rows_rejected: number | null;
  final_counts: number[] | null;
}

const CAMPAIGN_COLUMNS = `id, campaign_key, day::text AS day, channel, status, mmsg_sha256, projected_finish_at,
  report_due_at, report_written_at, report_dirty`;

/** Which buttons apply to a campaign in this status. Resume also needs the window and an unpaused account. */
function actions(status: number) {
  return {
    stop: status === CampaignStatus.RUNNING || status === CampaignStatus.PAUSED,
    resume: status === CampaignStatus.STOPPED || status === CampaignStatus.PAUSED,
    reject: status !== CampaignStatus.DONE && status !== CampaignStatus.REJECTED,
  };
}

/** dd-mm-yyyy (the folder and API format) to yyyy-mm-dd, or null if it isn't a real date. */
export function parseApiDate(s: string): string | null {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s);
  if (!m) return null;
  const day = `${m[3]}-${m[2]}-${m[1]}`;
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(day) ? day : null;
}

/**
 * Campaigns for the signed-in account. Every query filters by account_id, so a campaign of
 * another account is simply not found (404), never shown or changed.
 */
export class Campaigns {
  constructor(
    private readonly db: Database,
    private readonly redis: Redis,
  ) {}

  async list(
    accountId: string,
    q: { day: string; status?: string; cursor?: number; limit: number },
  ): Promise<{ items: unknown[]; next_cursor: string | null }> {
    const status = q.status ? statusByName.get(q.status) : undefined;
    if (q.status && status === undefined) {
      throw new ApiError(400, 'BAD_STATUS', `status must be one of ${[...statusByName.keys()].join(', ')}`);
    }
    const { rows } = await this.db.query<CampaignRow>(
      `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns
       WHERE account_id = $1 AND day = $2 AND ($3::smallint IS NULL OR status = $3)
         AND ($4::int IS NULL OR id < $4)
       ORDER BY id DESC LIMIT $5`,
      [accountId, q.day, status ?? null, q.cursor ?? null, q.limit + 1],
    );
    const page = rows.slice(0, q.limit);
    const languages = await this.languages(page.map((c) => c.id));
    const counts = await this.counts(page, languages);
    return {
      items: page.map((c) => this.summary(c, languages, counts)),
      next_cursor: rows.length > q.limit ? String(page[page.length - 1]!.id) : null,
    };
  }

  async detail(accountId: string, id: number) {
    const c = await this.find(this.db, accountId, id);
    const languages = await this.languages([c.id]);
    const counts = await this.counts([c], languages);
    const langIds = languages.map((l) => l.id);
    const { rows: files } = await this.db.query<{
      name: string;
      type: number;
      language: string | null;
      status: number;
      error_code: number | null;
      picked_at: Date;
    }>(
      // This campaign's MMSG and MDN files, plus files with its key rejected that day
      // (they never joined a campaign, but explain a missing language).
      `SELECT name, type, language, status, error_code, picked_at FROM files
       WHERE account_id = $1 AND day = $2 AND campaign_key = $3
         AND (status = $4 OR (type = $5 AND sha256 = $6) OR id = ANY($7::int[]))
       ORDER BY picked_at, id`,
      [
        accountId,
        c.day,
        c.campaign_key,
        FileStatus.REJECTED,
        FileType.MMSG,
        c.mmsg_sha256,
        languages.map((l) => l.mdn_file_id).filter((x) => x !== null),
      ],
    );
    const { rows: rejections } = await this.db.query<{ code: number; n: number }>(
      `SELECT code, count(*)::int AS n FROM rejected_rows WHERE campaign_lang_id = ANY($1::int[])
       GROUP BY code ORDER BY code`,
      [langIds],
    );
    return {
      ...this.summary(c, languages, counts),
      languages: languages.map((l) => ({
        ...this.languageSummary(l, counts),
        template: l.template,
        template_id: l.template_id,
        header: l.header,
        lang_code: l.lang_code,
      })),
      files: files.map((f) => ({
        name: f.name,
        type: f.type === FileType.MDN ? 'MDN' : 'MMSG',
        language: f.language,
        status: fileStatusName(f.status),
        error: f.error_code === null ? null : describe(f.error_code),
        picked_at: f.picked_at.toISOString(),
      })),
      rejections: rejections.map((r) => ({ ...describe(r.code), rows: r.n })),
    };
  }

  /** Why messages failed: Kaleyra's codes and descriptions, most common first. */
  async failures(accountId: string, id: number) {
    const c = await this.find(this.db, accountId, id);
    const { rows } = await this.db.query<{ code: string | null; description: string | null; n: number }>(
      `SELECT e.code, e.description, count(*)::int AS n
       FROM chunks k
       JOIN messages m ON m.day = k.day AND m.chunk_id = k.id
       LEFT JOIN error_catalog e ON e.id = m.err
       WHERE k.campaign_id = $1 AND k.day = $2 AND m.status = $3
       GROUP BY e.code, e.description
       ORDER BY n DESC, e.code
       LIMIT 20`,
      [c.id, c.day, MessageStatus.FAILED],
    );
    return {
      items: rows.map((r) => ({
        code: r.code ?? 'UNKNOWN',
        message: r.description ?? 'The carrier gave no reason',
        messages: r.n,
      })),
    };
  }

  /**
   * Where the Report Builder stored this campaign's report in S3, and the file name the
   * client knows it by. 409 until the report is written.
   */
  async report(accountId: string, id: number): Promise<{ key: string; fileName: string }> {
    const c = await this.find(this.db, accountId, id);
    if (!c.report_written_at) {
      throw new ApiError(409, 'REPORT_NOT_READY', "The report isn't written yet.");
    }
    const fileName = `${c.campaign_key}_Report.csv`;
    return { key: `reports/${accountId}/${folderDateOfDay(c.day)}/${fileName}`, fileName };
  }

  async history(accountId: string, id: number) {
    await this.find(this.db, accountId, id);
    const { rows } = await this.db.query<{ action: number; user_id: string; at: Date }>(
      'SELECT action, user_id, at FROM audit_log WHERE campaign_id = $1 ORDER BY at, id',
      [id],
    );
    return {
      items: rows.map((r) => ({ action: auditActionName(r.action), by: r.user_id, at: r.at.toISOString() })),
    };
  }

  /**
   * RUNNING or PAUSED → STOPPED. Waiting chunks stop now; a chunk being sent stops itself
   * before its next batch of 10, when its Sender reads the new state. Stopping a stopped
   * campaign changes nothing.
   */
  async stop(accountId: string, id: number, by: string): Promise<{ status: string }> {
    const status = await this.db.tx(async (tx) => {
      const c = await this.find(tx, accountId, id, true);
      if (c.status === CampaignStatus.STOPPED) return c.status;
      if (c.status === CampaignStatus.DONE) throw finished();
      if (c.status === CampaignStatus.REJECTED) throw rejected();
      if (c.status === CampaignStatus.WAITING) {
        throw new ApiError(
          409,
          'NOT_STARTED',
          'This campaign is waiting for its files and has sent nothing. Reject it to cancel it.',
        );
      }
      await tx.query(
        'UPDATE campaigns SET status = $2, report_dirty = (report_written_at IS NOT NULL) WHERE id = $1',
        [id, CampaignStatus.STOPPED],
      );
      await tx.query(
        'UPDATE chunks SET status = $2, lease_until = NULL WHERE campaign_id = $1 AND status IN ($3, $4)',
        [id, ChunkStatus.STOPPED, ChunkStatus.PENDING, ChunkStatus.ENQUEUED],
      );
      await audit(tx, id, by, AuditAction.STOP);
      return CampaignStatus.STOPPED;
    });
    await writeCampaignStates(this.redis, [{ id, status }]);
    return { status: campaignStatusName(status) };
  }

  /**
   * STOPPED or PAUSED → RUNNING: stopped chunks go back to PENDING with their cursor, so
   * rows already handed to Kaleyra are never sent again. Only inside the send window and
   * while the account isn't paused. Works on an earlier day's campaign too.
   */
  async resume(accountId: string, id: number, by: string): Promise<{ status: string }> {
    const status = await this.db.tx(async (tx) => {
      const c = await this.find(tx, accountId, id, true);
      if (c.status === CampaignStatus.RUNNING) return c.status;
      if (c.status === CampaignStatus.DONE) throw finished();
      if (c.status === CampaignStatus.REJECTED) throw rejected();
      if (c.status === CampaignStatus.WAITING) {
        throw new ApiError(
          409,
          'NOT_STOPPED',
          'This campaign is waiting for its files; it starts on its own.',
        );
      }
      if (!inSendWindow()) {
        throw new ApiError(422, 'OUTSIDE_WINDOW', 'Resume is allowed between 9 AM and 9 PM');
      }
      const paused = await this.redis.get(`paused:account:${accountId}`);
      if (paused) {
        throw new ApiError(
          422,
          'ACCOUNT_PAUSED',
          `Sending is paused for this account (${paused}). Contact support to resume it.`,
        );
      }
      await tx.query('UPDATE campaigns SET status = $2 WHERE id = $1', [id, CampaignStatus.RUNNING]);
      await tx.query('UPDATE chunks SET status = $2 WHERE campaign_id = $1 AND status = $3', [
        id,
        ChunkStatus.PENDING,
        ChunkStatus.STOPPED,
      ]);
      await audit(tx, id, by, AuditAction.RESUME);
      return CampaignStatus.RUNNING;
    });
    await writeCampaignStates(this.redis, [{ id, status }]);
    return { status: campaignStatusName(status) };
  }

  /**
   * Anything but DONE → REJECTED, for good: unsent rows report as REJECTED and the
   * campaign can't be resumed. Files that arrive later for it are not attached.
   */
  async reject(accountId: string, id: number, by: string): Promise<{ status: string }> {
    const status = await this.db.tx(async (tx) => {
      const c = await this.find(tx, accountId, id, true);
      if (c.status === CampaignStatus.REJECTED) return c.status;
      if (c.status === CampaignStatus.DONE) throw finished();
      await tx.query(
        'UPDATE campaigns SET status = $2, report_dirty = (report_written_at IS NOT NULL) WHERE id = $1',
        [id, CampaignStatus.REJECTED],
      );
      await tx.query(
        'UPDATE chunks SET status = $2, lease_until = NULL WHERE campaign_id = $1 AND status IN ($3, $4, $5)',
        [id, ChunkStatus.REJECTED, ChunkStatus.PENDING, ChunkStatus.ENQUEUED, ChunkStatus.STOPPED],
      );
      await audit(tx, id, by, AuditAction.REJECT);
      return CampaignStatus.REJECTED;
    });
    await writeCampaignStates(this.redis, [{ id, status }]);
    return { status: campaignStatusName(status) };
  }

  private async find(db: Db, accountId: string, id: number, lock = false): Promise<CampaignRow> {
    const { rows } = await db.query<CampaignRow>(
      `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE id = $1 AND account_id = $2${lock ? ' FOR UPDATE' : ''}`,
      [id, accountId],
    );
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  private async languages(campaignIds: number[]): Promise<LanguageRow[]> {
    if (!campaignIds.length) return [];
    const { rows } = await this.db.query<LanguageRow>(
      `SELECT id, campaign_id, language, lang_code, template, template_id, header, mdn_file_id, status,
              rows_total, rows_rejected, final_counts
       FROM campaign_languages WHERE campaign_id = ANY($1::int[]) ORDER BY id`,
      [campaignIds],
    );
    return rows;
  }

  /**
   * Counts per language. Once the report has the exact totals (final_counts) and nothing is
   * sending, those; while running, the live Redis counters, which writers move as rows
   * change status. Live counters are best effort, so they can be a little off until the
   * report recounts.
   */
  private async counts(campaigns: CampaignRow[], languages: LanguageRow[]): Promise<Map<number, Counts>> {
    const byId = new Map(campaigns.map((c) => [c.id, c]));
    const live = languages.filter((l) => !useFinal(byId.get(l.campaign_id)!, l));
    const hashes = new Map<number, Record<string, string>>();
    if (live.length) {
      const pipe = this.redis.pipeline();
      for (const l of live) pipe.hgetall(`ctr:${l.campaign_id}:${l.id}`);
      const res = (await pipe.exec()) ?? [];
      live.forEach((l, i) => hashes.set(l.id, (res[i]?.[1] as Record<string, string>) ?? {}));
    }
    const out = new Map<number, Counts>();
    for (const l of languages) {
      const c = byId.get(l.campaign_id)!;
      const total = l.rows_total ?? 0;
      const invalid = l.rows_rejected ?? 0;
      const n: Counts = { ...zero(), total, accepted: total - invalid, rejected: invalid };
      const f = l.final_counts;
      if (f && useFinal(c, l)) {
        n.queued = f[MessageStatus.QUEUED] ?? 0;
        n.submitted = (f[MessageStatus.SUBMITTED] ?? 0) + (f[MessageStatus.SUBMIT_UNKNOWN] ?? 0);
        n.sent = f[MessageStatus.SENT] ?? 0;
        n.delivered = f[MessageStatus.DELIVERED] ?? 0;
        n.read = f[MessageStatus.READ] ?? 0;
        n.failed = f[MessageStatus.FAILED] ?? 0;
        n.rejected += f[MessageStatus.REJECTED] ?? 0;
        n.stopped = f[STOP_SLOT] ?? 0;
      } else {
        const h = hashes.get(l.id) ?? {};
        const v = (k: string) => Math.max(0, Number(h[k] ?? 0) || 0);
        n.submitted = v('submitted') + v('unknown');
        n.sent = v('sent');
        n.delivered = v('delivered');
        n.read = v('read');
        n.failed = v('failed');
        const rest = Math.max(0, n.accepted - n.submitted - n.sent - n.delivered - n.read - n.failed);
        if (c.status === CampaignStatus.REJECTED || l.status === LanguageStatus.REJECTED) n.rejected += rest;
        else if (c.status === CampaignStatus.STOPPED) n.stopped = rest;
        else n.queued = rest;
      }
      out.set(l.id, n);
    }
    return out;
  }

  private languageSummary(l: LanguageRow, counts: Map<number, Counts>) {
    return {
      id: l.id,
      language: l.language,
      status: languageStatusName(l.status),
      counts: counts.get(l.id)!,
    };
  }

  private summary(c: CampaignRow, languages: LanguageRow[], counts: Map<number, Counts>) {
    const mine = languages.filter((l) => l.campaign_id === c.id);
    const total = zero();
    for (const l of mine) add(total, counts.get(l.id)!);
    return {
      id: c.id,
      name: c.campaign_key,
      date: folderDateOfDay(c.day),
      channel: channelName(c.channel),
      status: campaignStatusName(c.status),
      projected_finish_at: c.projected_finish_at?.toISOString() ?? null,
      report: {
        due_at: c.report_due_at.toISOString(),
        written_at: c.report_written_at?.toISOString() ?? null,
        stale: c.report_dirty,
      },
      counts: total,
      languages: mine.map((l) => this.languageSummary(l, counts)),
      actions: actions(c.status),
    };
  }
}

function useFinal(c: CampaignRow, l: LanguageRow): boolean {
  return (
    !!l.final_counts &&
    !!c.report_written_at &&
    !c.report_dirty &&
    c.status !== CampaignStatus.RUNNING &&
    c.status !== CampaignStatus.PAUSED
  );
}

function describe(n: number): { code: string; message: string } {
  try {
    const code = codeFromNumber(n);
    return { code, message: REJECTIONS[code] };
  } catch {
    return { code: String(n), message: 'Unknown rejection code' };
  }
}

const finished = () => new ApiError(409, 'ALREADY_DONE', 'This campaign has finished');
const rejected = () =>
  new ApiError(409, 'ALREADY_REJECTED', 'This campaign was rejected and cannot be changed');

async function audit(db: Db, campaignId: number, by: string, action: number) {
  await db.query('INSERT INTO audit_log (campaign_id, user_id, action, at) VALUES ($1, $2, $3, $4)', [
    campaignId,
    by,
    action,
    now(),
  ]);
}
