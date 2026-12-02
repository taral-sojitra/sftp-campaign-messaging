import { createHmac, timingSafeEqual } from 'node:crypto';
import { now } from '@scm/core';

/** A signed-in portal user. One user document is one account, so sub is the account id. */
export interface Session {
  sub: string;
  email: string;
  /** Expiry, in epoch seconds. */
  exp: number;
}

export const SESSION_COOKIE = 'scm_session';
export const SESSION_TTL_S = 12 * 3600;

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const mac = (body: string, key: string) => createHmac('sha256', key).update(body).digest();

/** <base64url JSON>.<base64url HMAC-SHA256>, with the key from Secrets Manager. */
export function signSession(s: Omit<Session, 'exp'>, key: string, ttlS = SESSION_TTL_S): string {
  const body = b64(JSON.stringify({ ...s, exp: Math.floor(now().getTime() / 1000) + ttlS }));
  return `${body}.${b64(mac(body, key))}`;
}

export function verifySession(token: string | undefined, key: string): Session | null {
  if (!token) return null;
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return null;
  const want = mac(body, key);
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Session;
    if (typeof s.sub !== 'string' || typeof s.exp !== 'number') return null;
    return s.exp * 1000 > now().getTime() ? s : null;
  } catch {
    return null;
  }
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** HttpOnly and SameSite=Strict: page scripts can't read it and other sites can't send it. */
export function sessionCookie(value: string, secure: boolean, maxAgeS = SESSION_TTL_S): string {
  return [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeS}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}
