import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  type DataKeyKms,
  type DataKeyStore,
  Keyring,
  decodeVars,
  decrypt,
  deriveSubkeys,
  encodeVars,
  encrypt,
} from '../src/index';

describe('payload encryption', () => {
  const keys = deriveSubkeys(randomBytes(32));
  const plain = encodeVars({ vars: ['ASHA', 'https://example.link/a'] });

  it('round-trips and binds the payload to its message key', () => {
    const sealed = encrypt(keys, '20261201-1-0', plain);
    expect(decodeVars(decrypt(keys, '20261201-1-0', sealed))).toEqual({
      vars: ['ASHA', 'https://example.link/a'],
    });
    expect(() => decrypt(keys, '20261201-1-1', sealed)).toThrow();
  });

  it('stores only ciphertext and the tag: 16 bytes of overhead', () => {
    expect(encrypt(keys, 'k', plain).length).toBe(plain.length + 16);
  });

  it('keeps a WhatsApp Cta or Image override', () => {
    expect(decodeVars(encodeVars({ vars: [], cta: 'X1' }))).toEqual({ vars: [], cta: 'X1' });
    expect(decodeVars(encodeVars({ vars: ['a'], image: 'https://i' }))).toEqual({
      vars: ['a'],
      image: 'https://i',
    });
  });
});

describe('keyring', () => {
  function fakes() {
    let generated = 0;
    const saved = new Map<string, Uint8Array>();
    const kms: DataKeyKms = {
      async generate() {
        generated++;
        const plaintext = randomBytes(32);
        return { plaintext, ciphertext: Buffer.concat([Buffer.from('enc:'), plaintext]) };
      },
      async decrypt(ciphertext) {
        return Buffer.from(ciphertext).subarray(4);
      },
    };
    const store: DataKeyStore = {
      async get(id) {
        return saved.get(id) ?? null;
      },
      async insertIfAbsent(id, key) {
        await new Promise((r) => setTimeout(r, 5)); // let the racing task run
        if (saved.has(id)) return false;
        saved.set(id, key);
        return true;
      },
    };
    return { kms, store, generatedCount: () => generated };
  }

  it('makes two racing tasks use the same saved key', async () => {
    const f = fakes();
    const a = new Keyring(f.kms, f.store);
    const b = new Keyring(f.kms, f.store);
    const [ka, kb] = await Promise.all([
      a.forWrite('org-1', '2026-12-02'),
      b.forWrite('org-1', '2026-12-02'),
    ]);
    expect(ka.id).toBe('org-1:20261202');
    expect(f.generatedCount()).toBe(2);
    const sealed = encrypt(ka.keys, 'k', Buffer.from('x'));
    expect(decrypt(kb.keys, 'k', sealed).toString()).toBe('x');
    expect(decrypt(await new Keyring(f.kms, f.store).forRead(ka.id), 'k', sealed).toString()).toBe('x');
  });
});
