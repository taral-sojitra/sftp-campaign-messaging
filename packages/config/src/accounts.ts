import { type Collection, type Document, MongoClient, ObjectId } from 'mongodb';
import { z } from 'zod';

/**
 * Account config lives in the portal's existing `user` documents (DocumentDB), which this
 * system only reads. Today's fields are read as they are from custom_fields; the new
 * system's own fields sit under custom_fields.v2, so the current system ignores them while
 * accounts migrate one at a time.
 */

const bool = z.preprocess((v) => (typeof v === 'string' ? v.toLowerCase() === 'true' : v), z.boolean());
const optBool = bool.optional().default(false);

const V2Schema = z.object({
  pickup_owner: z.enum(['legacy', 'v2']).default('legacy'),
  file_suffix: z.string().default('_EXP'),
  tps: z.coerce.number().positive().optional(),
  kaleyra: z
    .object({
      sid: z.string(),
      api_key_secret_arn: z.string(),
      callback_profile_id: z.string().optional(),
      whatsapp_number: z.string().optional(),
      /** Kaleyra SMS type: MKT (promotional) unless the account sends transactional. */
      sms_type: z.string().default('MKT'),
    })
    .optional(),
  language_codes: z.record(z.string()).default({ English: 'en', Hindi: 'hi' }),
  callback_max_rps: z.coerce.number().positive().optional(),
  sftp_key_secret_arn: z.string().optional(),
  callback_token_secret_arn: z.string().optional(),
  sftp_host_key: z.string().optional(),
  report_client_folder: z.string().optional(),
  report_time_mode: z.enum(['legacy_ist', 'utc']).default('legacy_ist'),
  window_close_action: z.enum(['STOP', 'FAIL']).default('STOP'),
  admission: z.enum(['warn', 'reject']).default('warn'),
  last_line_check: z.enum(['warn', 'reject']).default('warn'),
  check_msg_id_prefix: bool.optional().default(false),
  partner_wait_minutes: z.coerce.number().int().positive().default(60),
});

const CustomFieldsSchema = z
  .object({
    channel: z.preprocess((v) => String(v ?? '').toLowerCase(), z.enum(['sms', 'whatsapp'])),
    sftp_ip: z.string().optional(),
    sftp_port: z.coerce.number().int().positive().default(22),
    sftp_username: z.string().optional(),
    sftp_folder: z.string().optional(),
    sftp_message_file_pattern: z.string().default('MMSG'),
    sftp_contacts_file_pattern: z.string().default('MDN'),
    schedule_frequency: z.string().default('2-min'),
    add_error_code_in_dlr: optBool,
    add_error_description_in_dlr: optBool,
    add_sftp_msg_id: optBool,
    is_delivery_status_lower: optBool,
    type_x_api_key: z.string().default('X-API-KEY'),
    email: z.string().optional(),
    v2: V2Schema.default({}),
  })
  .passthrough();

export type AccountV2 = z.infer<typeof V2Schema>;

export interface AccountConfig {
  id: string;
  orgId: string;
  /** The portal user's status: an inactive user can't sign in to the campaign UI. */
  active: boolean;
  /** Display name for the UI: first and last name, else the email. */
  name: string;
  channel: 'SMS' | 'WhatsApp';
  sftp: {
    host?: string;
    port: number;
    username?: string;
    folder?: string;
    messagePattern: string;
    contactsPattern: string;
  };
  pollIntervalMs: number;
  callback: {
    addErrorCode: boolean;
    addErrorDescription: boolean;
    addSftpMsgId: boolean;
    lowercaseStatus: boolean;
    headerName: string;
  };
  emails: string[];
  v2: AccountV2;
}

/** "2-min" → 120000. Also accepts "30-sec" and "1-hour". */
export function parseFrequency(value: string): number {
  const m = /^(\d+)\s*-?\s*(sec|second|seconds|min|minute|minutes|hour|hours)$/i.exec(value.trim());
  if (!m) throw new Error(`Unknown schedule_frequency: ${value}`);
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  if (unit.startsWith('sec')) return n * 1000;
  if (unit.startsWith('min')) return n * 60_000;
  return n * 3_600_000;
}

