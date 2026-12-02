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
