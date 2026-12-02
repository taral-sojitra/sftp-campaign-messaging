import type { DataKeyStore } from '@scm/crypto';
import type { Db } from './sql';

/** data_keys table as the Keyring's store. */
export function dataKeyStore(db: Db): DataKeyStore {
  return {
    async get(id) {
      const { rows } = await db.query<{ encrypted_key: Uint8Array }>(
        'SELECT encrypted_key FROM data_keys WHERE id = $1',
        [id],
      );
      return rows[0]?.encrypted_key ?? null;
    },
    async insertIfAbsent(id, encryptedKey) {
      const { rows } = await db.query<{ id: string }>(
        'INSERT INTO data_keys (id, encrypted_key) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id',
        [id, Buffer.from(encryptedKey)],
      );
      return rows.length === 1;
    },
  };
}
