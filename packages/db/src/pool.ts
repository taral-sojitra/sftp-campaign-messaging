import { readFileSync } from 'node:fs';
import pg from 'pg';

export interface PoolOptions {
  max?: number;
  applicationName?: string;
  /** Path to the Amazon RDS CA bundle; when set, TLS is required and verified. */
  sslCaPath?: string;
  statementTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
}

/**
 * PostgreSQL runs one process per connection, so pools stay small (10 per task). Every
 * session gets a statement timeout and an idle-in-transaction timeout: one forgotten open
 * transaction would stop PostgreSQL from cleaning old row versions on today's partition.
 */
export function createPool(url: string, opts: PoolOptions = {}): pg.Pool {
  const statement = opts.statementTimeoutMs ?? 60_000;
  const idle = opts.idleInTransactionTimeoutMs ?? 60_000;
  return new pg.Pool({
    connectionString: url,
    max: opts.max ?? 10,
    application_name: opts.applicationName ?? 'scm',
    options: `-c statement_timeout=${statement} -c idle_in_transaction_session_timeout=${idle}`,
    ...(opts.sslCaPath
      ? { ssl: { ca: readFileSync(opts.sslCaPath, 'utf8'), rejectUnauthorized: true } }
      : {}),
  });
}

/** Runs fn in one transaction on one connection. */
export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
