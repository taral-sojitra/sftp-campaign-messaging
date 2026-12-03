import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QUEUES } from '@scm/config';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { beforeAll, describe, expect, it } from 'vitest';
import { defineEnvironment } from '../src/app';
import { type EnvFile, SERVICES, buildConfig } from '../src/config';

const cdkJson = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'cdk.json'), 'utf8')) as {
  context: Record<string, unknown>;
};

const settings: EnvFile = {
  account: '123456789012',
  configDb: {
    secretArn: 'arn:aws:secretsmanager:ap-south-1:123456789012:secret:portal/docdb-AbCdEf',
    name: 'portal',
  },
  opsEmails: ['ops@example.com'],
  alertFromEmail: 'alerts@example.com',
};

/** Synthesizes one environment with the AWS Solutions checks on; throws on an unexplained finding. */
function synth(name: string, file: EnvFile) {
  const app = new App({ context: cdkJson.context });
  const stacks = defineEnvironment(app, buildConfig(name, file), {
    image: ecs.ContainerImage.fromRegistry('scm:test'),
  });
  app.synth();
  const t = (s: keyof typeof stacks) => Template.fromStack(stacks[s]! as never);
  return {
    foundation: t('foundation'),
    network: t('network'),
    data: t('data'),
    services: t('services'),
    github: stacks.github ? t('github') : undefined,
  };
}

describe('settings', () => {
  it('needs the account details and rejects bad ones', () => {
    expect(() => buildConfig('staging', { ...settings, account: '42' })).toThrow(/account/);
    expect(() =>
      buildConfig('staging', { ...settings, domain: { name: 'x.example.com', certificateArn: 'nope' } }),
    ).toThrow(/certificateArn/);
  });

  it('merges per-service overrides over the defaults', () => {
    const cfg = buildConfig('prod', { ...settings, services: { sender: { day: { min: 4, max: 12 } } } });
    expect(cfg.services.sender).toMatchObject({
      cpu: 1024,
      day: { min: 4, max: 12 },
      night: { min: 0, max: 0 },
    });
    expect(cfg.services['sftp-poller'].day).toEqual({ min: 2, max: 2 });
  });
});

