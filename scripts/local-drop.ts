/**
 * pnpm local:drop --channel sms|whatsapp
 * Copies the sample MMSG and MDN pair into today's SFTP folder for the local account, with
 * a fresh campaign UUID and fresh sftp_msg_ids so the same sample can be dropped again.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { folderDate } from '@scm/core';
import { LOCAL_SMS_ACCOUNT, LOCAL_WHATSAPP_ACCOUNT } from './local-accounts';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const channel = arg('channel') ?? 'sms';
if (channel !== 'sms' && channel !== 'whatsapp') throw new Error('--channel must be sms or whatsapp');

const account = channel === 'sms' ? LOCAL_SMS_ACCOUNT : LOCAL_WHATSAPP_ACCOUNT;
const root = join(import.meta.dirname, '..');
const samples = join(root, 'samples', channel);
const today = folderDate();
const target = join(root, 'infra/local/sftp/data', channel, account._id, today);
mkdirSync(target, { recursive: true });
chmodSync(target, 0o777); // the SFTP container's user renames files to .end

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const DATE_RE = /\d{2}-\d{2}-\d{4}/;
const campaignUuid = randomUUID();
const seg = `SEG-${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}-1`;
const hex32 = () => randomUUID().replaceAll('-', '');

for (const name of readdirSync(samples)) {
  const newName = name
    .replace(/SEG-\d+-\d+/, seg)
    .replace(DATE_RE, today)
    .replace(UUID_RE, campaignUuid);
  let text = readFileSync(join(samples, name), 'utf8');
  if (name.includes('_MDN_')) {
    // <campaign uuid>-<32 hex> → fresh prefix and suffix on every row
    text = text.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]{32}/gi,
      () => `${campaignUuid}-${hex32()}`,
    );
  }
  writeFileSync(join(target, newName), text);
  console.log(`dropped ${join(channel, account._id, today, newName)}`);
}
