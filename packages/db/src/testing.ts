import type { Database, Db } from './sql';

/**
 * Test helper: wraps PGlite (real PostgreSQL compiled to WebAssembly, in-process) as a
 * Database, so tests run the production SQL without Docker. Typed structurally so this
 * file never pulls PGlite into a service bundle.
 */
interface PGliteLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  exec(sql: string): Promise<unknown>;
  transaction<T>(fn: (tx: PGliteTxLike) => Promise<T>): Promise<T>;
}
interface PGliteTxLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  exec(sql: string): Promise<unknown>;
}

function wrap(pg: PGliteTxLike): Db {
  return {
    query: (text, params) => pg.query(text, params) as never,
    exec: (sql) => pg.exec(sql),
  };
}

export function pgliteDatabase(pg: PGliteLike): Database {
  return { ...wrap(pg), tx: (fn) => pg.transaction((tx) => fn(wrap(tx))) };
}

/** Test helper: a RUNNING campaign with one language, its chunks and encrypted messages. */
export interface SeedRow {
  msisdn: string;
  vars: string[];
  cta?: string;
  image?: string;
}

export interface SeedOptions {
  accountId: string;
  channel: 1 | 2;
  day: string;
  keyId: string;
  keys: import('@scm/crypto').Subkeys;
  rows: SeedRow[];
  chunkSize: number;
  template: string;
  varNames: string[];
  templateId?: string;
  header?: string;
  langCode?: string;
  cta?: string;
  image?: string;
  campaignKey?: string;
}

export async function seedCampaign(
  db: Db,
  o: SeedOptions,
): Promise<{ campaignId: number; langId: number; chunkIds: number[] }> {
  const { encodeVars, encrypt } = await import('@scm/crypto');
  const { formatRef } = await import('@scm/core');
  const campaignId = (
    await db.query<{ id: number }>(
      `INSERT INTO campaigns (account_id, campaign_key, mmsg_sha256, day, channel, status, key_id, report_due_at)
       VALUES ($1, $2, $3, $4, $5, 1, $6, $7) RETURNING id`,
      [
        o.accountId,
        o.campaignKey ?? `K-${Math.random()}`,
        Buffer.from(String(Math.random())),
        o.day,
        o.channel,
        o.keyId,
        new Date(),
      ],
    )
  ).rows[0]!.id;
  const langId = (
    await db.query<{ id: number }>(
      `INSERT INTO campaign_languages (campaign_id, language, lang_code, dlr_url, template, template_id, header, cta, image, var_names, status, rows_total, rows_rejected)
       VALUES ($1, 'English', $2, 'http://dlr', $3, $4, $5, $6, $7, $8, 3, $9, 0) RETURNING id`,
      [
        campaignId,
        o.langCode ?? null,
        o.template,
        o.templateId ?? null,
        o.header ?? null,
        o.cta ?? null,
        o.image ?? null,
        o.varNames,
        o.rows.length,
      ],
    )
  ).rows[0]!.id;
  const chunkIds: number[] = [];
  for (let seq = 0; seq * o.chunkSize < o.rows.length; seq++) {
    const part = o.rows.slice(seq * o.chunkSize, (seq + 1) * o.chunkSize);
    const chunkId = (
      await db.query<{ id: number }>(
        `INSERT INTO chunks (campaign_id, campaign_lang_id, seq, account_id, day, size) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [campaignId, langId, seq, o.accountId, o.day, part.length],
      )
    ).rows[0]!.id;
    chunkIds.push(chunkId);
    for (const [n, r] of part.entries()) {
      const payload = encrypt(
        o.keys,
        formatRef({ day: o.day, chunkId, n }),
        encodeVars({
          vars: r.vars,
          ...(r.cta ? { cta: r.cta } : {}),
          ...(r.image ? { image: r.image } : {}),
        }),
      );
      await db.query(
        `INSERT INTO messages (msisdn, sftp_key, day, chunk_id, n, payload) VALUES ($1, gen_random_uuid(), $2, $3, $4, $5)`,
        [r.msisdn, o.day, chunkId, n, payload],
      );
    }
  }
  return { campaignId, langId, chunkIds };
}