describe('production', () => {
  let t: ReturnType<typeof synth>;
  beforeAll(() => {
    t = synth('prod', {
      ...settings,
      configDb: { ...settings.configDb, securityGroupId: 'sg-0123456789abcdef0' },
      domain: {
        name: 'campaigns.example.com',
        certificateArn:
          'arn:aws:acm:ap-south-1:123456789012:certificate/00000000-0000-0000-0000-000000000000',
      },
      github: { repo: 'owner/repo', createOidcProvider: true },
    });
  }, 120_000);

  it('makes every queue with its DLQ, as the services expect them', () => {
    for (const q of Object.values(QUEUES)) {
      t.foundation.hasResourceProperties('AWS::SQS::Queue', { QueueName: `prod-${q.name}-dlq` });
      t.foundation.hasResourceProperties('AWS::SQS::Queue', {
        QueueName: `prod-${q.name}`,
        VisibilityTimeout: q.visibilitySeconds,
        ReceiveMessageWaitTimeSeconds: 20,
        RedrivePolicy: { maxReceiveCount: q.maxReceives },
      });
    }
  });

  it('keeps files encrypted, versioned and private, and rotates keys', () => {
    t.foundation.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'sftp-campaign-prod-123456789012',
      VersioningConfiguration: { Status: 'Enabled' },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          Match.objectLike({
            ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: Match.anyValue() },
          }),
        ],
      },
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, RestrictPublicBuckets: true },
    });
    t.foundation.allResourcesProperties('AWS::KMS::Key', { EnableKeyRotation: true });
    t.foundation.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/sftp-campaign-prod' });
  });

  it('runs PostgreSQL 16 multi-AZ, encrypted, TLS only, not public', () => {
    t.data.hasResourceProperties('AWS::RDS::DBInstance', {
      Engine: 'postgres',
      EngineVersion: Match.stringLikeRegexp('^16'),
      MultiAZ: true,
      StorageEncrypted: true,
      PubliclyAccessible: false,
      DeletionProtection: true,
      DBInstanceClass: 'db.r7g.xlarge',
    });
    t.data.hasResourceProperties('AWS::RDS::DBParameterGroup', {
      Parameters: Match.objectLike({ 'rds.force_ssl': '1' }),
    });
  });

  it('runs Valkey with failover, TLS, and no eviction', () => {
    t.data.hasResourceProperties('AWS::ElastiCache::ReplicationGroup', {
      Engine: 'valkey',
      NumCacheClusters: 2,
      AutomaticFailoverEnabled: true,
      TransitEncryptionEnabled: true,
      AtRestEncryptionEnabled: true,
    });
    t.data.hasResourceProperties('AWS::ElastiCache::ParameterGroup', {
      Properties: { 'maxmemory-policy': 'noeviction' },
    });
  });

  it('opens DocumentDB to the tasks when its security group is given', () => {
    t.network.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      GroupId: 'sg-0123456789abcdef0',
      FromPort: 27017,
      ToPort: 27017,
    });
    t.network.resourceCountIs('AWS::EC2::VPCEndpoint', 4); // S3 gateway, SQS, KMS, Secrets Manager
  });

  it('runs one ARM64 service per app, with the LLD sizes and night schedule', () => {
    t.services.resourceCountIs('AWS::ECS::Service', SERVICES.length);
    t.services.allResourcesProperties('AWS::ECS::TaskDefinition', {
      RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
    });
    t.services.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Family: 'sftp-campaign-prod-sender',
      Cpu: '1024',
      Memory: '2048',
      ContainerDefinitions: [
        Match.objectLike({
          Environment: Match.arrayWith([
            { Name: 'QUEUE_PREFIX', Value: 'prod-' },
            { Name: 'APP', Value: 'sender' },
          ]),
          StopTimeout: 120,
        }),
      ],
    });
    t.services.hasResourceProperties('AWS::ECS::Service', {
      ServiceName: 'sftp-campaign-prod-report-builder',
      CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE_SPOT', Weight: 1 }],
      DeploymentConfiguration: Match.objectLike({
        MinimumHealthyPercent: 100,
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      }),
    });
    t.services.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', {
      ResourceId: Match.objectLike({}),
      MinCapacity: 2,
      MaxCapacity: 8,
      ScheduledActions: Match.arrayWith([
        Match.objectLike({
          ScheduledActionName: 'Night',
          Schedule: 'cron(15 21 * * ? *)',
          Timezone: 'Asia/Kolkata',
          ScalableTargetAction: { MinCapacity: 0, MaxCapacity: 0 },
        }),
      ]),
    });
  });

  it('serves the UI on HTTPS, sends /dlr/* to the receiver, redirects HTTP, and has a WAF', () => {
    t.services.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 443,
      Protocol: 'HTTPS',
    });
    t.services.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 80,
      DefaultActions: [Match.objectLike({ Type: 'redirect' })],
    });
    t.services.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
      Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/dlr/*'] } }],
    });
    t.services.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      HealthCheckPath: '/health',
    });
    t.services.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      HealthCheckPath: '/healthz',
    });
    t.services.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
  });

  it('runs migrations before any service rolls out', () => {
    const migrate = Object.keys(t.services.findResources('Custom::DbMigrate'))[0]!;
    for (const svc of Object.values(t.services.findResources('AWS::ECS::Service'))) {
      expect(svc.DependsOn).toContain(migrate);
    }
  });

  it('gives each service only the secrets it reads', () => {
    const policies = Object.entries(t.services.findResources('AWS::IAM::Policy')).map(([id, p]) => [
      id,
      JSON.stringify(p),
    ]);
    const of = (prefix: string) =>
      policies
        .filter(([id]) => id!.startsWith(prefix))
        .map(([, p]) => p)
        .join();
    expect(of('senderTask')).toContain('kaleyra-api-key');
    expect(of('senderTask')).not.toContain('sftp-key');
    expect(of('sftppollerTask')).toContain('sftp-key');
    expect(of('sftppollerTask')).not.toContain('kaleyra-api-key');
    expect(of('callbacksenderTask')).toContain('callback-token');
    expect(of('campaignapiTask')).not.toMatch(/kaleyra|sftp-key|callback-token|raw\/\*/);
    expect(of('campaignapiTask')).toContain('reports/*');
    for (const [, p] of policies) expect(p).not.toContain('"Action":"*"');
  });

  it('alarms on every DLQ and backlog, and on Kaleyra errors', () => {
    for (const q of Object.values(QUEUES)) {
      t.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: `sftp-campaign-prod prod-${q.name} has messages in its DLQ`,
      });
    }
    t.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'sftp-campaign-prod Kaleyra failing over 5% of sends',
      Threshold: 5,
    });
    t.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'sftp-campaign-prod Reports overdue',
      MetricName: 'ReportsOverdue',
      TreatMissingData: 'breaching',
    });
  });

  it('lets only this repo’s prod environment deploy, through the CDK roles', () => {
    t.github!.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Condition: {
              StringEquals: Match.objectLike({
                'token.actions.githubusercontent.com:sub': 'repo:owner/repo:environment:prod',
              }),
            },
          }),
        ],
      },
    });
  });
});

describe('staging', () => {
  it('synthesizes small: single-AZ database, one cache node, HTTP until a certificate is set', () => {
    const t = synth('staging', settings);
    t.data.hasResourceProperties('AWS::RDS::DBInstance', {
      MultiAZ: false,
      DBInstanceClass: 'db.t4g.medium',
    });
    t.data.hasResourceProperties('AWS::ElastiCache::ReplicationGroup', { NumCacheClusters: 1 });
    t.services.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', { Port: 80, Protocol: 'HTTP' });
    t.services.resourceCountIs('AWS::WAFv2::WebACL', 0);
    t.network.resourceCountIs('AWS::EC2::NatGateway', 1);
  }, 120_000);
});
