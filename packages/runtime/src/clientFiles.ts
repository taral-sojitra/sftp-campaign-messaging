import type { AccountConfig, Env, SecretReader } from '@scm/config';
import type { SftpTarget } from '@scm/sftp';

/** Where and how to reach an account's SFTP server. The key comes from Secrets Manager. */
export async function sftpTarget(acct: AccountConfig, secrets: SecretReader, env: Env): Promise<SftpTarget> {
  let host = acct.sftp.host;
  let port = acct.sftp.port;
  if (env.SFTP_HOST_OVERRIDE) {
    // Local stack: every account points at the one SFTP container.
    const [h, p] = env.SFTP_HOST_OVERRIDE.split(':');
    host = h;
    port = p ? Number(p) : 22;
  }
  if (!host || !acct.sftp.username) throw new Error(`Account ${acct.id} has no sftp_ip or sftp_username`);
  if (!acct.v2.sftp_key_secret_arn) throw new Error(`Account ${acct.id} has no v2.sftp_key_secret_arn`);
  return {
    host,
    port,
    username: acct.sftp.username,
    privateKey: await secrets.get(acct.v2.sftp_key_secret_arn),
    ...(acct.v2.sftp_host_key ? { hostKeyFingerprint: acct.v2.sftp_host_key } : {}),
  };
}

/** Today's pickup folder: <sftp_folder>/<dd-mm-yyyy>. */
export function pickupFolder(acct: AccountConfig, folderDate: string): string {
  if (!acct.sftp.folder) throw new Error(`Account ${acct.id} has no sftp_folder`);
  return `${acct.sftp.folder.replace(/\/+$/, '')}/${folderDate}`;
}

/**
 * Where reports and error files go: <report_client_folder>/<dd-mm-yyyy>. Null until the
 * account's report_client_folder is set; callers then only alert.
 */
export function reportFolder(acct: AccountConfig, folderDate: string): string | null {
  const base = acct.v2.report_client_folder;
  return base ? `${base.replace(/\/+$/, '')}/${folderDate}` : null;
}

/** File name patterns for an account (see @scm/csv names). */
export function namePatterns(acct: AccountConfig) {
  return {
    message: acct.sftp.messagePattern,
    contacts: acct.sftp.contactsPattern,
    suffix: acct.v2.file_suffix,
  };
}
