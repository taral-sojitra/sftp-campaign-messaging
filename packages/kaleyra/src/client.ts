import { Pool, errors } from 'undici';

/**
 * Kaleyra SMS (v1) and WhatsApp (v2) sends, and what each result means for us. The one
 * rule that matters most: when Kaleyra may already have accepted a message (5xx other
 * than 503, or a timeout after the request left), the result is UNKNOWN and the message
 * is never sent again. Its DLR settles it.
 */
export type SendOutcome =
  | { class: 'ACCEPTED'; submitId: string | null; latencyMs: number }
  /** Nothing was sent (or Kaleyra asked us to slow down): try again with backoff. */
  | { class: 'RETRYABLE'; code: string; description: string; slowDown: boolean; latencyMs: number }
  /** May have been sent: SUBMIT_UNKNOWN, never resent. */
  | { class: 'UNKNOWN'; code: string; description: string; latencyMs: number }
  /** The account can't send (balance, key, sender): pause the account, keep the message. */
  | { class: 'ACCOUNT'; code: string; description: string; latencyMs: number }
  /** This message can't be sent: FAILED with Kaleyra's code and text. */
  | { class: 'MESSAGE'; code: string; description: string; latencyMs: number };

export interface KaleyraAccount {
  sid: string;
  apiKey: string;
}

export interface SmsMessage {
  to: string;
  sender: string;
  templateId: string;
  body: string;
  /** yyyymmdd-chunk-n: comes back in the DLR. */
  ref: string;
  type: string;
  callbackProfileId?: string;
}

export interface WhatsAppMessage {
  to: string;
  template: string;
  langCode: string;
  bodyParams: string[];
  image?: string;
  cta?: string;
  ref: string;
}

export interface KaleyraOptions {
  baseUrl: string;
  connections?: number;
  connectTimeoutMs?: number;
  responseTimeoutMs?: number;
}

/** Codes that mean the account, not the message, is the problem. */
const ACCOUNT_CODES = new Set(['E110', 'E418']);
/** Errors raised before the request could have reached Kaleyra. */
const NOT_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export function smsForm(m: SmsMessage): URLSearchParams {
  const form = new URLSearchParams({
    to: m.to,
    sender: m.sender,
    type: m.type,
    template_id: m.templateId,
    body: m.body,
    unicode: 'AUTO',
  });
  if (m.callbackProfileId) form.set('callback_profile_id', m.callbackProfileId);
  form.set('ref', m.ref);
  return form;
}

/** Template message; components with no values are left out. */
export function whatsappBody(m: WhatsAppMessage): unknown {
  const components: unknown[] = [];
  if (m.image) components.push({ type: 'header', parameters: [{ type: 'image', image: { link: m.image } }] });
  if (m.bodyParams.length) {
    components.push({ type: 'body', parameters: m.bodyParams.map((text) => ({ type: 'text', text })) });
  }
  if (m.cta) {
    components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: m.cta }],
    });
  }
  return {
    messaging_object: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: m.to,
      type: 'template',
      template: { name: m.template, language: { code: m.langCode }, components },
    },
    extra_info: { ref: m.ref },
  };
}

interface KaleyraBody {
  code?: string;
  message?: string;
  data?: { message_id?: string } | { message_id?: string }[];
  error?: { code?: string; message?: string } | Record<string, unknown>;
}

function errorOf(status: number, body: KaleyraBody | null, text: string) {
  const err = (body?.error ?? {}) as { code?: unknown; message?: unknown };
  const code =
    typeof body?.code === 'string' && body.code ? body.code : typeof err.code === 'string' ? err.code : '';
  const message =
    typeof body?.message === 'string' && body.message
      ? body.message
      : typeof err.message === 'string'
        ? err.message
        : text.slice(0, 200);
  return { code: code || `HTTP-${status}`, description: message || `HTTP ${status}` };
}

/** Maps an HTTP answer to an outcome. */
export function classify(
  status: number,
  body: KaleyraBody | null,
  text: string,
  latencyMs: number,
): SendOutcome {
  if (status === 200 || status === 201 || status === 202) {
    const data = Array.isArray(body?.data) ? body.data[0] : body?.data;
    const id = data?.message_id ?? null;
    // SMS IDs look like <uuid>:1; the uuid is what DLRs and reports carry.
    return { class: 'ACCEPTED', submitId: id ? id.replace(/:\d+$/, '') : null, latencyMs };
  }
  const e = errorOf(status, body, text);
  if (status === 503 || status === 429)
    return { class: 'RETRYABLE', ...e, slowDown: status === 429, latencyMs };
  if (status >= 500) return { class: 'UNKNOWN', ...e, latencyMs };
  if (status === 401 || ACCOUNT_CODES.has(e.code)) return { class: 'ACCOUNT', ...e, latencyMs };
  return { class: 'MESSAGE', ...e, latencyMs };
}

function classifyError(err: unknown, latencyMs: number): SendOutcome {
  const code = (err as { code?: string }).code ?? '';
  const description = (err as Error).message ?? String(err);
  if (NOT_SENT.has(code) || /^(ERR_TLS|CERT_)/.test(code) || err instanceof errors.ConnectTimeoutError) {
    return { class: 'RETRYABLE', code: 'K-NETWORK', description, slowDown: false, latencyMs };
  }
  // Header/body timeouts, resets after sending, anything else: it may have gone out.
  return { class: 'UNKNOWN', code: 'K-TIMEOUT', description, latencyMs };
}

export class KaleyraClient {
  private readonly pool: Pool;
  private readonly prefix: string;

  constructor(opts: KaleyraOptions) {
    const url = new URL(opts.baseUrl);
    this.prefix = url.pathname.replace(/\/+$/, '');
    this.pool = new Pool(url.origin, {
      connections: opts.connections ?? 64,
      connect: { timeout: opts.connectTimeoutMs ?? 3_000 },
      headersTimeout: opts.responseTimeoutMs ?? 10_000,
      bodyTimeout: opts.responseTimeoutMs ?? 10_000,
      keepAliveTimeout: 30_000,
    });
  }

  sendSms(account: KaleyraAccount, m: SmsMessage): Promise<SendOutcome> {
    return this.post(`/v1/${encodeURIComponent(account.sid)}/messages`, account.apiKey, {
      'content-type': 'application/x-www-form-urlencoded',
      body: smsForm(m).toString(),
    });
  }

  sendWhatsApp(account: KaleyraAccount & { number: string }, m: WhatsAppMessage): Promise<SendOutcome> {
    return this.post(
      `/v2/${encodeURIComponent(account.sid)}/whatsapp/${encodeURIComponent(account.number)}/messages`,
      account.apiKey,
      { 'content-type': 'application/json', body: JSON.stringify(whatsappBody(m)) },
    );
  }

  private async post(
    path: string,
    apiKey: string,
    req: { 'content-type': string; body: string },
  ): Promise<SendOutcome> {
    const started = performance.now();
    try {
      const res = await this.pool.request({
        method: 'POST',
        path: this.prefix + path,
        headers: { 'api-key': apiKey, 'content-type': req['content-type'], accept: 'application/json' },
        body: req.body,
      });
      const text = await res.body.text();
      let body: KaleyraBody | null = null;
      try {
        body = text ? (JSON.parse(text) as KaleyraBody) : null;
      } catch {
        body = null;
      }
      return classify(res.statusCode, body, text, performance.now() - started);
    } catch (err) {
      return classifyError(err, performance.now() - started);
    }
  }

  close(): Promise<void> {
    return this.pool.close();
  }
}
