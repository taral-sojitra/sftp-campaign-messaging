import {
  AccountStore,
  AwsClients,
  type Env,
  QueueResolver,
  SecretReader,
  type Settings,
  configDbUri,
  loadEnv,
  loadSettings,
  postgresUrl,
} from '@scm/config';
import { Keyring, kmsDataKeys } from '@scm/crypto';
import { type Database, createPool, dataKeyStore, fromPool } from '@scm/db';
import { type Logger, Metrics, createLogger } from '@scm/observability';
import { type SftpConnect, connectSftp } from '@scm/sftp';
import { type Alerter, EmailAlerter } from './alerts';
import { type Mailer, SesMailer } from './mailer';
import { type ObjectStore, S3ObjectStore } from './objects';
import { type QueueSender, SqsQueueSender } from './queue';
import { type Redis, createRedis } from './redis';

/** Everything a service needs, built once at start-up from the environment. */
export interface ServiceContext {
  env: Env;
  log: Logger;
  metrics: Metrics;
  aws: AwsClients;
  secrets: SecretReader;
  queues: QueueResolver;
  sender: QueueSender;
  pool: ReturnType<typeof createPool>;
  db: Database;
  redis: Redis;
  accounts: AccountStore;
  settings(): Settings;
  alerter: Alerter;
  mailer: Mailer;
  objects: ObjectStore;
  keyring: Keyring;
  sftp: SftpConnect;
  /** Aborted on SIGTERM/SIGINT: stop taking work, finish what's in progress. */
  signal: AbortSignal;
}

export async function createServiceContext(
  service: string,
): Promise<ServiceContext & { close(): Promise<void> }> {
  const env = loadEnv();
  const log = createLogger(service, env.ENV, env.LOG_LEVEL);
  // Locally the metric lines would only bury the logs; set METRICS=1 to see them.
  const quiet = env.ENV === 'local' && process.env.METRICS !== '1';
  const dims = { service, env: env.ENV };
  const metrics = quiet ? new Metrics('SftpCampaign', dims, () => {}) : new Metrics('SftpCampaign', dims);
  const aws = new AwsClients(env);
  const secrets = new SecretReader(aws.secrets());
  const queues = new QueueResolver(aws.sqs(), env.QUEUE_PREFIX);

  const pool = createPool(await postgresUrl(env, secrets), {
    max: env.PG_POOL_MAX,
    applicationName: service,
    ...(env.PG_SSL_CA ? { sslCaPath: env.PG_SSL_CA } : {}),
  });
  pool.on('error', (err) => log.error({ err }, 'idle PostgreSQL client error'));
  const db = fromPool(pool);
  const redis = createRedis(env.REDIS_URL);
  redis.on('error', (err) => log.error({ err }, 'Redis error'));
  const { store: accounts, client: mongo } = await AccountStore.connect(
    await configDbUri(env, secrets),
    env.CONFIG_DB_NAME,
  );

  let settings = await loadSettings(aws.ssm(), env.SETTINGS_PARAM);
  const refresh = setInterval(() => {
    loadSettings(aws.ssm(), env.SETTINGS_PARAM)
      .then((s) => (settings = s))
      .catch((err) => log.warn({ err }, 'settings refresh failed'));
  }, 5 * 60_000);
  refresh.unref();

  const ops = env.OPS_ALERT_EMAILS.split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  const controller = new AbortController();
  const stop = (sig: string) => {
    if (controller.signal.aborted) return;
    log.info({ signal: sig }, 'shutting down');
    controller.abort();
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  metrics.start();

  return {
    env,
    log,
    metrics,
    aws,
    secrets,
    queues,
    sender: new SqsQueueSender(aws.sqs(), queues),
    pool,
    db,
    redis,
    accounts,
    settings: () => settings,
    alerter: new EmailAlerter(redis, aws.ses(), env.ALERT_FROM_EMAIL, ops, log),
    mailer: new SesMailer(aws.ses(), env.ALERT_FROM_EMAIL),
    objects: new S3ObjectStore(aws.s3(), env.BUCKET),
    keyring: new Keyring(kmsDataKeys(aws.kms(), env.KMS_KEY_ALIAS), dataKeyStore(db)),
    sftp: connectSftp,
    signal: controller.signal,
    async close() {
      clearInterval(refresh);
      metrics.stop();
      await Promise.allSettled([pool.end(), redis.quit(), mongo.close()]);
    },
  };
}

/** Runs a service's main loop and exits non-zero if it crashes. */
export async function runService(
  service: string,
  main: (ctx: ServiceContext) => Promise<void>,
): Promise<void> {
  const ctx = await createServiceContext(service);
  ctx.log.info({ endpoint: ctx.env.AWS_ENDPOINT_URL ?? 'aws' }, 'started');
  try {
    await main(ctx);
  } catch (err) {
    ctx.log.fatal({ err }, 'crashed');
    process.exitCode = 1;
  } finally {
    await ctx.close();
    ctx.log.info('stopped');
  }
}