export function toAccountConfig(doc: Document): AccountConfig {
  const cf = CustomFieldsSchema.parse(doc.custom_fields ?? {});
  // The org reference's field name isn't confirmed; these are the likely spellings.
  const orgId = String(doc.org_id ?? doc.orgId ?? doc.org ?? doc._id);
  const name = [doc.firstName, doc.lastName].filter((v) => typeof v === 'string' && v.trim()).join(' ');
  return {
    id: String(doc._id),
    orgId,
    active: isActive(doc.status),
    name: name || String(doc.email ?? doc._id),
    channel: cf.channel === 'whatsapp' ? 'WhatsApp' : 'SMS',
    sftp: {
      host: cf.sftp_ip,
      port: cf.sftp_port,
      username: cf.sftp_username,
      folder: cf.sftp_folder,
      messagePattern: cf.sftp_message_file_pattern,
      contactsPattern: cf.sftp_contacts_file_pattern,
    },
    pollIntervalMs: parseFrequency(cf.schedule_frequency),
    callback: {
      addErrorCode: cf.add_error_code_in_dlr,
      addErrorDescription: cf.add_error_description_in_dlr,
      addSftpMsgId: cf.add_sftp_msg_id,
      lowercaseStatus: cf.is_delivery_status_lower,
      headerName: cf.type_x_api_key,
    },
    emails: (cf.email ?? '')
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean),
    v2: cf.v2,
  };
}

/** The portal marks an active user with status true; 1 and "active" are accepted too. */
export function isActive(status: unknown): boolean {
  return status === true || status === 1 || status === 'active';
}

/** What signing in needs from a portal user document. */
export interface LoginRecord {
  id: string;
  email: string;
  /** bcrypt hash ($2a$, $2b$ or $2y$), or null if the document has none. */
  passwordHash: string | null;
  active: boolean;
  /** The portal's count of failed logins since the last good one. */
  badLogins: number;
}

/** Send rates when custom_fields.v2.tps isn't set: Kaleyra SMS 100/s, Meta's WhatsApp default 80/s. */
export const DEFAULT_TPS = { SMS: 100, WhatsApp: 80 } as const;

/** Account send rate: the configured tps, or the channel default. */
export function accountTps(account: AccountConfig): number {
  return account.v2.tps ?? DEFAULT_TPS[account.channel];
}

/** Read-only account config with a 60 s cache. */
export class AccountStore {
  private cache = new Map<string, { value: AccountConfig; until: number }>();

  constructor(
    private readonly users: Collection,
    private readonly ttlMs = 60_000,
  ) {}

  static async connect(
    uri: string,
    dbName: string,
    collection = 'user',
  ): Promise<{ store: AccountStore; client: MongoClient }> {
    const client = new MongoClient(uri, { retryWrites: false });
    await client.connect();
    return { store: new AccountStore(client.db(dbName).collection(collection)), client };
  }

  async get(id: string): Promise<AccountConfig> {
    const hit = this.cache.get(id);
    if (hit && hit.until > Date.now()) return hit.value;
    const filter = ObjectId.isValid(id)
      ? { $or: [{ _id: new ObjectId(id) }, { _id: id as unknown as ObjectId }] }
      : { _id: id as unknown as ObjectId };
    const doc = await this.users.findOne(filter);
    if (!doc) throw new Error(`Account ${id} not found`);
    const value = toAccountConfig(doc);
    this.cache.set(id, { value, until: Date.now() + this.ttlMs });
    return value;
  }

  /** The portal user with this email, for signing in. Matches the email as given or lower-cased. */
  async findLogin(email: string): Promise<LoginRecord | null> {
    const e = email.trim();
    const doc = await this.users.findOne(
      { email: { $in: [...new Set([e, e.toLowerCase()])] } },
      { projection: { email: 1, password: 1, status: 1, badLoginCount: 1 } },
    );
    if (!doc) return null;
    return {
      id: String(doc._id),
      email: String(doc.email),
      passwordHash: typeof doc.password === 'string' ? doc.password : null,
      active: isActive(doc.status),
      badLogins: Number(doc.badLoginCount ?? 0) || 0,
    };
  }

  /** Accounts the new system picks up for (pickup_owner = v2). */
  async listV2(): Promise<AccountConfig[]> {
    const docs = await this.users.find({ 'custom_fields.v2.pickup_owner': 'v2' }).toArray();
    return docs.map(toAccountConfig);
  }
}
