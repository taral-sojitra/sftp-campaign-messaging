import type { Db } from './sql';

/**
 * error_catalog: each distinct (channel, code, description) once, referenced from
 * messages.err by a smallint. The text is kept exactly as Kaleyra sent it. A non-failure
 * description is stored with no code. Ids are cached for the life of the process.
 */
export class ErrorCatalog {
  private cache = new Map<string, Promise<number>>();

  constructor(private readonly db: Db) {}

  id(channel: number, code: string | null, description: string | null): Promise<number> {
    const k = JSON.stringify([channel, code, description]);
    let id = this.cache.get(k);
    if (!id) {
      id = this.lookup(channel, code, description);
      id.catch(() => this.cache.delete(k));
      this.cache.set(k, id);
    }
    return id;
  }

  private async lookup(channel: number, code: string | null, description: string | null): Promise<number> {
    const inserted = await this.db.query<{ id: number }>(
      `INSERT INTO error_catalog (channel, code, description) VALUES ($1, $2, $3)
       ON CONFLICT ON CONSTRAINT error_catalog_key DO NOTHING RETURNING id`,
      [channel, code, description],
    );
    if (inserted.rows[0]) return inserted.rows[0].id;
    const { rows } = await this.db.query<{ id: number }>(
      `SELECT id FROM error_catalog
       WHERE channel = $1 AND code IS NOT DISTINCT FROM $2 AND description IS NOT DISTINCT FROM $3`,
      [channel, code, description],
    );
    return rows[0]!.id;
  }
}
