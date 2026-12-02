import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SftpSession, connectSftp } from '../src/index';
import { type TestSftpServer, startTestSftpServer } from '../src/testing';

let root: string;
let server: TestSftpServer;
let sftp: SftpSession;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'sftp-test-'));
  mkdirSync(join(root, 'in/02-12-2026'), { recursive: true });
  writeFileSync(join(root, 'in/02-12-2026/a_MMSG_EXP.csv'), 'Language,dlr_url\nEnglish,x\n');
  mkdirSync(join(root, 'in/02-12-2026/sub'));
  server = await startTestSftpServer(root);
  sftp = await connectSftp({
    host: '127.0.0.1',
    port: server.port,
    username: server.username,
    privateKey: server.privateKey,
    hostKeyFingerprint: server.hostKeyFingerprint,
  });
});

afterAll(async () => {
  await sftp?.close();
  await server?.close();
});

describe('SFTP client', () => {
  it('lists regular files only, and an empty list for a missing folder', async () => {
    const files = await sftp.list('/in/02-12-2026');
    expect(files.map((f) => f.name)).toEqual(['a_MMSG_EXP.csv']);
    expect(files[0]!.size).toBe(27);
    expect(files[0]!.mtimeMs).toBeGreaterThan(0);
    expect(await sftp.list('/in/03-12-2026')).toEqual([]);
  });

  it('reads a file as a stream', async () => {
    expect(await text(sftp.read('/in/02-12-2026/a_MMSG_EXP.csv'))).toBe('Language,dlr_url\nEnglish,x\n');
  });

  it('renames, and refuses to overwrite', async () => {
    writeFileSync(join(root, 'in/02-12-2026/b.csv'), 'b');
    writeFileSync(join(root, 'in/02-12-2026/b.csv.end'), 'old');
    await expect(sftp.rename('/in/02-12-2026/b.csv', '/in/02-12-2026/b.csv.end')).rejects.toThrow();
    await sftp.rename('/in/02-12-2026/b.csv', '/in/02-12-2026/b.csv.dup-101500.end');
    expect(await sftp.exists('/in/02-12-2026/b.csv.dup-101500.end')).toBe(true);
    expect(await sftp.exists('/in/02-12-2026/b.csv')).toBe(false);
  });

  it('writes a file, creating its folders', async () => {
    await sftp.writeFile('/reports/client/02-12-2026/x_ERROR.csv', 'code,reason\nF003,"Header only"\n');
    expect(readFileSync(join(root, 'reports/client/02-12-2026/x_ERROR.csv'), 'utf8')).toBe(
      'code,reason\nF003,"Header only"\n',
    );
  });

  it('uploads a local file and removes files', async () => {
    const local = join(root, 'local-report.csv');
    writeFileSync(local, '"a","b"\n"1","2"\n');
    await sftp.upload(local, '/reports/02-12-2026/acme/r.csv.part');
    expect(readFileSync(join(root, 'reports/02-12-2026/acme/r.csv.part'), 'utf8')).toBe('"a","b"\n"1","2"\n');
    await sftp.remove('/reports/02-12-2026/acme/r.csv.part');
    expect(await sftp.exists('/reports/02-12-2026/acme/r.csv.part')).toBe(false);
    await sftp.remove('/reports/02-12-2026/acme/missing.csv'); // no error
  });

  it('refuses a server whose host key does not match the pinned fingerprint', async () => {
    await expect(
      connectSftp({
        host: '127.0.0.1',
        port: server.port,
        username: server.username,
        privateKey: server.privateKey,
        hostKeyFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      }),
    ).rejects.toThrow();
  });
});
