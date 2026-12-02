import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { type AccountConfig, toAccountConfig } from '@scm/config';
import type { Alert, Alerter } from './alerts';
import type { ObjectStore } from './objects';
import type { QueueSender } from './queue';

/** In-memory stand-ins for S3, SQS and email, for service tests. */

export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, Buffer>();
  async putFile(key: string, path: string) {
    this.objects.set(key, await readFile(path));
  }
  async put(key: string, body: Buffer | string) {
    this.objects.set(key, Buffer.isBuffer(body) ? body : Buffer.from(body));
  }
  private need(key: string): Buffer {
    const b = this.objects.get(key);
    if (!b) throw Object.assign(new Error(`NoSuchKey ${key}`), { name: 'NoSuchKey' });
    return b;
  }
  async getStream(key: string) {
    const b = this.need(key);
    // Small chunks, like a network stream, so parsers see split lines.
    const parts: Buffer[] = [];
    for (let i = 0; i < b.length; i += 64) parts.push(b.subarray(i, i + 64));
    return Readable.from(parts);
  }
  async getBytes(key: string) {
    return this.need(key);
  }
  async lastByte(key: string) {
    const b = this.need(key);
    return b.length ? b[b.length - 1]! : null;
  }
}

export class MemoryQueue implements QueueSender {
  readonly sent: { queue: string; body: unknown }[] = [];
  async send(queue: string, body: unknown) {
    this.sent.push({ queue, body: JSON.parse(JSON.stringify(body)) });
  }
  async sendBatch(queue: string, bodies: unknown[]) {
    for (const b of bodies) await this.send(queue, b);
  }
  /** Removes and returns the bodies sent to one queue. */
  take<T>(queue: string): T[] {
    const out = this.sent.filter((m) => m.queue === queue).map((m) => m.body as T);
    for (let i = this.sent.length - 1; i >= 0; i--) if (this.sent[i]!.queue === queue) this.sent.splice(i, 1);
    return out;
  }
}

export class MemoryAlerter implements Alerter {
  readonly sent: Alert[] = [];
  private keys = new Set<string>();
  async alertOnce(alert: Alert) {
    if (this.keys.has(alert.key)) return false;
    this.keys.add(alert.key);
    this.sent.push(alert);
    return true;
  }
}

/** An account config as the portal would store it, with test defaults. */
export function testAccount(
  id: string,
  channel: 'sms' | 'whatsapp',
  v2: Record<string, unknown> = {},
  fields: Record<string, unknown> = {},
): AccountConfig {
  return toAccountConfig({
    _id: id,
    org_id: 'org-1',
    status: true,
    email: `${id}@client.test`,
    custom_fields: {
      channel,
      sftp_ip: '127.0.0.1',
      sftp_username: 'client',
      sftp_folder: `/in/${channel}/${id}`,
      schedule_frequency: '2-min',
      email: 'ops@client.test',
      ...fields,
      v2: {
        pickup_owner: 'v2',
        tps: 20,
        sftp_key_secret_arn: 'test/sftp-key',
        ...v2,
      },
    },
  });
}

export class MemoryMailer {
  readonly sent: import('./mailer').Mail[] = [];
  async send(mail: import('./mailer').Mail) {
    this.sent.push(mail);
  }
}
