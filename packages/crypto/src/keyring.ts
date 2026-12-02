import { DecryptCommand, GenerateDataKeyCommand, type KMSClient } from '@aws-sdk/client-kms';
import { type Subkeys, deriveSubkeys } from './envelope';

/** KMS operations the keyring needs; the real one wraps KMSClient, tests pass a fake. */
export interface DataKeyKms {
  generate(context: Record<string, string>): Promise<{ plaintext: Uint8Array; ciphertext: Uint8Array }>;
  decrypt(ciphertext: Uint8Array, context: Record<string, string>): Promise<Uint8Array>;
}

/** Where encrypted data keys are kept: the data_keys table. */
export interface DataKeyStore {
  get(id: string): Promise<Uint8Array | null>;
  /** Inserts unless the id exists (ON CONFLICT DO NOTHING). True if this call inserted it. */
  insertIfAbsent(id: string, encryptedKey: Uint8Array): Promise<boolean>;
}

export function kmsDataKeys(client: KMSClient, keyId: string): DataKeyKms {
  return {
    async generate(context) {
      const r = await client.send(
        new GenerateDataKeyCommand({ KeyId: keyId, KeySpec: 'AES_256', EncryptionContext: context }),
      );
      if (!r.Plaintext || !r.CiphertextBlob) throw new Error('KMS returned no data key');
      return { plaintext: r.Plaintext, ciphertext: r.CiphertextBlob };
    },
    async decrypt(ciphertext, context) {
      const r = await client.send(
        new DecryptCommand({ CiphertextBlob: ciphertext, EncryptionContext: context }),
      );
      if (!r.Plaintext) throw new Error('KMS returned no plaintext');
      return r.Plaintext;
    },
  };
}

/** Key id stored on the campaign: <org_id>:<yyyymmdd>. */
export function dataKeyId(orgId: string, day: string): string {
  return `${orgId}:${day.replaceAll('-', '')}`;
}

function contextFor(id: string): Record<string, string> {
  const at = id.lastIndexOf(':');
  return { org_id: id.slice(0, at), day: id.slice(at + 1) };
}

/**
 * One data key per org per day, so KMS is called a few times a day, not per message.
 * Race-safe: if two tasks create the same day's key at once, both end up using the one
 * that was saved first, and nothing is encrypted before the key is saved.
 */
export class Keyring {
  private cache = new Map<string, { keys: Promise<Subkeys>; until: number }>();

  constructor(
    private readonly kms: DataKeyKms,
    private readonly store: DataKeyStore,
    private readonly ttlMs = 3_600_000,
  ) {}

  /** For encrypting: gets or creates the key. The id goes on the campaign as key_id. */
  async forWrite(orgId: string, day: string): Promise<{ id: string; keys: Subkeys }> {
    const id = dataKeyId(orgId, day);
    return { id, keys: await this.cached(id, () => this.getOrCreate(id)) };
  }

  /** For decrypting: the key must already exist. */
  forRead(id: string): Promise<Subkeys> {
    return this.cached(id, async () => {
      const stored = await this.store.get(id);
      if (!stored) throw new Error(`Data key ${id} not found`);
      return deriveSubkeys(await this.kms.decrypt(stored, contextFor(id)));
    });
  }

  private cached(id: string, load: () => Promise<Subkeys>): Promise<Subkeys> {
    const hit = this.cache.get(id);
    if (hit && hit.until > Date.now()) return hit.keys;
    const keys = load();
    keys.catch(() => this.cache.delete(id));
    this.cache.set(id, { keys, until: Date.now() + this.ttlMs });
    return keys;
  }

  private async getOrCreate(id: string): Promise<Subkeys> {
    const context = contextFor(id);
    const existing = await this.store.get(id);
    if (existing) return deriveSubkeys(await this.kms.decrypt(existing, context));
    const fresh = await this.kms.generate(context);
    if (await this.store.insertIfAbsent(id, fresh.ciphertext)) return deriveSubkeys(fresh.plaintext);
    // Another task saved a key first: use that one and discard ours.
    const winner = await this.store.get(id);
    if (!winner) throw new Error(`Data key ${id} vanished after a conflicting insert`);
    return deriveSubkeys(await this.kms.decrypt(winner, context));
  }
}
