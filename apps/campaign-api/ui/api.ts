/** Shapes the Campaign API returns (see apps/campaign-api/src/campaigns.ts). */
export interface Counts {
  total: number;
  accepted: number;
  rejected: number;
  queued: number;
  submitted: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  stopped: number;
}

export type CampaignStatus = 'WAITING' | 'RUNNING' | 'STOPPED' | 'PAUSED' | 'DONE' | 'REJECTED';

export interface Language {
  id: number;
  language: string;
  status: 'WAITING_MMSG' | 'WAITING_MDN' | 'READY' | 'SENDING' | 'REJECTED';
  counts: Counts;
  template?: string;
  template_id?: string | null;
  header?: string | null;
  lang_code?: string | null;
}

export interface Campaign {
  id: number;
  name: string;
  date: string;
  channel: 'SMS' | 'WhatsApp';
  status: CampaignStatus;
  projected_finish_at: string | null;
  report: { due_at: string; written_at: string | null; stale: boolean };
  counts: Counts;
  languages: Language[];
  actions: { stop: boolean; resume: boolean; reject: boolean };
}

export interface CampaignDetail extends Campaign {
  files: {
    name: string;
    type: 'MMSG' | 'MDN';
    language: string | null;
    status: 'CLAIMED' | 'ACCEPTED' | 'REJECTED';
    error: { code: string; message: string } | null;
    picked_at: string;
  }[];
  rejections: { code: string; message: string; rows: number }[];
}

export interface Me {
  account: {
    id: string;
    name: string;
    email: string;
    channel: 'SMS' | 'WhatsApp';
    paused: string | null;
    at_close: 'STOP' | 'FAIL';
  };
}

export interface HistoryItem {
  action: 'STOP' | 'RESUME' | 'REJECT';
  by: string;
  at: string;
}

/** One reason Kaleyra failed messages, with how many. */
export interface FailureReason {
  code: string;
  message: string;
  messages: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  } catch {
    throw new ApiError(0, 'OFFLINE', "Can't reach the server. Check your connection.");
  }
  const data = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string } };
  if (!res.ok) {
    throw new ApiError(
      res.status,
      data.error?.code ?? 'ERROR',
      data.error?.message ?? `Request failed (${res.status})`,
    );
  }
  return data as T;
}

export const api = {
  login: (email: string, password: string) => call<Me>('POST', '/v1/auth/login', { email, password }),
  logout: () => call<{ ok: true }>('POST', '/v1/auth/logout'),
  me: () => call<Me>('GET', '/v1/me'),
  campaigns: (date: string) =>
    call<{ date: string; items: Campaign[]; next_cursor: string | null }>(
      'GET',
      `/v1/campaigns?date=${encodeURIComponent(date)}&limit=200`,
    ),
  campaign: (id: number) => call<CampaignDetail>('GET', `/v1/campaigns/${id}`),
  history: (id: number) => call<{ items: HistoryItem[] }>('GET', `/v1/campaigns/${id}/history`),
  failures: (id: number) => call<{ items: FailureReason[] }>('GET', `/v1/campaigns/${id}/failures`),
  /** A plain link: the browser downloads the CSV with the session cookie. */
  reportUrl: (id: number) => `/v1/campaigns/${id}/report`,
  stop: (id: number) => call<{ status: CampaignStatus }>('POST', `/v1/campaigns/${id}/stop`),
  resume: (id: number) => call<{ status: CampaignStatus }>('POST', `/v1/campaigns/${id}/resume`),
  reject: (id: number) =>
    call<{ status: CampaignStatus }>('POST', `/v1/campaigns/${id}/reject`, { confirm: true }),
};
