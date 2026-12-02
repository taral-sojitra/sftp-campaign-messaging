/**
 * pnpm local:keys
 * Creates the key pair the local SFTP container trusts: infra/local/sftp/client_key (private,
 * OpenSSH format) and client_key.pub. Pure Node.js, so it needs no bash or ssh-keygen and
 * works the same on Windows, macOS and Linux. Keeps an existing key.
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ssh2 from 'ssh2';

const dir = join(import.meta.dirname, '..', 'infra', 'local', 'sftp');
const data = join(dir, 'data');
mkdirSync(data, { recursive: true });
chmodSync(data, 0o777); // the container's user (uid 1001) renames files to .end; no-op on Windows

const key = join(dir, 'client_key');
if (existsSync(key)) {
  console.log(`Key already exists: ${key}`);
} else {
  const pair = ssh2.utils.generateKeyPairSync('ed25519', { comment: 'scm-local' });
  writeFileSync(key, pair.private, { mode: 0o600 });
  writeFileSync(`${key}.pub`, `${pair.public}\n`);
  console.log(`Created ${key} and ${key}.pub`);
}
