import type pg from 'pg';

/**
 * The small database surface every repository uses. A pg Pool or PoolClient fits it, and so
 * does PGlite (in-process PostgreSQL) in tests. Logic relies on RETURNING rows, never on
 * driver-specific row counts.
 */
export interface Db {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
  /** Runs several statements at once (migrations). */
  exec(sql: string): Promise<unknown>;
}

/** A Db that can also run a function in one transaction on one connection. */
export interface Database extends Db {
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
}

interface PgLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** Wraps a pg Pool or PoolClient. */
export function fromPg(pg: PgLike): Db {
  return {
    query: (text, params) => pg.query(text, params) as never,
    exec: (sql) => pg.query(sql),
  };
}

/** Wraps a pg Pool: queries use any free connection, tx() pins one. */
export function fromPool(pool: pg.Pool): Database {
  return {
    ...fromPg(pool),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(fromPg(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
