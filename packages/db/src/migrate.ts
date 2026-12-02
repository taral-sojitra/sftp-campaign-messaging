import init from '../migrations/0001_init';
import type { Db } from './sql';

/** Migrations in order. Add new ones at the end; never edit one that has shipped. */
export const MIGRATIONS: readonly { id: string; sql: string }[] = [{ id: '0001_init', sql: init }];

/**
 * Applies pending migrations, each in its own transaction, and records them in
 * schema_migrations. An advisory lock stops two tasks migrating at once, so pass one
 * connection (a PoolClient), not a pool.
 */
export async function migrate(db: Db, log: (msg: string) => void = () => {}): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  await db.query('SELECT pg_advisory_lock(727001)');
  try {
    const { rows } = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
    const done = new Set(rows.map((r) => r.id));
    const applied: string[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      log(`applying ${m.id}`);
      await db.exec(`BEGIN;\n${m.sql}\nINSERT INTO schema_migrations (id) VALUES ('${m.id}');\nCOMMIT;`);
      applied.push(m.id);
    }
    return applied;
  } catch (err) {
    await db.exec('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await db.query('SELECT pg_advisory_unlock(727001)');
  }
}
