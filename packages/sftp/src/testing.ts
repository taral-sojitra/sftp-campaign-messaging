import * as fs from 'node:fs';
import { join, posix } from 'node:path';
import type { AddressInfo } from 'node:net';
import ssh2 from 'ssh2';
import { fingerprint } from './client';

/**
 * Test helper: an in-process SFTP server over a local folder, built on ssh2's server. It
 * implements the requests the client uses (list, stat, read, write, rename, mkdir) and, like
 * OpenSSH, refuses a rename onto an existing file. Key authentication only.
 */
const { Server, utils } = ssh2;
const { STATUS_CODE, OPEN_MODE } = utils.sftp;

export interface TestSftpServer {
  port: number;
  username: string;
  /** Client key the server trusts (OpenSSH private key text). */
  privateKey: string;
  hostKeyFingerprint: string;
  close(): Promise<void>;
}

const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

function attrsOf(st: fs.Stats) {
  return {
    mode: (st.isDirectory() ? S_IFDIR : S_IFREG) | (st.mode & 0o777),
    uid: 1001,
    gid: 1001,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  };
}

function longname(name: string, st: fs.Stats): string {
  return `${st.isDirectory() ? 'd' : '-'}rw-r--r-- 1 client client ${st.size} Jan 01 00:00 ${name}`;
}

export async function startTestSftpServer(root: string, username = 'client'): Promise<TestSftpServer> {
  const hostKeys = utils.generateKeyPairSync('ed25519');
  const clientKeys = utils.generateKeyPairSync('ed25519');
  const allowed = utils.parseKey(clientKeys.public);
  if (allowed instanceof Error) throw allowed;
  const hostKey = utils.parseKey(hostKeys.private);
  if (hostKey instanceof Error) throw hostKey;

  const local = (p: string) => join(root, posix.normalize(`/${p}`));

  const server = new Server({ hostKeys: [hostKeys.private] }, (conn) => {
    conn.on('authentication', (ctx) => {
      if (ctx.method !== 'publickey' || ctx.username !== username) return ctx.reject(['publickey']);
      const ok =
        ctx.key.algo === allowed.type &&
        ctx.key.data.equals(allowed.getPublicSSH()) &&
        (!ctx.signature || allowed.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true);
      return ok ? ctx.accept() : ctx.reject();
    });
    conn.on('ready', () => {
      conn.on('session', (acceptSession) => {
        const session = acceptSession();
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          let nextHandle = 0;
          const files = new Map<number, number>(); // handle → fd
          const dirs = new Map<number, { path: string; done: boolean }>();
          const newHandle = () => {
            const h = Buffer.alloc(4);
            h.writeUInt32BE(++nextHandle);
            return h;
          };
          const fail = (reqid: number, err: unknown) =>
            sftp.status(
              reqid,
              (err as NodeJS.ErrnoException).code === 'ENOENT'
                ? STATUS_CODE.NO_SUCH_FILE
                : STATUS_CODE.FAILURE,
            );

          sftp.on('REALPATH', (reqid, path) => {
            const p = posix.normalize(
              path === '.' || path === '' ? '/' : path.startsWith('/') ? path : `/${path}`,
            );
            sftp.name(reqid, [{ filename: p, longname: p, attrs: {} as never }]);
          });
          const stat = (reqid: number, path: string) => {
            try {
              sftp.attrs(reqid, attrsOf(fs.statSync(local(path))));
            } catch (err) {
              fail(reqid, err);
            }
          };
          sftp.on('STAT', stat);
          sftp.on('LSTAT', stat);
          sftp.on('FSTAT', (reqid, handle) => {
            const fd = files.get(handle.readUInt32BE());
            if (fd === undefined) return sftp.status(reqid, STATUS_CODE.FAILURE);
            sftp.attrs(reqid, attrsOf(fs.fstatSync(fd)));
          });
          sftp.on('SETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK));
          sftp.on('FSETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK));
          sftp.on('MKDIR', (reqid, path) => {
            try {
              fs.mkdirSync(local(path));
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              fail(reqid, err);
            }
          });
          sftp.on('RENAME', (reqid, from, to) => {
            try {
              if (fs.existsSync(local(to))) return sftp.status(reqid, STATUS_CODE.FAILURE);
              fs.renameSync(local(from), local(to));
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              fail(reqid, err);
            }
          });
          sftp.on('OPEN', (reqid, filename, flags) => {
            try {
              const mode =
                flags & OPEN_MODE.WRITE
                  ? flags & OPEN_MODE.APPEND
                    ? 'a'
                    : flags & OPEN_MODE.TRUNC || flags & OPEN_MODE.CREAT
                      ? 'w'
                      : 'r+'
                  : 'r';
              const fd = fs.openSync(local(filename), mode);
              const h = newHandle();
              files.set(h.readUInt32BE(), fd);
              sftp.handle(reqid, h);
            } catch (err) {
              fail(reqid, err);
            }
          });
          sftp.on('READ', (reqid, handle, offset, length) => {
            const fd = files.get(handle.readUInt32BE());
            if (fd === undefined) return sftp.status(reqid, STATUS_CODE.FAILURE);
            const buf = Buffer.alloc(length);
            const n = fs.readSync(fd, buf, 0, length, offset);
            if (n === 0) return sftp.status(reqid, STATUS_CODE.EOF);
            sftp.data(reqid, buf.subarray(0, n));
          });
          sftp.on('WRITE', (reqid, handle, offset, data) => {
            const fd = files.get(handle.readUInt32BE());
            if (fd === undefined) return sftp.status(reqid, STATUS_CODE.FAILURE);
            fs.writeSync(fd, data, 0, data.length, offset);
            sftp.status(reqid, STATUS_CODE.OK);
          });
          sftp.on('OPENDIR', (reqid, path) => {
            try {
              if (!fs.statSync(local(path)).isDirectory()) return sftp.status(reqid, STATUS_CODE.FAILURE);
              const h = newHandle();
              dirs.set(h.readUInt32BE(), { path, done: false });
              sftp.handle(reqid, h);
            } catch (err) {
              fail(reqid, err);
            }
          });
          sftp.on('READDIR', (reqid, handle) => {
            const d = dirs.get(handle.readUInt32BE());
            if (!d) return sftp.status(reqid, STATUS_CODE.FAILURE);
            if (d.done) return sftp.status(reqid, STATUS_CODE.EOF);
            d.done = true;
            const names = fs.readdirSync(local(d.path)).map((name) => {
              const st = fs.statSync(join(local(d.path), name));
              return { filename: name, longname: longname(name, st), attrs: attrsOf(st) };
            });
            if (!names.length) return sftp.status(reqid, STATUS_CODE.EOF);
            sftp.name(reqid, names);
          });
          sftp.on('REMOVE', (reqid, path) => {
            try {
              fs.unlinkSync(local(path));
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              fail(reqid, err);
            }
          });
          sftp.on('CLOSE', (reqid, handle) => {
            const id = handle.readUInt32BE();
            const fd = files.get(id);
            if (fd !== undefined) fs.closeSync(fd);
            files.delete(id);
            dirs.delete(id);
            sftp.status(reqid, STATUS_CODE.OK);
          });
        });
      });
    });
    conn.on('error', () => {});
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    username,
    privateKey: clientKeys.private,
    hostKeyFingerprint: fingerprint(hostKey.getPublicSSH()),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
