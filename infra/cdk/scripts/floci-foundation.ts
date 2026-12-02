/**
 * Deploys the Foundation stack (keys, bucket, queues, settings, secrets, alarm topic) to Floci
 * as a plain CloudFormation template, then checks what it made against what the services
 * expect: the same queue names, DLQs and redrive counts as packages/config, the settings
 * document, the secrets and the KMS alias. Run with Floci up: pnpm --filter @scm/infra floci
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  CloudFormationClient,
  CreateStackCommand,
  DescribeStacksCommand,
  UpdateStackCommand,
} from '@aws-sdk/client-cloudformation';
import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { DescribeSecretCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetQueueAttributesCommand, GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DEFAULT_SETTINGS, QUEUES } from '@scm/config';
import { loadConfig, names } from '../src/config';

const STACK = 'Scm-floci-Foundation';
const client = {
  endpoint: process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566',
  region: 'ap-south-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  forcePathStyle: true,
};
const cfg = loadConfig('floci');
const n = names(cfg);
const problems: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? '✓' : '✗'} ${what}`);
  if (!ok) problems.push(what);
};

execSync(`npx cdk synth ${STACK} -c env=floci -c target=floci --quiet`, { stdio: 'inherit' });
const template = readFileSync(`cdk.out/${STACK}.template.json`, 'utf8');

const cfn = new CloudFormationClient(client);
const exists = await cfn
  .send(new DescribeStacksCommand({ StackName: STACK }))
  .then((r) => !!r.Stacks?.length)
  .catch(() => false);
try {
  await cfn.send(
    exists
      ? new UpdateStackCommand({ StackName: STACK, TemplateBody: template, Capabilities: ['CAPABILITY_IAM'] })
      : new CreateStackCommand({
          StackName: STACK,
          TemplateBody: template,
          Capabilities: ['CAPABILITY_IAM'],
        }),
  );
} catch (err) {
  if (!/No updates are to be performed/i.test(String(err))) throw err;
}
let status = '';
for (let i = 0; i < 120; i++) {
  const s = (await cfn.send(new DescribeStacksCommand({ StackName: STACK }))).Stacks?.[0];
  status = s?.StackStatus ?? '';
  if (!status.endsWith('_IN_PROGRESS')) {
    if (s?.StackStatusReason) console.log(s.StackStatusReason);
    break;
  }
  await new Promise((r) => setTimeout(r, 1000));
}
check(/^(CREATE|UPDATE)_COMPLETE$/.test(status), `stack ${STACK}: ${status}`);

const sqs = new SQSClient(client);
for (const q of Object.values(QUEUES)) {
  const name = `${n.queuePrefix}${q.name}`;
  try {
    const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: name }));
    const { Attributes = {} } = await sqs.send(
      new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['VisibilityTimeout', 'RedrivePolicy'] }),
    );
    const redrive = JSON.parse(Attributes.RedrivePolicy ?? '{}') as {
      maxReceiveCount?: number | string;
      deadLetterTargetArn?: string;
    };
    check(
      Number(Attributes.VisibilityTimeout) === q.visibilitySeconds &&
        Number(redrive.maxReceiveCount) === q.maxReceives &&
        !!redrive.deadLetterTargetArn?.endsWith(`${name}-dlq`),
      `queue ${name}: visibility ${Attributes.VisibilityTimeout}s, ${redrive.maxReceiveCount} receives, then ${redrive.deadLetterTargetArn?.split(':').pop()}`,
    );
  } catch (err) {
    check(false, `queue ${name}: ${(err as Error).name}`);
  }
}

const bucket = `${n.prefix}-${cfg.account}`;
check(
  await new S3Client(client).send(new HeadBucketCommand({ Bucket: bucket })).then(
    () => true,
    () => false,
  ),
  `bucket ${bucket}`,
);
const settings = await new SSMClient(client).send(new GetParameterCommand({ Name: n.settingsParam })).then(
  (r) => JSON.parse(r.Parameter?.Value ?? 'null'),
  () => null,
);
check(JSON.stringify(settings) === JSON.stringify(DEFAULT_SETTINGS), `settings ${n.settingsParam}`);
const sm = new SecretsManagerClient(client);
for (const s of ['dlr-callback-key', 'api-session-key']) {
  const id = `${n.secretPrefix}/${s}`;
  check(
    await sm.send(new DescribeSecretCommand({ SecretId: id })).then(
      () => true,
      () => false,
    ),
    `secret ${id}`,
  );
}
check(
  await new KMSClient(client).send(new DescribeKeyCommand({ KeyId: n.kmsAlias })).then(
    () => true,
    () => false,
  ),
  `KMS key ${n.kmsAlias}`,
);

if (problems.length) {
  console.error(`\n${problems.length} problem(s) on Floci`);
  process.exit(1);
}
console.log('\nThe foundation deploys on Floci and matches what the services expect.');
