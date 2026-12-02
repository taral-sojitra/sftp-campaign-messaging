import { KMSClient } from '@aws-sdk/client-kms';
import { S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import type { Env } from './env';

/**
 * The only place that knows whether we talk to Floci or AWS. Every client gets the same
 * region and, locally, the Floci endpoint. Credentials come from the default chain: the
 * ECS task role in AWS, and AWS_ACCESS_KEY_ID=test locally.
 */
export function clientConfig(env: Env) {
  return {
    region: env.AWS_REGION,
    ...(env.AWS_ENDPOINT_URL ? { endpoint: env.AWS_ENDPOINT_URL } : {}),
  };
}

export class AwsClients {
  private cache = new Map<string, unknown>();
  constructor(private readonly env: Env) {}

  private get<T>(name: string, make: () => T): T {
    if (!this.cache.has(name)) this.cache.set(name, make());
    return this.cache.get(name) as T;
  }

  s3(): S3Client {
    // Path-style URLs, because Floci serves every bucket on localhost:4566.
    return this.get(
      's3',
      () => new S3Client({ ...clientConfig(this.env), forcePathStyle: !!this.env.AWS_ENDPOINT_URL }),
    );
  }
  sqs(): SQSClient {
    return this.get('sqs', () => new SQSClient(clientConfig(this.env)));
  }
  kms(): KMSClient {
    return this.get('kms', () => new KMSClient(clientConfig(this.env)));
  }
  secrets(): SecretsManagerClient {
    return this.get('secrets', () => new SecretsManagerClient(clientConfig(this.env)));
  }
  ssm(): SSMClient {
    return this.get('ssm', () => new SSMClient(clientConfig(this.env)));
  }
  ses(): SESv2Client {
    return this.get('ses', () => new SESv2Client(clientConfig(this.env)));
  }
}

/** Queue names, without the environment prefix. Each has a <name>-dlq. */
export const QUEUES = {
  pollRequests: { name: 'poll-requests', visibilitySeconds: 300, maxReceives: 3 },
  fileEvents: { name: 'file-events', visibilitySeconds: 900, maxReceives: 3 },
  splitJobs: { name: 'split-jobs', visibilitySeconds: 900, maxReceives: 3 },
  sendSms: { name: 'send-sms', visibilitySeconds: 120, maxReceives: 5 },
  sendWhatsapp: { name: 'send-whatsapp', visibilitySeconds: 120, maxReceives: 5 },
  dlrInbound: { name: 'dlr-inbound', visibilitySeconds: 60, maxReceives: 5 },
  reportJobs: { name: 'report-jobs', visibilitySeconds: 1800, maxReceives: 3 },
} as const;
export type QueueKey = keyof typeof QUEUES;

/** Callback queues are per account: client-callback-<account>. */
export function callbackQueueName(accountId: string): string {
  return `client-callback-${accountId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}
export const CALLBACK_QUEUE = { visibilitySeconds: 30, maxReceives: 5 } as const;

/** Resolves queue URLs once with GetQueueUrl, which works the same on Floci and AWS. */
export class QueueResolver {
  private urls = new Map<string, Promise<string>>();
  constructor(
    private readonly sqs: SQSClient,
    private readonly prefix: string,
  ) {}

  url(name: string): Promise<string> {
    const full = `${this.prefix}${name}`;
    let url = this.urls.get(full);
    if (!url) {
      url = this.sqs.send(new GetQueueUrlCommand({ QueueName: full })).then((r) => {
        if (!r.QueueUrl) throw new Error(`Queue not found: ${full}`);
        return r.QueueUrl;
      });
      url.catch(() => this.urls.delete(full));
      this.urls.set(full, url);
    }
    return url;
  }
}

/** Reads a secret as a string, with a 15-minute cache. */
export class SecretReader {
  private cache = new Map<string, { value: string; until: number }>();
  constructor(
    private readonly client: SecretsManagerClient,
    private readonly ttlMs = 15 * 60_000,
  ) {}

  async get(id: string): Promise<string> {
    const hit = this.cache.get(id);
    if (hit && hit.until > Date.now()) return hit.value;
    const res = await this.client.send(new GetSecretValueCommand({ SecretId: id }));
    if (res.SecretString === undefined) throw new Error(`Secret ${id} has no string value`);
    this.cache.set(id, { value: res.SecretString, until: Date.now() + this.ttlMs });
    return res.SecretString;
  }
}

/**
 * PostgreSQL URL: PG_URL locally; in AWS, built from the secret attached to the RDS instance
 * ({ username, password, host, port, dbname }).
 */
export async function postgresUrl(env: Env, secrets: SecretReader): Promise<string> {
  if (env.PG_URL) return env.PG_URL;
  const s = JSON.parse(await secrets.get(env.PG_SECRET_ARN!)) as Record<string, string | number>;
  const user = encodeURIComponent(String(s.username));
  const pass = encodeURIComponent(String(s.password));
  return `postgres://${user}:${pass}@${s.host}:${s.port ?? 5432}/${s.dbname ?? 'sftp_campaign'}`;
}

/** DocumentDB URI for the read-only account config. */
export async function configDbUri(env: Env, secrets: SecretReader): Promise<string> {
  if (env.CONFIG_DB_URI) return env.CONFIG_DB_URI;
  const s = JSON.parse(await secrets.get(env.CONFIG_DB_SECRET_ARN!)) as Record<string, string | number>;
  const user = encodeURIComponent(String(s.username));
  const pass = encodeURIComponent(String(s.password));
  // DocumentDB needs TLS (same Amazon RDS CA bundle as PostgreSQL) and doesn't support
  // retryable writes; this system never writes to it.
  const ca = env.PG_SSL_CA ? `&tlsCAFile=${encodeURIComponent(env.PG_SSL_CA)}` : '';
  return `mongodb://${user}:${pass}@${s.host}:${s.port ?? 27017}/?tls=true${ca}&replicaSet=rs0&readPreference=secondaryPreferred&retryWrites=false`;
}
