import { describe, expect, it } from 'vitest';
import { createLogger } from '@scm/observability';
import { MemoryQueue } from '@scm/runtime/testing';
import { type RawDlr, buildServer } from '../src/server';

const log = createLogger('test', 'test', 'silent');
const KEY = { 'x-callback-key': 'secret-key' };

function server(queue = new MemoryQueue()) {
  return { queue, app: buildServer({ sender: queue, callbackKey: async () => 'secret-key', log }) };
}

describe('DLR Receiver', () => {
  it('refuses callbacks without the right X-Callback-Key', async () => {
    const { app, queue } = server();
    expect(
      (await app.inject({ method: 'POST', url: '/dlr/kaleyra/sms', payload: { status: 'x' } })).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/dlr/kaleyra/sms',
          headers: { 'x-callback-key': 'nope' },
          payload: {},
        })
      ).statusCode,
    ).toBe(401);
    expect(queue.sent).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('queues SMS DLRs from POST JSON, POST form and GET query, and WhatsApp webhooks', async () => {
    const { app, queue } = server();
    const replies = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/dlr/kaleyra/sms',
        headers: KEY,
        payload: { status: 'DELIVERED', ref: 'a' },
      }),
      app.inject({
        method: 'POST',
        url: '/dlr/kaleyra/sms',
        headers: { ...KEY, 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'status=SENT&ref=b',
      }),
      app.inject({ method: 'GET', url: '/dlr/kaleyra/sms?status=FAILED&ref=c', headers: KEY }),
      app.inject({
        method: 'POST',
        url: '/dlr/kaleyra/whatsapp',
        headers: KEY,
        payload: { meta_object: { value: { statuses: [{ status: 'read' }] } }, extra_info: { ref: 'd' } },
      }),
    ]);
    expect(replies.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
    const bodies = queue.take<RawDlr>('dlr-inbound');
    const seen = bodies.map((b) => [
      b.channel,
      (b.payload.ref ?? (b.payload.extra_info as { ref: string }).ref) as string,
    ]);
    expect(seen.sort((x, y) => x[1]!.localeCompare(y[1]!))).toEqual([
      ['sms', 'a'],
      ['sms', 'b'],
      ['sms', 'c'],
      ['whatsapp', 'd'],
    ]);
    expect(bodies[0]!.received_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('sends up to 10 events per SQS request', async () => {
    const queue = new MemoryQueue();
    const batches: number[] = [];
    queue.sendBatch = async (_q, bodies) => void batches.push(bodies.length);
    const { app } = server(queue);
    await Promise.all(
      Array.from({ length: 23 }, (_, i) =>
        app.inject({ method: 'POST', url: '/dlr/kaleyra/sms', headers: KEY, payload: { ref: String(i) } }),
      ),
    );
    expect(batches.reduce((a, b) => a + b, 0)).toBe(23);
    expect(Math.max(...batches)).toBeLessThanOrEqual(10);
  });

  it('answers 503 when SQS fails, so Kaleyra retries', async () => {
    const queue = new MemoryQueue();
    queue.sendBatch = async () => {
      throw new Error('SQS down');
    };
    const { app } = server(queue);
    expect(
      (await app.inject({ method: 'POST', url: '/dlr/kaleyra/sms', headers: KEY, payload: { ref: 'x' } }))
        .statusCode,
    ).toBe(503);
  });
});
