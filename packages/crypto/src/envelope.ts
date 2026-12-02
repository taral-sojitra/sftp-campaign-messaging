import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from 'node:crypto';

/**
 * Message variables are encrypted with AES-256-GCM under a data key per org per IST day.
 * Two subkeys are derived from the data key with HKDF, one for encryption and one for IVs,
 * so one key never serves two algorithms. The IV is the first 12 bytes of
 * HMAC-SHA256(ivKey, messageKey): unique because each data key serves one org for one day
 * and each message key is unique within a day, and a payload is never re-encrypted.
 * The message key is also the additional authenticated data, so a payload can't be moved
 * to another row. Stored bytes: ciphertext || 16-byte tag.
 */

const TAG_BYTES = 16;
const IV_BYTES = 12;

export interface Subkeys {
  enc: Buffer;
  iv: Buffer;
}

export function deriveSubkeys(dataKey: Uint8Array): Subkeys {
  if (dataKey.length !== 32) throw new Error('Data key must be 32 bytes (AES-256)');
  const derive = (info: string) => Buffer.from(hkdfSync('sha256', dataKey, Buffer.alloc(0), info, 32));
  return { enc: derive('scm/payload/enc/v1'), iv: derive('scm/payload/iv/v1') };
}

function ivFor(keys: Subkeys, messageKey: string): Buffer {
  return createHmac('sha256', keys.iv).update(messageKey).digest().subarray(0, IV_BYTES);
}

export function encrypt(keys: Subkeys, messageKey: string, plaintext: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-256-gcm', keys.enc, ivFor(keys, messageKey));
  cipher.setAAD(Buffer.from(messageKey));
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

export function decrypt(keys: Subkeys, messageKey: string, payload: Uint8Array): Buffer {
  if (payload.length < TAG_BYTES) throw new Error('Payload too short');
  const body = payload.subarray(0, payload.length - TAG_BYTES);
  const tag = payload.subarray(payload.length - TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', keys.enc, ivFor(keys, messageKey));
  decipher.setAAD(Buffer.from(messageKey));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}
