import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { extname, join } from 'node:path';
import bcrypt from 'bcryptjs';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AccountConfig, LoginRecord } from '@scm/config';
import { folderDateOfDay, istDay } from '@scm/core';
import type { Database } from '@scm/db';
import type { Logger } from '@scm/observability';
import type { ObjectStore, Redis } from '@scm/runtime';
import { Campaigns, parseApiDate } from './campaigns';
import { ApiError, notFound } from './errors';
import { SESSION_COOKIE, readCookie, sessionCookie, signSession, verifySession } from './session';

export interface ApiDeps {
  db: Database;
  redis: Redis;
  accounts: {
    get(id: string): Promise<AccountConfig>;
    findLogin(email: string): Promise<LoginRecord | null>;
  };
  /** Reports in S3 (reports/<account>/<dd-mm-yyyy>/<key>_Report.csv). */
  objects: Pick<ObjectStore, 'getStream'>;
  /** HMAC key for session cookies, from Secrets Manager. */
  sessionKey: () => Promise<string>;
  /** A user with this many failed portal logins can't sign in. */
  maxBadLogins: number;
  /** Folder with the built UI (index.html, app.js, app.css); none serves the API alone. */
  uiDir?: string;
  log: Logger;
}

/** Requests per second per signed-in user. */
export const USER_RATE = 10;
/** Login attempts per second per client IP. */
const LOGIN_RATE = 5;
/** Failed logins per email before a 15-minute wait. */
const LOGIN_FAILS = 5;
const LOGIN_FAIL_WINDOW_S = 15 * 60;

// Checked when the email is unknown, so that costs the same time as a wrong password.
let dummyHash: string | undefined;
const dummy = () => (dummyHash ??= bcrypt.hashSync(randomBytes(16).toString('hex'), 10));

