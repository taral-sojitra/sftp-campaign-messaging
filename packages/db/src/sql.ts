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
