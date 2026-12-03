/**
 * pnpm local:doctor
 * Checks a developer machine for the local stack and says what to fix: the software it
 * needs, whether this copy is up to date, which databases are installed on the machine
 * itself, what listens on each port, and whether each container accepts our login.
 * Reads .env.local itself, so it also runs when the stack is broken.
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { MongoClient } from 'mongodb';
import pg from 'pg';
import { Redis } from 'ioredis';

const root = join(import.meta.dirname, '..');
const compose = join(root, 'infra/local/docker-compose.yml');
const win = process.platform === 'win32';
let problems = 0;

const ok = (msg: string) => console.log(`  ✓ ${msg}`);
const bad = (msg: string, fix?: string) => {
  problems++;
  console.log(`  ✗ ${msg}${fix ? `\n      → ${fix}` : ''}`);
};
const info = (msg: string) => console.log(`    ${msg}`);
const run = (cmd: string): string | null => {
  try {
    return execSync(cmd, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 })
      .toString()
      .trim();
  } catch {
    return null;
  }
};
const major = (v: string | null) => Number(/(\d+)\./.exec(v ?? '')?.[1] ?? 0);

function readEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

function tcp(host: string, port: number, ms = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const s = new Socket();
    const done = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(ms, () => done(false));
    s.once('error', () => done(false));
    s.connect(port, host, () => done(true));
  });
}

/** Processes listening on a port, e.g. ["postgres.exe (pid 4120)", "com.docker.backend.exe (pid 9876)"]. */
function listeners(port: number): string[] {
  if (win) {
    const out = run('netstat -ano -p tcp') ?? '';
    const pids = new Set<string>();
    for (const line of out.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols[0] === 'TCP' && cols[1]?.endsWith(`:${port}`) && cols[3] === 'LISTENING') pids.add(cols[4]!);
    }
    const v6 = run('netstat -ano -p tcpv6') ?? '';
    for (const line of v6.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols[0] === 'TCP' && cols[1]?.endsWith(`]:${port}`) && cols[3] === 'LISTENING') pids.add(cols[4]!);
    }
    return [...pids].map((pid) => {
      const row = run(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`) ?? '';
      return `${/^"([^"]+)"/.exec(row)?.[1] ?? 'unknown'} (pid ${pid})`;
    });
  }
  const out = run(`lsof -nP -iTCP:${port} -sTCP:LISTEN`) ?? '';
  return [
    ...new Set(
      out
        .split('\n')
        .slice(1)
        .map((l) => l.split(/\s+/).slice(0, 2).join(' (pid ') + ')'),
    ),
  ].filter((l) => l !== ' (pid )');
}

function urlParts(u: string | undefined, defPort: number) {
  if (!u) return null;
  try {
    const url = new URL(u);
    return { host: url.hostname, port: Number(url.port || defPort) };
  } catch {
    return null;
  }
}

console.log('\nSoftware');
const node = process.versions.node;
if (major(node) >= 22) ok(`Node.js ${node}`);
else bad(`Node.js ${node}`, 'install Node.js 24 (https://nodejs.org)');
const pnpmV = run('pnpm --version');
if (major(pnpmV) >= 10) ok(`pnpm ${pnpmV}`);
else bad(`pnpm ${pnpmV ?? 'not found'}`, 'run: corepack enable  (then open a new terminal)');
const gitV = run('git --version');
if (gitV) ok(gitV);
else
  info(
    "! git is not on this terminal's PATH: fine if you pull with GitHub Desktop or your IDE; to use `git pull` here, install Git for Windows",
  );
const dockerV = run('docker version --format "{{.Server.Version}}"');
if (dockerV) ok(`Docker Engine ${dockerV} (running)`);
else bad('Docker is not running or not installed', 'install Docker Desktop and start it');
const composeV = run('docker compose version --short');
composeV
  ? ok(`Docker Compose ${composeV}`)
  : bad('Docker Compose (v2 or newer) not found', 'update Docker Desktop');