const LoginBody = z.object({
  email: z.string().trim().min(3).max(254),
  password: z.string().min(1).max(200),
});
const ListQuery = z.object({
  date: z.string().optional(),
  status: z.string().optional(),
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');

/**
 * The Campaign API and UI, behind the ALB. Clients sign in with their portal email and
 * password; one portal user is one account, and every campaign query filters by it.
 */
export function buildApi(d: ApiDeps): FastifyInstance {
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 16 * 1024 });
  const campaigns = new Campaigns(d.db, d.redis);
  const ui = loadUi(d.uiDir);

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof z.ZodError) {
      const message = err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
      return reply.code(400).send({ error: { code: 'BAD_REQUEST', message } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: 'BAD_REQUEST', message: (err as Error).message } });
    }
    d.log.error({ err, url: req.url, method: req.method }, 'request failed');
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong. Try again.' } });
  });
  app.setNotFoundHandler((req, reply) =>
    reply
      .code(404)
      .send({ error: { code: 'NOT_FOUND', message: `No route ${req.method} ${req.url.split('?')[0]}` } }),
  );

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  // Cookies are SameSite=Strict; as a second guard, a POST from another origin is refused.
  app.addHook('onRequest', async (req) => {
    if (req.method !== 'POST') return;
    const origin = req.headers.origin;
    if (origin === undefined) return;
    if (hostOf(origin) !== req.headers.host)
      throw new ApiError(403, 'BAD_ORIGIN', 'Cross-site request refused');
  });

  const limit = async (key: string, max: number) => {
    const k = `rl:${key}:${Math.floor(Date.now() / 1000)}`;
    const res = await d.redis.multi().incr(k).expire(k, 2).exec();
    if (Number(res?.[0]?.[1] ?? 0) > max) {
      throw new ApiError(429, 'RATE_LIMITED', `Too many requests: at most ${max} a second`);
    }
  };

  /** Signed-in user, active portal account, and within the per-user rate. */
  const auth = async (req: FastifyRequest) => {
    const s = verifySession(readCookie(req.headers.cookie, SESSION_COOKIE), await d.sessionKey());
    if (!s) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue');
    await limit(`user:${s.sub}`, USER_RATE);
    let acct: AccountConfig;
    try {
      acct = await d.accounts.get(s.sub);
    } catch {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue');
    }
    if (!acct.active) throw new ApiError(401, 'UNAUTHENTICATED', 'This login is disabled');
    return { session: s, account: acct };
  };
  const campaignId = (req: FastifyRequest) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isInteger(id) || id <= 0 || id > 2 ** 31 - 1) throw notFound();
    return id;
  };

  app.get('/healthz', async () => ({ ok: true }));

  app.post('/v1/auth/login', async (req, reply) => {
    await limit(`ip:${req.ip}`, LOGIN_RATE);
    const body = LoginBody.parse(req.body ?? {});
    const failKey = `login:fail:${sha1(body.email.toLowerCase())}`;
    if (Number(await d.redis.get(failKey)) >= LOGIN_FAILS) {
      throw new ApiError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed sign-ins. Try again in 15 minutes.');
    }
    const user = await d.accounts.findLogin(body.email);
    const ok = await bcrypt.compare(body.password, user?.passwordHash ?? dummy());
    if (!user || !user.passwordHash || !ok) {
      await d.redis.multi().incr(failKey).expire(failKey, LOGIN_FAIL_WINDOW_S).exec();
      d.log.info({ known: !!user }, 'sign-in failed');
      throw new ApiError(401, 'INVALID_LOGIN', 'Email or password is wrong');
    }
    // Checked after the password, so these answers don't reveal which emails exist.
    if (!user.active) throw new ApiError(403, 'ACCOUNT_DISABLED', 'This login is disabled');
    if (user.badLogins >= d.maxBadLogins) {
      throw new ApiError(403, 'ACCOUNT_LOCKED', 'This login is locked. Reset your password in the portal.');
    }
    await d.redis.del(failKey);
    const acct = await d.accounts.get(user.id);
    const token = signSession({ sub: user.id, email: user.email }, await d.sessionKey());
    reply.header('Set-Cookie', sessionCookie(token, isHttps(req)));
    d.log.info({ account: user.id }, 'signed in');
    return me(acct, user.email, await d.redis.get(`paused:account:${acct.id}`));
  });

  app.post('/v1/auth/logout', async (req, reply) => {
    reply.header('Set-Cookie', sessionCookie('', isHttps(req), 0));
    return { ok: true };
  });

  app.get('/v1/me', async (req) => {
    const { session, account } = await auth(req);
    return me(account, session.email, await d.redis.get(`paused:account:${account.id}`));
  });

  app.get('/v1/campaigns', async (req) => {
    const { account } = await auth(req);
    const q = ListQuery.parse(req.query);
    const day = q.date ? parseApiDate(q.date) : istDay();
    if (!day) throw new ApiError(400, 'BAD_DATE', 'date must be dd-mm-yyyy');
    const page = await campaigns.list(account.id, {
      day,
      limit: q.limit,
      ...(q.status ? { status: q.status.toUpperCase() } : {}),
      ...(q.cursor ? { cursor: q.cursor } : {}),
    });
    return { date: folderDateOfDay(day), ...page };
  });

  app.get('/v1/campaigns/:id', async (req) => {
    const { account } = await auth(req);
    return campaigns.detail(account.id, campaignId(req));
  });

  app.get('/v1/campaigns/:id/history', async (req) => {
    const { account } = await auth(req);
    return campaigns.history(account.id, campaignId(req));
  });

  app.get('/v1/campaigns/:id/failures', async (req) => {
    const { account } = await auth(req);
    return campaigns.failures(account.id, campaignId(req));
  });

  app.get('/v1/campaigns/:id/report', async (req, reply) => {
    const { account } = await auth(req);
    const { key, fileName } = await campaigns.report(account.id, campaignId(req));
    let body: Readable;
    try {
      body = await d.objects.getStream(key);
    } catch {
      throw new ApiError(404, 'REPORT_MISSING', 'The report file is missing. Ask support to rebuild it.');
    }
    const safe = fileName.replace(/[^\w.-]/g, '_');
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${safe}"`)
      .send(body);
  });

  app.post('/v1/campaigns/:id/stop', async (req) => {
    const { account, session } = await auth(req);
    const r = await campaigns.stop(account.id, campaignId(req), session.email);
    d.log.info({ account: account.id, campaign: campaignId(req), status: r.status }, 'campaign stop');
    return r;
  });

  app.post('/v1/campaigns/:id/resume', async (req) => {
    const { account, session } = await auth(req);
    const r = await campaigns.resume(account.id, campaignId(req), session.email);
    d.log.info({ account: account.id, campaign: campaignId(req), status: r.status }, 'campaign resume');
    return r;
  });

  app.post('/v1/campaigns/:id/reject', async (req) => {
    const { account, session } = await auth(req);
    const id = campaignId(req);
    if ((req.body as { confirm?: unknown } | undefined)?.confirm !== true) {
      throw new ApiError(400, 'CONFIRM_REQUIRED', 'Send {"confirm": true} to reject: it cannot be undone');
    }
    const r = await campaigns.reject(account.id, id, session.email);
    d.log.info({ account: account.id, campaign: id, status: r.status }, 'campaign reject');
    return r;
  });

  for (const [path, file] of Object.entries(ui)) {
    app.get(path, async (_req, reply) =>
      reply
        .header('Content-Type', file.type)
        .header(
          'Cache-Control',
          path.startsWith('/fonts/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        )
        .header(
          'Content-Security-Policy',
          "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        )
        .send(file.body),
    );
  }
  return app;
}

/** HTTPS as the browser sees it: behind the ALB, from X-Forwarded-Proto (trustProxy). */
function isHttps(req: FastifyRequest): boolean {
  return req.protocol === 'https';
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

function me(acct: AccountConfig, email: string, paused: string | null) {
  return {
    account: {
      id: acct.id,
      name: acct.name,
      email,
      channel: acct.channel,
      paused,
      // What happens to messages still unsent when the window closes at 9 PM.
      at_close: acct.v2.window_close_action,
    },
  };
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/** Every file of the built UI, read once at start-up; index.html is served at /. */
function loadUi(dir?: string): Record<string, { type: string; body: Buffer }> {
  if (!dir || !existsSync(join(dir, 'index.html'))) return {};
  const out: Record<string, { type: string; body: Buffer }> = {};
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else if (TYPES[extname(entry.name)]) {
        out[path === 'index.html' ? '/' : `/${path}`] = {
          type: TYPES[extname(entry.name)]!,
          body: readFileSync(join(dir, path)),
        };
      }
    }
  };
  walk('');
  return out;
}
