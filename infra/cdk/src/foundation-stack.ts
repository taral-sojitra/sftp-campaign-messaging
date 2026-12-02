import { DEFAULT_SETTINGS, QUEUES } from '@scm/config';
import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secrets from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { acknowledge } from './nag';
import type { Construct } from 'constructs';
import { type EnvConfig, names } from './config';

export interface FoundationProps extends StackProps {
  cfg: EnvConfig;
}

export interface AppQueue {
  queue: sqs.Queue;
  dlq: sqs.Queue;
}

/**
 * What every service shares and nothing in it needs a VPC: keys, the file bucket, queues,
 * settings, generated secrets and the ops alarm topic. It has no assets, so it also deploys
 * to Floci as a plain CloudFormation template (CI does, to check these definitions).
 */
export class FoundationStack extends Stack {
  readonly messagesKey: kms.Key;
  readonly filesKey: kms.Key;
  readonly bucket: s3.Bucket;
  readonly queues: Record<keyof typeof QUEUES, AppQueue>;
  readonly settings: ssm.StringParameter;
  readonly dlrCallbackKey: secrets.Secret;
  readonly apiSessionKey: secrets.Secret;
  readonly opsTopic: sns.Topic;

  constructor(scope: Construct, id: string, props: FoundationProps) {
    super(scope, id, props);
    const { cfg } = props;
    const n = names(cfg);

    // Envelope encryption of message variables: one data key per org per day (packages/crypto).
    this.messagesKey = new kms.Key(this, 'MessagesKey', {
      alias: n.kmsAlias,
      description: `SFTP campaign ${cfg.name}: data keys for message variables`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.filesKey = new kms.Key(this, 'FilesKey', {
      alias: `${n.kmsAlias}-files`,
      description: `SFTP campaign ${cfg.name}: raw files and reports in S3`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // raw/ (picked-up files) and reports/: kept for good, in Glacier after 90 days.
    this.bucket = new s3.Bucket(this, 'Files', {
      bucketName: `${n.prefix}-${cfg.account}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: this.filesKey,
      bucketKeyEnabled: true,
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: 'glacier-after-90-days',
          transitions: [{ storageClass: s3.StorageClass.GLACIER, transitionAfter: Duration.days(90) }],
          noncurrentVersionExpiration: Duration.days(30),
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
      ],
    });

    // Fixed queues, each with <name>-dlq, as packages/runtime's ensureQueue makes them
    // locally. Per-account client-callback-<account> queues are made by the Callback
    // sender at run time, with the same settings.
    this.queues = Object.fromEntries(
      Object.entries(QUEUES).map(([key, q]) => {
        const dlq = new sqs.Queue(this, `${key}Dlq`, {
          queueName: `${n.queuePrefix}${q.name}-dlq`,
          retentionPeriod: Duration.days(14),
          encryption: sqs.QueueEncryption.SQS_MANAGED,
          enforceSSL: true,
        });
        const queue = new sqs.Queue(this, key, {
          queueName: `${n.queuePrefix}${q.name}`,
          visibilityTimeout: Duration.seconds(q.visibilitySeconds),
          receiveMessageWaitTime: Duration.seconds(20),
          retentionPeriod: Duration.days(4),
          encryption: sqs.QueueEncryption.SQS_MANAGED,
          enforceSSL: true,
          deadLetterQueue: { queue: dlq, maxReceiveCount: q.maxReceives },
        });
        return [key, { queue, dlq }];
      }),
    ) as Record<keyof typeof QUEUES, AppQueue>;

    // Global settings (send window, cut-offs, limits); services re-read them every 5 minutes.
    this.settings = new ssm.StringParameter(this, 'Settings', {
      parameterName: n.settingsParam,
      stringValue: JSON.stringify(DEFAULT_SETTINGS),
      description:
        'SFTP campaign settings (packages/config/settings.ts); edit here, services pick it up in 5 min',
    });

    // Generated here; per-account secrets (SFTP keys, Kaleyra API keys, callback tokens) are
    // created by ops under sftp-campaign/<env>/<account>/ and referenced from the account's
    // custom_fields.v2.
    this.dlrCallbackKey = new secrets.Secret(this, 'DlrCallbackKey', {
      secretName: `${n.secretPrefix}/dlr-callback-key`,
      description: "X-Callback-Key set in Kaleyra's callback profiles",
      generateSecretString: { passwordLength: 40, excludePunctuation: true },
    });
    this.apiSessionKey = new secrets.Secret(this, 'ApiSessionKey', {
      secretName: `${n.secretPrefix}/api-session-key`,
      description: 'Signs campaign UI session cookies',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });

    this.opsTopic = new sns.Topic(this, 'OpsAlarms', {
      topicName: `${n.prefix}-ops-alarms`,
      displayName: `SFTP campaign ${cfg.name} alarms`,
      enforceSSL: true,
    });
    for (const email of cfg.opsEmails) this.opsTopic.addSubscription(new subs.EmailSubscription(email));

    acknowledge(this.bucket, [
      {
        id: 'AwsSolutions-S1',
        reason: 'Access is by service roles only; object-level audit comes from CloudTrail if needed.',
      },
    ]);
    acknowledge(
      [this.dlrCallbackKey, this.apiSessionKey],
      [
        {
          id: 'AwsSolutions-SMG4',
          reason:
            'Rotated by hand: the DLR key must change in Kaleyra at the same time, and a new session key signs everyone out.',
        },
      ],
    );
    acknowledge(this.opsTopic, [
      {
        id: 'AwsSolutions-SNS2',
        reason: 'Alarm notifications only; a KMS key here would need a key policy for CloudWatch.',
      },
    ]);
  }
}
