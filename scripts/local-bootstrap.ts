/**
 * pnpm local:bootstrap: creates everything the services expect on the local stack, with the
 * same AWS SDK and @scm packages as production. Safe to run again: "already exists" is fine.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CreateBucketCommand } from '@aws-sdk/client-s3';
import { CreateAliasCommand, CreateKeyCommand, ListAliasesCommand } from '@aws-sdk/client-kms';
import { CreateSecretCommand, PutSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { CreateEmailIdentityCommand } from '@aws-sdk/client-sesv2';
import { CreateQueueCommand, GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import { PutParameterCommand } from '@aws-sdk/client-ssm';
import { MongoClient } from 'mongodb';
import {
  AwsClients,
  CALLBACK_QUEUE,
  DEFAULT_SETTINGS,
  QUEUES,
  SecretReader,
  callbackQueueName,
  configDbUri,
  loadEnv,
  postgresUrl,
} from '@scm/config';
import { istDay } from '@scm/core';
import { createPool, ensurePartitions, fromPg, migrate } from '@scm/db';
import { LOCAL_ACCOUNTS } from './local-accounts';

const env = loadEnv();
if (!env.AWS_ENDPOINT_URL)
  throw new Error('local:bootstrap only runs against Floci (AWS_ENDPOINT_URL is unset)');
const aws = new AwsClients(env);
const step = (msg: string) => console.log(`- ${msg}`);

async function ignoreExists<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    const name = (err as { name?: string }).name ?? '';
    if (/AlreadyExists|AlreadyOwned|ResourceExists|EntityAlreadyExists|QueueNameExists/i.test(name))
      return undefined;
    throw err;
  }
}

async function queueWithDlq(name: string, visibilitySeconds: number, maxReceives: number) {
  const sqs = aws.sqs();
  const full = `${env.QUEUE_PREFIX}${name}`;
  const dlq = await sqs.send(
    new CreateQueueCommand({
      QueueName: `${full}-dlq`,
      Attributes: { MessageRetentionPeriod: String(14 * 86400) },
    }),
  );
  const { Attributes } = await sqs.send(
    new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'] }),
  );
  await sqs.send(
    new CreateQueueCommand({
      QueueName: full,
      Attributes: {
        VisibilityTimeout: String(visibilitySeconds),
        ReceiveMessageWaitTimeSeconds: '20',
        MessageRetentionPeriod: String(4 * 86400),
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: Attributes?.QueueArn,
          maxReceiveCount: maxReceives,
        }),
      },
    }),
  );
}

async function secret(name: string, value: string) {
  const created = await ignoreExists(
    aws.secrets().send(new CreateSecretCommand({ Name: name, SecretString: value })),
  );
  if (!created) await aws.secrets().send(new PutSecretValueCommand({ SecretId: name, SecretString: value }));
}

step(`S3 bucket ${env.BUCKET}`);
await ignoreExists(
  aws.s3().send(
    new CreateBucketCommand({
      Bucket: env.BUCKET,
      CreateBucketConfiguration: { LocationConstraint: env.AWS_REGION as never },
    }),
  ),
);

for (const q of Object.values(QUEUES)) {
  step(`queue ${env.QUEUE_PREFIX}${q.name} (+dlq)`);
  await queueWithDlq(q.name, q.visibilitySeconds, q.maxReceives);
}
for (const acct of LOCAL_ACCOUNTS) {
  const name = callbackQueueName(acct._id);
  step(`queue ${env.QUEUE_PREFIX}${name} (+dlq)`);
  await queueWithDlq(name, CALLBACK_QUEUE.visibilitySeconds, CALLBACK_QUEUE.maxReceives);
}

step(`KMS key ${env.KMS_KEY_ALIAS}`);
const aliases = await aws.kms().send(new ListAliasesCommand({}));
if (!aliases.Aliases?.some((a) => a.AliasName === env.KMS_KEY_ALIAS)) {
  const { KeyMetadata } = await aws
    .kms()
    .send(new CreateKeyCommand({ Description: 'SFTP campaign message data keys' }));
  await aws
    .kms()
    .send(new CreateAliasCommand({ AliasName: env.KMS_KEY_ALIAS, TargetKeyId: KeyMetadata!.KeyId }));
}

step('secrets');
const keyFile = join(import.meta.dirname, '../infra/local/sftp/client_key');
await secret('scm/local/kaleyra-api-key', 'local-kaleyra-key');
await secret('scm/local/callback-token', 'local-callback-token');
await secret('scm/local/dlr-callback-key', 'local-dlr-key');
await secret(
  'scm/local/sftp-key',
  existsSync(keyFile) ? readFileSync(keyFile, 'utf8') : 'run pnpm local:keys first',
);

step(`settings ${env.SETTINGS_PARAM}`);
await aws.ssm().send(
  new PutParameterCommand({
    Name: env.SETTINGS_PARAM,
    Type: 'String',
    Value: JSON.stringify(DEFAULT_SETTINGS),
    Overwrite: true,
  }),
);

step(`SES identity ${env.ALERT_FROM_EMAIL}`);
await ignoreExists(aws.ses().send(new CreateEmailIdentityCommand({ EmailIdentity: env.ALERT_FROM_EMAIL })));

step('PostgreSQL migrations and 7 days of partitions');
const secrets = new SecretReader(aws.secrets());
const pool = createPool(await postgresUrl(env, secrets), { applicationName: 'local-bootstrap' });
const client = await pool.connect();
try {
  const db = fromPg(client);
  const applied = await migrate(db, (m) => step(`  ${m}`));
  if (!applied.length) step('  schema already up to date');
  await ensurePartitions(db, istDay(), 7);
} finally {
  client.release();
  await pool.end();
}

step('account config in MongoDB (stand-in for DocumentDB)');
const mongo = new MongoClient(await configDbUri(env, secrets));
await mongo.connect();
try {
  const users = mongo.db(env.CONFIG_DB_NAME).collection<{ _id: string }>('user');
  for (const acct of LOCAL_ACCOUNTS) await users.replaceOne({ _id: acct._id }, acct, { upsert: true });
} finally {
  await mongo.close();
}

console.log('Local stack is ready. Next: pnpm local:drop --channel sms');