console.log('\nThis copy of the repo');
run('git fetch -q origin');
const behind = Number(run('git rev-list --count HEAD..origin/main') ?? 'NaN');
if (behind === 0) ok(`up to date with origin/main (${run('git rev-parse --short HEAD')})`);
else if (Number.isFinite(behind)) bad(`${behind} commit(s) behind origin/main`, 'run: git pull');
else info('could not compare with origin/main');
const composeText = readFileSync(compose, 'utf8');
const pgPublished = Number(/postgres:[\s\S]*?ports: \["(\d+):5432"\]/.exec(composeText)?.[1] ?? 0);
info(`docker-compose.yml publishes PostgreSQL on host port ${pgPublished}`);

console.log('\nDatabases installed on this machine (they can take the default ports)');
if (win) {
  const services = run('sc query type= service state= all') ?? '';
  const names = [...services.matchAll(/SERVICE_NAME:\s*(\S+)/g)].map((m) => m[1]!);
  const found = names.filter((n) => /postgres|mongo|redis|memurai|valkey|mysql/i.test(n));
  if (!found.length) ok('no PostgreSQL, MongoDB or Redis Windows service found');
  for (const n of found) {
    const state = /STATE\s*:\s*\d+\s+(\w+)/.exec(run(`sc query "${n}"`) ?? '')?.[1] ?? '?';
    info(`• ${n} (${state.toLowerCase()})`);
  }
} else {
  const which = ['postgres', 'pg_ctl', 'mongod', 'redis-server'].filter((b) => run(`command -v ${b}`));
  which.length
    ? which.forEach((b) => info(`• ${b} is installed`))
    : ok('no local PostgreSQL, MongoDB or Redis binaries');
}

// Windows (Hyper-V, WSL, Docker) reserves blocks of ports, mostly from 49152 up; Docker can't
// publish a port inside one: "An attempt was made to access a socket in a way forbidden by its
// access permissions".
console.log('\nPorts the stack publishes');
const stackPorts = [
  ...new Set([
    ...[...composeText.matchAll(/ports: \["(\d+):\d+"\]/g)].map((m) => Number(m[1])),
    8090, // DLR Receiver (DLR_PORT)
    8092, // Campaign API (API_PORT)
  ]),
].sort((a, b) => a - b);
if (win) {
  const excluded = [
    ...(run('netsh interface ipv4 show excludedportrange protocol=tcp') ?? '').matchAll(
      /^\s*(\d+)\s+(\d+)/gm,
    ),
  ].map((m) => [Number(m[1]), Number(m[2])] as const);
  const blocked = stackPorts.filter((p) => excluded.some(([a, b]) => p >= a && p <= b));
  if (blocked.length) {
    bad(
      `Windows reserves port(s) ${blocked.join(', ')}, so Docker can't publish them`,
      'in an administrator terminal run: net stop winnat && net start winnat   (then pnpm local:up); if they stay reserved, change the left-hand port in infra/local/docker-compose.yml and the matching URL in .env.local',
    );
  } else ok(`none of ${stackPorts.join(', ')} is reserved by Windows`);
} else info(`${stackPorts.join(', ')}`);

