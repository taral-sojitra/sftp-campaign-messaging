import { CampaignStatus } from '@scm/core';
import type { Db } from '@scm/db';
import type { Redis } from './redis';

export type CampaignStateName = keyof typeof CampaignStatus;

const NAMES = Object.fromEntries(Object.entries(CampaignStatus).map(([k, v]) => [v, k])) as Record<
  number,
  CampaignStateName
>;

export function campaignStateName(status: number): CampaignStateName {
  const name = NAMES[status];
  if (!name) throw new Error(`Unknown campaign status ${status}`);
  return name;
}

const key = (id: number) => `state:campaign:${id}`;
const TTL_SECONDS = 3 * 86_400;

/**
 * Campaign state as Senders see it, checked before every batch of 10 calls. Redis is a
 * cache: PostgreSQL holds the real state, the Pacer rewrites the keys every 5 s, and a
 * missing key is read from the campaign row, so a lost key can't undo a Stop.
 */
export async function readCampaignState(redis: Redis, db: Db, id: number): Promise<CampaignStateName> {
  const cached = await redis.get(key(id));
  if (cached) return cached as CampaignStateName;
  const { rows } = await db.query<{ status: number }>('SELECT status FROM campaigns WHERE id = $1', [id]);
  const name = campaignStateName(rows[0]?.status ?? CampaignStatus.REJECTED);
  await redis.set(key(id), name, 'EX', TTL_SECONDS);
  return name;
}

export async function writeCampaignStates(
  redis: Redis,
  rows: { id: number; status: number }[],
): Promise<void> {
  if (!rows.length) return;
  const pipe = redis.pipeline();
  for (const r of rows) pipe.set(key(r.id), campaignStateName(r.status), 'EX', TTL_SECONDS);
  await pipe.exec();
}
