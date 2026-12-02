/**
 * Status codes stored in PostgreSQL as smallint, and the names shown to clients.
 * The same transition table exists in SQL (msg_can_apply in the first migration);
 * a test checks the two agree.
 */

export const MessageStatus = {
  QUEUED: 0,
  SUBMITTED: 1,
  SUBMIT_UNKNOWN: 2,
  SENT: 3,
  DELIVERED: 4,
  READ: 5,
  FAILED: 6,
  REJECTED: 7,
} as const;
export type MessageStatusCode = (typeof MessageStatus)[keyof typeof MessageStatus];
export type MessageStatusName = keyof typeof MessageStatus;

/** final_counts has one slot per status code, then STOP. */
export const STOP_SLOT = 8;
export const FINAL_COUNT_SLOTS = 9;

/** One bit per status forwarded to the client, plus one for a callback that finally failed. */
export const ForwardBit = {
  SENT: 1,
  DELIVERED: 2,
  READ: 4,
  FAILED: 8,
} as const;
export const CALLBACK_FAILED_BIT = 16;

export const ChunkStatus = { PENDING: 0, ENQUEUED: 1, SENDING: 2, DONE: 3, STOPPED: 4, REJECTED: 5 } as const;
export type ChunkStatusCode = (typeof ChunkStatus)[keyof typeof ChunkStatus];

export const CampaignStatus = {
  WAITING: 0,
  RUNNING: 1,
  STOPPED: 2,
  PAUSED: 3,
  DONE: 4,
  REJECTED: 5,
} as const;
export type CampaignStatusCode = (typeof CampaignStatus)[keyof typeof CampaignStatus];

/** audit_log.action: what a client did to a campaign. */
export const AuditAction = { STOP: 1, RESUME: 2, REJECT: 3 } as const;
export type AuditActionCode = (typeof AuditAction)[keyof typeof AuditAction];

export const LanguageStatus = { WAITING_MMSG: 0, WAITING_MDN: 1, READY: 2, SENDING: 3, REJECTED: 4 } as const;
export const FileStatus = { CLAIMED: 0, ACCEPTED: 1, REJECTED: 2 } as const;
export const FileType = { MMSG: 1, MDN: 2 } as const;

export const Channel = { SMS: 1, WHATSAPP: 2 } as const;
export type ChannelCode = (typeof Channel)[keyof typeof Channel];
export type ChannelName = 'SMS' | 'WhatsApp';

export function channelName(code: number): ChannelName {
  return code === Channel.WHATSAPP ? 'WhatsApp' : 'SMS';
}

const S = MessageStatus;

/** For each new status, the current statuses it may replace. */
export const APPLIES_FROM: Readonly<Record<MessageStatusCode, readonly MessageStatusCode[]>> = {
  [S.QUEUED]: [],
  [S.SUBMITTED]: [S.QUEUED, S.SUBMIT_UNKNOWN],
  [S.SUBMIT_UNKNOWN]: [S.QUEUED],
  [S.SENT]: [S.QUEUED, S.SUBMITTED, S.SUBMIT_UNKNOWN],
  [S.DELIVERED]: [S.QUEUED, S.SUBMITTED, S.SUBMIT_UNKNOWN, S.SENT],
  [S.READ]: [S.QUEUED, S.SUBMITTED, S.SUBMIT_UNKNOWN, S.SENT, S.DELIVERED],
  [S.FAILED]: [S.QUEUED, S.SUBMITTED, S.SUBMIT_UNKNOWN, S.SENT],
  [S.REJECTED]: [S.QUEUED],
};

export function canApply(next: MessageStatusCode, current: MessageStatusCode): boolean {
  return APPLIES_FROM[next].includes(current);
}

export function statusName(code: number): MessageStatusName {
  const name = (Object.keys(S) as MessageStatusName[]).find((k) => S[k] === code);
  if (!name) throw new Error(`Unknown message status ${code}`);
  return name;
}

/** Statuses the client sees in a callback. */
export const FORWARDED_STATUSES = ['SENT', 'DELIVERED', 'READ', 'FAILED'] as const;
export type ForwardedStatus = (typeof FORWARDED_STATUSES)[number];

export function forwardBit(status: ForwardedStatus): number {
  return ForwardBit[status];
}

/**
 * The status written in the report. STOP is never stored: a QUEUED message takes it from
 * its chunk. SUBMIT_UNKNOWN shows as SUBMITTED, which is today's value for "no DLR yet".
 */
export function reportStatus(status: number, chunkStatus: number): string {
  if (status === S.QUEUED) {
    if (chunkStatus === ChunkStatus.STOPPED) return 'STOP';
    if (chunkStatus === ChunkStatus.REJECTED) return 'REJECTED';
    if (chunkStatus === ChunkStatus.DONE) return 'FAILED'; // window closed with FAIL, job not done yet
    return 'QUEUED';
  }
  if (status === S.SUBMIT_UNKNOWN) return 'SUBMITTED';
  return statusName(status);
}

/** The final_counts slot a message counts in: its status, or STOP. */
export function finalCountSlot(status: number, chunkStatus: number): number {
  if (status === S.QUEUED) {
    if (chunkStatus === ChunkStatus.STOPPED) return STOP_SLOT;
    if (chunkStatus === ChunkStatus.REJECTED) return S.REJECTED;
    if (chunkStatus === ChunkStatus.DONE) return S.FAILED;
  }
  return status;
}
