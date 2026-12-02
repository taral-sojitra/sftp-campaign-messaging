import type { AccountConfig, Settings } from '@scm/config';
import type { Subkeys } from '@scm/crypto';
import type { Database } from '@scm/db';
import type { Logger, Metrics } from '@scm/observability';
import type { Alerter, ObjectStore, QueueSender, Redis } from '@scm/runtime';
import type { SftpSession } from '@scm/sftp';

export interface ProcessorDeps {
  db: Database;
  redis: Redis;
  objects: ObjectStore;
  sender: QueueSender;
  alerter: Alerter;
  accounts: { get(id: string): Promise<AccountConfig> };
  /** SFTP, only to write error files back to the client. */
  connect(acct: AccountConfig): Promise<SftpSession>;
  keyring: { forWrite(orgId: string, day: string): Promise<{ id: string; keys: Subkeys }> };
  settings(): Settings;
  log: Logger;
  metrics?: Metrics;
}

/** A files row as the processor reads it. */
export interface FileRow {
  id: number;
  account_id: string;
  day: string;
  name: string;
  type: number;
  campaign_key: string;
  language: string | null;
  sha256: Buffer;
  status: number;
  picked_at: Date;
}

export const FILE_COLUMNS =
  'id, account_id, day::text AS day, name, type, campaign_key, language, sha256, status, picked_at';
