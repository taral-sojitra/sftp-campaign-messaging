import { z } from 'zod';

/**
 * Process settings. The same build runs on Floci and on AWS: locally AWS_ENDPOINT_URL
 * points at Floci and the database URLs are plain; in AWS the endpoint is unset (the SDK
 * uses real AWS) and the databases come from Secrets Manager ARNs.
 */
const EnvSchema = z
  .object({
    ENV: z.string().default('local'),
    SERVICE_NAME: z.string().default('scm'),
    AWS_REGION: z.string().default('ap-south-1'),
    AWS_ENDPOINT_URL: z.string().url().optional(),

    PG_URL: z.string().optional(),
    PG_SECRET_ARN: z.string().optional(),
    PG_SSL_CA: z.string().optional(),
    PG_POOL_MAX: z.coerce.number().int().positive().default(10),

    CONFIG_DB_URI: z.string().optional(),
    CONFIG_DB_SECRET_ARN: z.string().optional(),
    CONFIG_DB_NAME: z.string().default('portal'),

    REDIS_URL: z.string().default('redis://localhost:6379'),
    BUCKET: z.string().default('sftp-campaign-local'),
    QUEUE_PREFIX: z.string().default(''),
    KMS_KEY_ALIAS: z.string().default('alias/sftp-campaign-messages'),
    SETTINGS_PARAM: z.string().default('/sftp-campaign/settings'),
    KALEYRA_BASE_URL: z.string().url().default('https://api.in.kaleyra.io'),
    SFTP_HOST_OVERRIDE: z.string().optional(),
    ALERT_FROM_EMAIL: z.string().default('alerts@local.test'),
    /** Comma-separated ops addresses copied on every alert. */
    OPS_ALERT_EMAILS: z.string().default(''),
    /** Messages a consumer works on at once. */
    CONSUMER_CONCURRENCY: z.coerce.number().int().positive().default(4),
    /** DLR Receiver: port, and the secret holding the X-Callback-Key set in Kaleyra's callback profiles. */
    DLR_PORT: z.coerce.number().int().positive().default(8080),
    DLR_CALLBACK_KEY_SECRET_ARN: z.string().default('scm/local/dlr-callback-key'),
    /** Campaign API: port, the secret that signs session cookies, and where the built UI is. */
    /** Default: 8080 in AWS; 8092 on the local stack (the DLR Receiver has 8090). */
    API_PORT: z.coerce.number().int().positive().optional(),
    API_SESSION_KEY_SECRET_ARN: z.string().default('scm/local/api-session-key'),
    UI_DIR: z.string().optional(),
    /** A portal user with this many failed logins (badLoginCount) can't sign in. */
    LOGIN_MAX_BAD: z.coerce.number().int().positive().default(5),
    /** Chunks a Sender task sends at once, per channel queue (10 calls in flight each). */
    // 15: in the load test one Sender process kept 3 accounts at 100 TPS each (300/s) with
    // 150 ms Kaleyra latency; with 5 it managed about 200/s, shared unevenly.
    SENDER_CHUNKS: z.coerce.number().int().positive().default(15),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  })
  .refine((e) => e.PG_URL || e.PG_SECRET_ARN, { message: 'Set PG_URL (local) or PG_SECRET_ARN (AWS)' })
  .refine((e) => e.CONFIG_DB_URI || e.CONFIG_DB_SECRET_ARN, {
    message: 'Set CONFIG_DB_URI (local) or CONFIG_DB_SECRET_ARN (AWS)',
  });

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`);
    throw new Error(`Invalid environment:\n  ${problems.join('\n  ')}`);
  }
  return parsed.data;
}

/** True when running against Floci (or any AWS-compatible endpoint) instead of AWS. */
export function isLocal(env: Env): boolean {
  return !!env.AWS_ENDPOINT_URL;
}
