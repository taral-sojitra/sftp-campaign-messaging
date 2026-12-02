import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { now } from '@scm/core';
import type { Logger } from '@scm/observability';
import type { QueueSender } from '@scm/runtime';

/** What goes on dlr-inbound: the callback as Kaleyra sent it; the Processor normalises it. */
export interface RawDlr {
  channel: 'sms' | 'whatsapp';
  received_at: string;
  payload: Record<string, unknown>;
  attempt?: number;
}

/**
 * Collects queue writes for up to maxWaitMs or maxItems, then sends them as one SQS batch.
 * Every add() resolves when its batch is stored, or rejects if the batch failed.
 */
export class Batcher<T> {
  private items: { item: T; resolve: () => void; reject: (e: unknown) => void }[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly flushFn: (items: T[]) => Promise<void>,
    private readonly maxItems = 10,
    private readonly maxWaitMs = 50,
  ) {}

  add(item: T): Promise<void> {
    return new Promise((resolve, reject) => {
      this.items.push({ item, resolve, reject });
      if (this.items.length >= this.maxItems) void this.flush();
      else this.timer ??= setTimeout(() => void this.flush(), this.maxWaitMs);
    });
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.items.splice(0, this.maxItems);
    if (!batch.length) return;
    if (this.items.length) this.timer = setTimeout(() => void this.flush(), 0);
    try {
      await this.flushFn(batch.map((b) => b.item));
      for (const b of batch) b.resolve();
    } catch (err) {
      for (const b of batch) b.reject(err);
    }
  }
}

const digest = (s: string) => createHash('sha256').update(s).digest();

export interface ReceiverDeps {
  sender: QueueSender;
  /** The X-Callback-Key value set in Kaleyra's callback profiles. */
  callbackKey: () => Promise<string>;
  log: Logger;
}

/**
 * The DLR Receiver only authenticates and queues, so Kaleyra gets its answer in well under
 * 100 ms. SMS callback profiles may use GET (query string) or POST (JSON or form); the
 * WhatsApp status webhook is POST JSON. If SQS fails the answer is 503, so Kaleyra retries.
 */
export function buildServer(d: ReceiverDeps): FastifyInstance {
  const app = Fastify({ bodyLimit: 64 * 1024, logger: false });
  const batcher = new Batcher<RawDlr>((items) => d.sender.sendBatch('dlr-inbound', items));

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health') return;
    const given = req.headers['x-callback-key'];
    const expected = await d.callbackKey();
    if (typeof given !== 'string' || !timingSafeEqual(digest(given), digest(expected))) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });

  const accept =
    (channel: RawDlr['channel']) =>
    async (
      req: { body?: unknown; query?: unknown },
      reply: { code(c: number): { send(b: unknown): unknown } },
    ) => {
      const payload = (req.body && typeof req.body === 'object' ? req.body : req.query) as Record<
        string,
        unknown
      >;
      try {
        await batcher.add({ channel, received_at: now().toISOString(), payload });
        return reply.code(200).send({ ok: true });
      } catch (err) {
        d.log.error({ err, channel }, 'DLR enqueue failed');
        return reply.code(503).send({ error: 'try again' });
      }
    };

  app.get('/health', async () => ({ ok: true }));
  app.post('/dlr/kaleyra/sms', accept('sms'));
  app.get('/dlr/kaleyra/sms', accept('sms'));
  app.post('/dlr/kaleyra/whatsapp', accept('whatsapp'));
  return app;
}
