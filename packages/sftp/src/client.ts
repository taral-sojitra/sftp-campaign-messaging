import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { posix } from 'node:path';
import type { Readable } from 'node:stream';
import SftpClient from 'ssh2-sftp-client';

/** A regular file in a listed folder. */
export interface SftpEntry {
  name: string;
  size: number;
  mtimeMs: number;
}

/** One open connection to a client's SFTP server. */
export interface SftpSession {
  /** Regular files in a folder; an empty list when the folder doesn't exist (yet). */
  list(dir: string): Promise<SftpEntry[]>;
  exists(path: string): Promise<boolean>;
  read(path: string): Readable;
  /** Fails if the target exists (SFTP v3 rename never overwrites). */
  rename(from: string, to: string): Promise<void>;
  /** Writes a whole file, creating missing parent folders. */
  writeFile(path: string, data: string | Buffer): Promise<void>;
  /** Streams a local file up, creating missing parent folders. */
  upload(localPath: string, path: string): Promise<void>;
  /** Deletes a file; no error if it isn't there. */
  remove(path: string): Promise<void>;
  close(): Promise<void>;
}

export interface SftpTarget {
  host: string;
  port: number;
  username: string;
  /** OpenSSH or PEM private key text, from Secrets Manager. */
  privateKey: string;
  /** "SHA256:<base64>" as printed by ssh-keygen -lf; when set, any other host key is refused. */
  hostKeyFingerprint?: string;
}

export type SftpConnect = (target: SftpTarget) => Promise<SftpSession>;

const NO_SUCH_FILE = 2;

/** OpenSSH-style SHA-256 fingerprint of a raw host key. */
export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

function sameFingerprint(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .trim()
      .replace(/^SHA256:/i, '')
      .replace(/=+$/, '');
  return norm(a) === norm(b);
}

function isMissing(err: unknown): boolean {
  return (err as { code?: number | string }).code === NO_SUCH_FILE;
}

export const connectSftp: SftpConnect = async (target) => {
  const client = new SftpClient();
  await client.connect({
    host: target.host,
    port: target.port,
    username: target.username,
    privateKey: target.privateKey,
    readyTimeout: 20_000,
    keepaliveInterval: 15_000,
    retries: 1,
    ...(target.hostKeyFingerprint
      ? { hostVerifier: (key: Buffer) => sameFingerprint(fingerprint(key), target.hostKeyFingerprint!) }
      : {}),
  });

  return {
    async list(dir) {
      try {
        const items = await client.list(dir);
        return items
          .filter((i) => i.type === '-')
          .map((i) => ({ name: i.name, size: i.size, mtimeMs: i.modifyTime }));
      } catch (err) {
        if (isMissing(err)) return [];
        throw err;
      }
    },
    async exists(path) {
      return (await client.exists(path)) !== false;
    },
    read(path) {
      return client.createReadStream(path) as unknown as Readable;
    },
    async rename(from, to) {
      await client.rename(from, to);
    },
    async writeFile(path, data) {
      const dir = posix.dirname(path);
      if ((await client.exists(dir)) === false) await client.mkdir(dir, true);
      await client.put(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'), path);
    },
    async upload(localPath, path) {
      const dir = posix.dirname(path);
      if ((await client.exists(dir)) === false) await client.mkdir(dir, true);
      await client.put(createReadStream(localPath), path);
    },
    async remove(path) {
      try {
        await client.delete(path);
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    },
    async close() {
      await client.end().catch(() => {});
    },
  };
};
