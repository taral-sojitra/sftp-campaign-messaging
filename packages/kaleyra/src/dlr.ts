/**
 * Kaleyra delivery reports, normalised. Everything about Kaleyra's field names and status
 * words lives here, so a difference found in a real callback is a one-file change.
 *
 * SMS: our callback profile sends the dynamic variables message_id, status, status_trace,
 * description, delivered, submittime, recipient and ref (POST JSON, or GET query string).
 * WhatsApp: the v2 status webhook ({ meta_object.value.statuses[], extra_info.ref }), or a
 * flat callback profile ({ id, status, timestamp, error_code, error, ref }).
 */
export type DlrStatus = 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

export interface KaleyraDlr {
  /** yyyymmdd-chunk-n as we sent it; null if Kaleyra didn't return it. */
  ref: string | null;
  submitId: string | null;
  status: DlrStatus;
  at: Date;
  /** Failure code (FAILED only). */
  code: string | null;
  /** Kaleyra's text, exactly as sent (any status). */
  description: string | null;
}

/** What one raw callback turned into: statuses to apply, and statuses we don't act on. */
export interface NormalizedDlr {
  events: KaleyraDlr[];
  /** Recognised but not forwarded (e.g. SUBMITTED / ENROUTE): no change, no callback. */
  ignored: number;
  /** Status words we don't know: kept as orphans for a look. */
  unknown: string[];
}

type Raw = Record<string, unknown>;

const str = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};

const IST_OFFSET = '+05:30';

/**
 * Kaleyra times: "YYYY-MM-DD HH:MM:SS" without an offset is IST; epoch seconds or
 * milliseconds; or ISO with an offset. Anything unreadable falls back to when we got it.
 */
export function kaleyraTime(v: unknown, fallback: Date): Date {
  const s = str(v);
  if (!s) return fallback;
  if (/^\d{9,13}$/.test(s)) {
    const n = Number(s);
    return new Date(n < 1e12 ? n * 1000 : n);
  }
  const local = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(s);
  const d = new Date(local ? `${local[1]}T${local[2]}${IST_OFFSET}` : s);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

const SMS_STATUS: Record<string, DlrStatus | null> = {
  DELIVERED: 'DELIVERED',
  DELIVRD: 'DELIVERED',
  SENT: 'SENT',
  'SENT - NO DLR': 'SENT',
  'SENT-NO DLR': 'SENT',
  'NOT-SENT': 'FAILED',
  NOT_SENT: 'FAILED',
  UNDELIVERED: 'FAILED',
  UNDELIV: 'FAILED',
  FAILED: 'FAILED',
  EXPIRED: 'FAILED',
  REJECTED: 'FAILED',
  SUBMITTED: null,
  ENROUTE: null,
};

const norm = (s: string) => s.toUpperCase().replace(/\s+/g, ' ');

export function normalizeSmsDlr(p: Raw, receivedAt: Date): NormalizedDlr {
  const word = str(p.status);
  const trace = str(p.status_trace);
  let status: DlrStatus | null | undefined = word ? SMS_STATUS[norm(word)] : undefined;
  if (status === undefined && trace) status = SMS_STATUS[norm(trace)];
  if (status === undefined) return { events: [], ignored: 0, unknown: [word ?? trace ?? '(none)'] };
  if (status === null) return { events: [], ignored: 1, unknown: [] };
  const id = str(p.message_id) ?? str(p.id);
  return {
    events: [
      {
        ref: str(p.ref),
        submitId: id ? id.replace(/:\d+$/, '') : null,
        status,
        at: kaleyraTime(p.delivered ?? p.done_time, receivedAt),
        code: status === 'FAILED' ? (str(p.error_code) ?? trace ?? (word ? norm(word) : null)) : null,
        description: str(p.description),
      },
    ],
    ignored: 0,
    unknown: [],
  };
}

const WA_STATUS: Record<string, DlrStatus | null> = {
  SENT: 'SENT',
  DELIVERED: 'DELIVERED',
  READ: 'READ',
  FAILED: 'FAILED',
  SUBMITTED: null,
  ENQUEUED: null,
  ACCEPTED: null,
};

interface MetaStatus {
  id?: unknown;
  status?: unknown;
  timestamp?: unknown;
  errors?: { code?: unknown; title?: unknown; message?: unknown }[];
}

export function normalizeWhatsAppDlr(p: Raw, receivedAt: Date): NormalizedDlr {
  const out: NormalizedDlr = { events: [], ignored: 0, unknown: [] };
  const extra = (p.extra_info ?? {}) as Raw;
  const meta = ((p.meta_object as Raw | undefined)?.value ?? {}) as { statuses?: MetaStatus[] };
  const statuses: MetaStatus[] = Array.isArray(meta.statuses)
    ? meta.statuses
    : [
        {
          id: p.id,
          status: p.status,
          timestamp: p.timestamp,
          errors: [{ code: p.error_code, title: p.error }],
        },
      ];
  const ref = str(extra.ref) ?? str(p.ref);
  for (const s of statuses) {
    const word = str(s.status);
    const status = word ? WA_STATUS[norm(word)] : undefined;
    if (status === undefined) {
      out.unknown.push(word ?? '(none)');
      continue;
    }
    if (status === null) {
      out.ignored++;
      continue;
    }
    const err = Array.isArray(s.errors) ? s.errors[0] : undefined;
    out.events.push({
      ref,
      submitId: str(extra.message_id) ?? str(p.message_id) ?? str(s.id),
      status,
      at: kaleyraTime(s.timestamp, receivedAt),
      code: status === 'FAILED' ? str(err?.code) : null,
      description: status === 'FAILED' ? (str(err?.title) ?? str(err?.message)) : null,
    });
  }
  return out;
}