console.log('\n.env.local');
const envPath = join(root, '.env.local');
if (!existsSync(envPath)) {
  bad('.env.local is missing', 'run: pnpm local:env');
} else {
  const env = readEnvFile(envPath);
  const example = readEnvFile(join(root, '.env.local.example'));
  for (const k of ['PG_URL', 'CONFIG_DB_URI', 'REDIS_URL', 'AWS_ENDPOINT_URL']) {
    if (env[k] !== example[k]) info(`${k} differs from .env.local.example`);
    if (process.env[k] && process.env[k] !== env[k]) {
      bad(
        `${k} is also set in your system environment, and that value wins over .env.local`,
        `remove ${k} from your environment variables (Windows: System Properties → Environment Variables)`,
      );
    }
  }
  const pgAt = urlParts(env.PG_URL, 5432);
  if (pgAt && pgPublished && pgAt.port !== pgPublished) {
    bad(
      `PG_URL uses port ${pgAt.port}, but the container is on ${pgPublished}`,
      'run: pnpm local:env --force  (after git pull)',
    );
  } else if (pgAt) ok(`PG_URL points at ${pgAt.host}:${pgAt.port}`);

  console.log('\nContainers');
  const ps = run(`docker compose -f "${compose}" ps --format json`) ?? '';
  const rows = (
    ps.startsWith('[')
      ? JSON.parse(ps)
      : ps
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
  ) as {
    Service: string;
    State: string;
    Publishers?: { PublishedPort: number; TargetPort: number }[];
  }[];
  if (!rows.length) bad('the local stack is not running', 'run: pnpm local:up');
  for (const r of rows) {
    const ports = (r.Publishers ?? [])
      .filter((p) => p.PublishedPort)
      .map((p) => `${p.PublishedPort}→${p.TargetPort}`);
    r.State === 'running'
      ? ok(`${r.Service} running ${[...new Set(ports)].join(', ')}`)
      : bad(`${r.Service} is ${r.State}`, 'run: pnpm local:up');
  }

  console.log('\nWho answers on each port');
  const checks: [string, string | undefined, number][] = [
    ['PostgreSQL', env.PG_URL, 5432],
    ['MongoDB', env.CONFIG_DB_URI, 27017],
    ['Valkey', env.REDIS_URL, 6379],
    ['Floci', env.AWS_ENDPOINT_URL, 4566],
  ];
  for (const [name, u, def] of checks) {
    const at = urlParts(u, def);
    if (!at) continue;
    const up = await tcp(at.host, at.port);
    const who = listeners(at.port);
    if (!up) bad(`${name}: nothing answers on ${at.host}:${at.port}`, 'run: pnpm local:up');
    else ok(`${name}: ${at.host}:${at.port} is open`);
    if (who.length) info(`listening: ${who.join(', ')}`);
    // Docker Desktop publishes each port through its own processes (two on Windows).
    const others = who.filter(
      (w) => !/^(com\.docker\.|wslrelay|vpnkit|docker-proxy|dockerd|Docker)/i.test(w),
    );
    if (others.length && others.length < who.length) {
      bad(
        `${name}: ${others.join(', ')} also listens on port ${at.port}, besides Docker`,
        'stop that program, or move the stack to another port in infra/local/docker-compose.yml and .env.local',
      );
    }
  }

  console.log('\nLogins');
  const client = new pg.Client({ connectionString: env.PG_URL, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    const v = await client.query<{ v: string }>("SELECT current_setting('server_version') AS v");
    ok(`PostgreSQL accepts postgres/local (server ${v.rows[0]!.v})`);
  } catch (err) {
    const e = err as { code?: string; message: string };
    bad(
      `PostgreSQL: ${e.message}`,
      e.code === '28P01'
        ? 'another PostgreSQL answered (see "listening" above), or .env.local is stale: git pull, pnpm local:env --force, pnpm local:down, pnpm local:up'
        : 'run: pnpm local:up',
    );
  } finally {
    await client.end().catch(() => {});
  }
  const mongo = new MongoClient(env.CONFIG_DB_URI ?? '', { serverSelectionTimeoutMS: 3000 });
  try {
    await mongo.connect();
    const b = await mongo.db('admin').command({ buildInfo: 1 });
    ok(`MongoDB answers (server ${b.version})`);
  } catch (err) {
    bad(`MongoDB: ${(err as Error).message}`);
  } finally {
    await mongo.close().catch(() => {});
  }
  const redis = new Redis(env.REDIS_URL ?? '', {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    connectTimeout: 3000,
    retryStrategy: () => null,
  });
  redis.on('error', () => {});
  try {
    await redis.connect();
    const server = /(?:valkey|redis)_version:(\S+)/.exec(await redis.info('server'))?.[0];
    ok(`Valkey answers (${server ?? 'ok'})`);
  } catch (err) {
    bad(`Valkey: ${(err as Error).message}`);
  } finally {
    redis.disconnect();
  }
  if (!existsSync(join(root, 'infra/local/sftp/client_key'))) bad('SFTP key missing', 'run: pnpm local:keys');
  else ok('SFTP key present');
}

console.log(problems ? `\n${problems} problem(s) found.\n` : '\nAll good.\n');
process.exitCode = problems ? 1 : 0;
