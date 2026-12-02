import { randomBytes } from 'node:crypto';
import type { DataKeyKms } from './keyring';

/** Test helper: a KMS stand-in whose "ciphertext" is the key with a prefix. */
export const fakeKms: DataKeyKms = {
  async generate() {
    const plaintext = randomBytes(32);
    return { plaintext, ciphertext: Buffer.concat([Buffer.from('enc:'), plaintext]) };
  },
  async decrypt(ciphertext) {
    return Buffer.from(ciphertext).subarray(4);
  },
};
