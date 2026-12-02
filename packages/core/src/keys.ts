import { createHash } from 'node:crypto';

/**
 * A message is keyed by (day, chunk_id, n): the campaign's IST day, its chunk, and its row
 * position in the chunk. Written as yyyymmdd-chunk-n, the same key is the `ref` sent to
 * Kaleyra, so a DLR finds its row with one primary-key lookup.
 */
export interface MessageKey {
  /** IST day, yyyy-mm-dd */
  day: string;
  chunkId: number;
  n: number;
}

const REF_RE = /^(\d{4})(\d{2})(\d{2})-(\d{1,10})-(\d{1,3})$/;

export function formatRef(key: MessageKey): string {
  return `${key.day.replaceAll('-', '')}-${key.chunkId}-${key.n}`;
}

export function parseRef(ref: string | null | undefined): MessageKey | null {
  if (!ref) return null;
  const m = REF_RE.exec(ref.trim());
  if (!m) return null;
  const [, y, mo, d, chunk, n] = m;
  const chunkId = Number(chunk);
  const row = Number(n);
  if (!Number.isSafeInteger(chunkId) || chunkId > 2_147_483_647 || row > 32_767) return null;
  return { day: `${y}-${mo}-${d}`, chunkId, n: row };
}

export function sameKey(a: MessageKey, b: MessageKey): boolean {
  return a.day === b.day && a.chunkId === b.chunkId && a.n === b.n;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const MSG_ID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([0-9a-f]{32})$/i;

/** The campaign UUID that ends a campaign key, e.g. SEG-00004746-1_29-11-2026_<uuid>. */
export function prefixFromCampaignKey(campaignKey: string): string | null {
  const matches = campaignKey.match(new RegExp(UUID_RE.source, 'gi'));
  return matches ? matches[matches.length - 1]!.toLowerCase() : null;
}

function hexToUuid(hex: string): string {
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export interface StoredMsgId {
  /** 16 bytes as a uuid string: the stored sftp_key. */
  key: string;
  /** Full text, kept only when the ID doesn't follow <campaign uuid>-<32 hex>. */
  raw: string | null;
}

/**
 * Split an sftp_msg_id for storage. An ID of the form <campaign uuid>-<32 hex> keeps only
 * the 32 hex digits; the prefix lives once on the campaign. Any other ID is kept whole in
 * `raw`, and its key is a hash that includes the account, so two clients' plain IDs never
 * collide in the per-day unique index.
 */
export function splitSftpMsgId(id: string, accountId: string, campaignPrefix: string | null): StoredMsgId {
  const m = MSG_ID_RE.exec(id);
  if (m && campaignPrefix && m[1]!.toLowerCase() === campaignPrefix.toLowerCase()) {
    return { key: hexToUuid(m[2]!), raw: null };
  }
  const digest = createHash('sha256').update(`${accountId}:${id}`).digest('hex');
  return { key: hexToUuid(digest.slice(0, 32)), raw: id };
}

/** Rebuild the client's sftp_msg_id for callbacks and reports. */
export function joinSftpMsgId(campaignPrefix: string | null, key: string, raw: string | null): string {
  if (raw !== null) return raw;
  if (!campaignPrefix) throw new Error('Campaign has no msg_id_prefix for a pattern ID');
  return `${campaignPrefix}-${key.replaceAll('-', '')}`;
}

export function startsWithPrefix(id: string, campaignPrefix: string | null): boolean {
  return !!campaignPrefix && id.toLowerCase().startsWith(`${campaignPrefix.toLowerCase()}-`);
}
