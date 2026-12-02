import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KaleyraClient, type SendOutcome } from '../src/index';

/** A stand-in Kaleyra: records each request and answers with whatever the test sets. */
let reply: (req: IncomingMessage, res: ServerResponse) => void;
const seen: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[] = [];
const server = createServer(async (req, res) => {
  seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: await text(req) });
  reply(req, res);
});
let client: KaleyraClient;
const json = (status: number, body: unknown) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const acct = { sid: 'HXIN123', apiKey: 'test-key' };
const sms = {
  to: '919999900001',
  sender: 'ACMEIN',
  templateId: '1007000000000000001',
  body: 'Dear Asha, hello & welcome',
  ref: '20261202-41-7',
  type: 'MKT',
  callbackProfileId: 'IN_profile',
};

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  client = new KaleyraClient({
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    responseTimeoutMs: 300,
  });
});
afterAll(async () => {
  await client.close();
  server.close();
});

const outcome = (o: SendOutcome) => {
  const { latencyMs, ...rest } = o;
  expect(latencyMs).toBeGreaterThanOrEqual(0);
  return rest;
};

describe('Kaleyra SMS', () => {
  it('posts the v1 form and keeps the uuid of message_id', async () => {
    reply = json(202, {
      id: 'x',
      data: [{ message_id: '6f1c0b7e-1111-4222-8333-944444444444:1', recipient: '919999900001' }],
    });
    seen.length = 0;
    expect(outcome(await client.sendSms(acct, sms))).toEqual({
      class: 'ACCEPTED',
      submitId: '6f1c0b7e-1111-4222-8333-944444444444',
    });
    const req = seen[0]!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/v1/HXIN123/messages');
    expect(req.headers['api-key']).toBe('test-key');
    expect(req.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(req.body))).toEqual({
      to: '919999900001',
      sender: 'ACMEIN',
      type: 'MKT',
      template_id: '1007000000000000001',
      body: 'Dear Asha, hello & welcome',
      unicode: 'AUTO',
      callback_profile_id: 'IN_profile',
      ref: '20261202-41-7',
    });
  });

  it('classifies errors so nothing is ever sent twice', async () => {
    const cases: [number, unknown, Record<string, unknown>][] = [
      [
        400,
        { code: 'E413', message: 'Invalid number' },
        { class: 'MESSAGE', code: 'E413', description: 'Invalid number' },
      ],
      [
        400,
        { error: { code: 'E110', message: 'Low balance' } },
        { class: 'ACCOUNT', code: 'E110', description: 'Low balance' },
      ],
      [
        400,
        { code: 'E418', message: 'Invalid sender' },
        { class: 'ACCOUNT', code: 'E418', description: 'Invalid sender' },
      ],
      [401, { message: 'Unauthorized' }, { class: 'ACCOUNT', code: 'HTTP-401', description: 'Unauthorized' }],
      [503, {}, { class: 'RETRYABLE', code: 'HTTP-503', description: '{}', slowDown: false }],
      [
        429,
        { code: 'E429', message: 'Too many' },
        { class: 'RETRYABLE', code: 'E429', description: 'Too many', slowDown: true },
      ],
      [500, { message: 'oops' }, { class: 'UNKNOWN', code: 'HTTP-500', description: 'oops' }],
      [502, null, { class: 'UNKNOWN', code: 'HTTP-502', description: 'null' }],
    ];
    for (const [status, body, expected] of cases) {
      reply = json(status, body);
      expect(outcome(await client.sendSms(acct, sms)), `HTTP ${status}`).toEqual(expected);
    }
  });

  it('treats a timeout after sending as UNKNOWN, and a refused connection as RETRYABLE', async () => {
    reply = () => {}; // never answers
    expect((await client.sendSms(acct, sms)).class).toBe('UNKNOWN');
    const closed = new KaleyraClient({ baseUrl: 'http://127.0.0.1:1' });
    const o = await closed.sendSms(acct, sms);
    expect(o).toMatchObject({ class: 'RETRYABLE', code: 'K-NETWORK' });
    await closed.close();
  });
});

describe('Kaleyra WhatsApp', () => {
  it('posts the v2 template message, leaving out empty components', async () => {
    reply = json(202, { code: 'WA202', message: 'Request Accepted', data: { message_id: 'AABBCC123' } });
    seen.length = 0;
    const base = { to: '919999900011', template: 't1_promo', langCode: 'en', ref: '20261202-9-0' };
    expect(
      outcome(
        await client.sendWhatsApp(
          { ...acct, number: '919999900099' },
          { ...base, bodyParams: ['Asha', '50%'], image: 'https://cdn.example.com/p.png', cta: '3ExidbU' },
        ),
      ),
    ).toEqual({ class: 'ACCEPTED', submitId: 'AABBCC123' });
    expect(seen[0]!.url).toBe('/v2/HXIN123/whatsapp/919999900099/messages');
    expect(JSON.parse(seen[0]!.body)).toEqual({
      messaging_object: {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: '919999900011',
        type: 'template',
        template: {
          name: 't1_promo',
          language: { code: 'en' },
          components: [
            {
              type: 'header',
              parameters: [{ type: 'image', image: { link: 'https://cdn.example.com/p.png' } }],
            },
            {
              type: 'body',
              parameters: [
                { type: 'text', text: 'Asha' },
                { type: 'text', text: '50%' },
              ],
            },
            { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '3ExidbU' }] },
          ],
        },
      },
      extra_info: { ref: '20261202-9-0' },
    });

    await client.sendWhatsApp({ ...acct, number: '919999900099' }, { ...base, bodyParams: [] });
    expect(JSON.parse(seen[1]!.body).messaging_object.template.components).toEqual([]);
  });
});
