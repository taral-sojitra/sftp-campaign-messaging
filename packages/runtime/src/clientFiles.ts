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
 * Where reports and error files go. On the client's SFTP server reports/ sits beside sms/
 * and whatsapp/, with the day first and then the client folder:
 *   sftp_folder /sftpprod.campaigns/sms/acme  →  /sftpprod.campaigns/reports/<dd-mm-yyyy>/acme
 * The client part is what follows the channel folder in sftp_folder; v2.report_client_folder
 * overrides it when the two differ.
 */
export function reportFolder(acct: AccountConfig, folderDate: string): string {
  if (!acct.sftp.folder) throw new Error(`Account ${acct.id} has no sftp_folder`);
  const absolute = acct.sftp.folder.startsWith('/');
  const parts = acct.sftp.folder.split('/').filter(Boolean);
  const at = parts.findIndex((p) => ['sms', 'whatsapp'].includes(p.toLowerCase()));
  const root = at >= 0 ? parts.slice(0, at) : parts.slice(0, -1);
  const client = acct.v2.report_client_folder ?? (at >= 0 ? parts.slice(at + 1) : parts.slice(-1)).join('/');
  const path = [...root, 'reports', folderDate, ...client.split('/').filter(Boolean)].join('/');
  return absolute ? `/${path}` : path;
}

/** File name patterns for an account (see @scm/csv names). */
export function namePatterns(acct: AccountConfig) {
  return {
    message: acct.sftp.messagePattern,
    contacts: acct.sftp.contactsPattern,
    suffix: acct.v2.file_suffix,
  };
}
