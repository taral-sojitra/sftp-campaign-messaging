import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const SAMPLES = join(import.meta.dirname, '../../../samples');

export function sample(channel: 'sms' | 'whatsapp', kind: 'MMSG' | 'MDN'): Buffer {
  const dir = join(SAMPLES, channel);
  const name = readdirSync(dir).find((f) => f.includes(`_${kind}_`));
  if (!name) throw new Error(`No ${kind} sample in ${dir}`);
  return readFileSync(join(dir, name));
}

export async function* chunks(buf: Buffer, size = 7): AsyncGenerator<Buffer> {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
}
