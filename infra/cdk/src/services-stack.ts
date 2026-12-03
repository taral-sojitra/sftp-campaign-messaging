import { join } from 'node:path';
import { CfnOutput, Duration, Size, Stack, type StackProps, TimeZone } from 'aws-cdk-lib';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { acknowledge } from './nag';
import type { Construct } from 'constructs';
import { type EnvConfig, SERVICES, type ServiceName, names } from './config';
import type { DataStack } from './data-stack';
import type { FoundationStack } from './foundation-stack';
import { Migrations } from './migrations';
import { Monitoring } from './monitoring';
import type { NetworkStack } from './network-stack';

export interface ServicesProps extends StackProps {
  cfg: EnvConfig;
  foundation: FoundationStack;
  network: NetworkStack;
  data: DataStack;
  /** The app image; by default built from the repository's Dockerfile (APP=all, linux/arm64). */
  image?: ecs.ContainerImage;
}

const PORT = 8080;
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

/** The two HTTP services behind the load balancer, and their health paths. */
const HTTP: Partial<Record<ServiceName, string>> = { 'dlr-receiver': '/health', 'campaign-api': '/healthz' };

/** Services that may run long work when told to stop: ECS waits this long after SIGTERM. */
const LONG_STOP: Partial<Record<ServiceName, number>> = {
  sender: 120,
  'file-processor': 120,
  'report-builder': 120,
};

/**
 * ECS on Fargate (Graviton): one image, one service per app, the load balancer for DLRs and
 * the campaign UI, scaling by queue age and the clock, migrations before each rollout, and
 * the ops alarms.
 */
export class ServicesStack extends Stack {
  readonly cluster: ecs.Cluster;
  readonly services = {} as Record<ServiceName, ecs.FargateService>;
  readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  readonly targetGroups = {} as Record<'dlr-receiver' | 'campaign-api', elbv2.ApplicationTargetGroup>;
  private readonly foundation: FoundationStack;

  constructor(scope: Construct, id: string, props: ServicesProps) {
    super(scope, id, props);
    const { cfg, foundation: f, network, data } = props;
    this.foundation = f;
    const n = names(cfg);
    const privateSubnets = network.vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS });

    this.cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: n.prefix,
      vpc: network.vpc,
      enableFargateCapacityProviders: true,
      containerInsightsV2: cfg.containerInsights
        ? ecs.ContainerInsights.ENABLED
        : ecs.ContainerInsights.DISABLED,
    });

    if (!cfg.containerInsights) {
      acknowledge(this.cluster, [
        {
          id: 'AwsSolutions-ECS4',
          reason: 'Container Insights is on in production; off in staging to save cost.',
        },
      ]);
    }

    const image =
      props.image ??
      ecs.ContainerImage.fromAsset(REPO_ROOT, {
        buildArgs: { APP: 'all' },
        platform: Platform.LINUX_ARM64,
      });

    // Settings every service reads (packages/config/env.ts). Secrets are fetched by the apps
    // from Secrets Manager at run time, never put in the environment.
    const environment: Record<string, string> = {
      ENV: cfg.name,
      AWS_REGION: cfg.region,
      PG_SECRET_ARN: data.dbSecret.secretArn,
      CONFIG_DB_SECRET_ARN: cfg.configDb.secretArn,
      CONFIG_DB_NAME: cfg.configDb.name,
      REDIS_URL: data.redisUrl,
      BUCKET: f.bucket.bucketName,
      QUEUE_PREFIX: n.queuePrefix,
      KMS_KEY_ALIAS: n.kmsAlias,
      SETTINGS_PARAM: n.settingsParam,
      ALERT_FROM_EMAIL: cfg.alertFromEmail,
      OPS_ALERT_EMAILS: cfg.opsEmails.join(','),
      DLR_CALLBACK_KEY_SECRET_ARN: f.dlrCallbackKey.secretArn,
      API_SESSION_KEY_SECRET_ARN: f.apiSessionKey.secretArn,
      DLR_PORT: String(PORT),
      API_PORT: String(PORT),
      LOG_LEVEL: 'info',
      ...(cfg.kaleyraBaseUrl ? { KALEYRA_BASE_URL: cfg.kaleyraBaseUrl } : {}),
    };

    const arn = (service: string, resource: string) =>
      `arn:${this.partition}:${service}:${this.region}:${this.account}:${resource}`;
    const callbackQueues = arn('sqs', `${n.queuePrefix}client-callback-*`);
    const accountSecret = (kind: string) =>
      arn('secretsmanager', `secret:${n.secretPrefix}/*/${kind}-??????`);
    const sesIdentities = [
      arn('ses', `identity/${cfg.alertFromEmail}`),
      arn('ses', `identity/${cfg.alertFromEmail.split('@')[1]}`),
    ];

    /** What every task may do: read its settings and database secrets, find queues, send alert emails. */
    const baseGrants = (role: iam.IRole) => {
      data.dbSecret.grantRead(role);
      f.settings.grantRead(role);
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: [cfg.configDb.secretArn],
        }),
      );
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['sqs:GetQueueUrl'],
          resources: [arn('sqs', `${n.queuePrefix}*`)],
        }),
      );
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({ actions: ['ses:SendEmail', 'ses:SendRawEmail'], resources: sesIdentities }),
      );
    };
    const q = f.queues;
    const statement = (actions: string[], resources: string[]) =>
      new iam.PolicyStatement({ actions, resources });

    /** Least privilege per service, from what each app calls (see apps/<name>/src). */
    const grants: Record<ServiceName | 'db-migrate' | 'ops', (role: iam.IRole) => void> = {
      'sftp-poller': (r) => {
        q.pollRequests.queue.grantSendMessages(r);
        q.pollRequests.queue.grantConsumeMessages(r);
        q.fileEvents.queue.grantSendMessages(r);
        f.bucket.grantPut(r, 'raw/*');
        r.addToPrincipalPolicy(statement(['secretsmanager:GetSecretValue'], [accountSecret('sftp-key')]));
      },
      'file-processor': (r) => {
        q.fileEvents.queue.grantConsumeMessages(r);
        q.splitJobs.queue.grantSendMessages(r);
        q.splitJobs.queue.grantConsumeMessages(r);
        f.bucket.grantRead(r, 'raw/*');
        f.bucket.grantPut(r, 'raw/*');
        f.messagesKey.grant(r, 'kms:GenerateDataKey', 'kms:Decrypt');
        r.addToPrincipalPolicy(statement(['secretsmanager:GetSecretValue'], [accountSecret('sftp-key')]));
      },
      'campaign-pacer': (r) => {
        q.sendSms.queue.grantSendMessages(r);
        q.sendWhatsapp.queue.grantSendMessages(r);
        r.addToPrincipalPolicy(statement(['sqs:SendMessage'], [callbackQueues]));
      },
      sender: (r) => {
        q.sendSms.queue.grantConsumeMessages(r);
        q.sendWhatsapp.queue.grantConsumeMessages(r);
        f.messagesKey.grantDecrypt(r);
        r.addToPrincipalPolicy(statement(['sqs:SendMessage'], [callbackQueues]));
        r.addToPrincipalPolicy(
          statement(['secretsmanager:GetSecretValue'], [accountSecret('kaleyra-api-key')]),
        );
      },
      'dlr-receiver': (r) => {
        q.dlrInbound.queue.grantSendMessages(r);
        f.dlrCallbackKey.grantRead(r);
      },
      'dlr-processor': (r) => {
        q.dlrInbound.queue.grantConsumeMessages(r);
        r.addToPrincipalPolicy(statement(['sqs:SendMessage'], [callbackQueues]));
      },
      'callback-sender': (r) => {
        // Makes each account's queue (and its -dlq) on first use, then works it.
        r.addToPrincipalPolicy(
          statement(
            [
              'sqs:CreateQueue',
              'sqs:GetQueueAttributes',
              'sqs:SetQueueAttributes',
              'sqs:SendMessage',
              'sqs:ReceiveMessage',
              'sqs:DeleteMessage',
              'sqs:ChangeMessageVisibility',
            ],
            [callbackQueues],
          ),
        );
        r.addToPrincipalPolicy(
          statement(['secretsmanager:GetSecretValue'], [accountSecret('callback-token')]),
        );
      },
      'report-builder': (r) => {
        q.reportJobs.queue.grantSendMessages(r);
        q.reportJobs.queue.grantConsumeMessages(r);
        f.bucket.grantPut(r, 'reports/*');
        f.messagesKey.grantDecrypt(r);
        r.addToPrincipalPolicy(statement(['secretsmanager:GetSecretValue'], [accountSecret('sftp-key')]));
      },
      'campaign-api': (r) => {
        f.apiSessionKey.grantRead(r);
        f.bucket.grantRead(r, 'reports/*'); // report downloads in the UI
      },
      'db-migrate': () => {},
      // resume-account, replay-callbacks, report-now
      ops: (r) => {
        q.reportJobs.queue.grantSendMessages(r);
        r.addToPrincipalPolicy(statement(['sqs:SendMessage'], [callbackQueues]));
      },
    };

    const taskDefinition = (
      name: ServiceName | 'db-migrate' | 'ops',
      app: string,
      cpu: number,
      memoryMiB: number,
      diskGiB?: number,
    ) => {
      const logGroup = new logs.LogGroup(this, `${name}Logs`, {
        logGroupName: `/sftp-campaign/${cfg.name}/${name}`,
        retention: cfg.logRetentionDays as logs.RetentionDays,
      });
      const td = new ecs.FargateTaskDefinition(this, `${name}Task`, {
        family: `${n.prefix}-${name}`,
        cpu,
        memoryLimitMiB: memoryMiB,
        // Fargate gives 20 GiB by default; ask for more only above that.
        ...(diskGiB && diskGiB > 20 ? { ephemeralStorageGiB: diskGiB } : {}),
        runtimePlatform: {
          cpuArchitecture: ecs.CpuArchitecture.ARM64,
          operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
        },
      });
      td.addContainer('app', {
        image,
        environment: { ...environment, APP: app },
        logging: ecs.LogDrivers.awsLogs({
          streamPrefix: name,
          logGroup,
          mode: ecs.AwsLogDriverMode.NON_BLOCKING,
          maxBufferSize: Size.mebibytes(25),
        }),
        ...(HTTP[name as ServiceName] ? { portMappings: [{ containerPort: PORT }] } : {}),
        stopTimeout: Duration.seconds(LONG_STOP[name as ServiceName] ?? 30),
      });
      baseGrants(td.taskRole);
      grants[name](td.taskRole);
      return td;
    };

    // Migrations first: services roll only after db-migrate exits 0 with this image.
    const migrateTask = taskDefinition('db-migrate', 'db-migrate', 512, 1024);
    const migrations = new Migrations(this, 'Migrations', {
      cluster: this.cluster,
      taskDefinition: migrateTask,
      subnets: privateSubnets.subnets,
      securityGroup: network.tasks,
    });

    for (const name of SERVICES) {
      const s = cfg.services[name];
      const service = new ecs.FargateService(this, name, {
        serviceName: `${n.prefix}-${name}`,
        cluster: this.cluster,
        taskDefinition: taskDefinition(name, name, s.cpu, s.memoryMiB, s.diskGiB),
        vpcSubnets: { subnets: privateSubnets.subnets },
        securityGroups: [network.tasks],
        assignPublicIp: false,
        capacityProviderStrategies: [{ capacityProvider: s.spot ? 'FARGATE_SPOT' : 'FARGATE', weight: 1 }],
        minHealthyPercent: 100,
        maxHealthyPercent: 200,
        circuitBreaker: { enable: true, rollback: true },
        enableExecuteCommand: false,
      });
      service.node.addDependency(migrations.resource);
      this.services[name] = service;
    }

    this.loadBalancer = this.addLoadBalancer(cfg, network, n.prefix);
    this.addScaling(cfg);

    // One-off tools: resume-account, replay-callbacks, report-now (see the OpsRunTask output).
    const opsTask = taskDefinition('ops', 'report-now', 512, 1024);
    new CfnOutput(this, 'OpsRunTask', {
      description:
        'Runs an ops tool; replace the command, e.g. ["node","report-now/main.mjs","--day","today"]',
      value: [
        `aws ecs run-task --cluster ${this.cluster.clusterName} --task-definition ${opsTask.family}`,
        `--launch-type FARGATE --network-configuration 'awsvpcConfiguration={subnets=[${privateSubnets.subnetIds.join(',')}],securityGroups=[${network.tasks.securityGroupId}]}'`,
        `--overrides '{"containerOverrides":[{"name":"app","command":["node","resume-account/main.mjs","<account>"]}]}'`,
      ].join(' '),
    });
    new CfnOutput(this, 'Url', {
      value: cfg.domain ? `https://${cfg.domain.name}` : `http://${this.loadBalancer.loadBalancerDnsName}`,
      description:
        'Campaign UI; Kaleyra callback profiles point at <url>/dlr/kaleyra/sms and /dlr/kaleyra/whatsapp',
    });

    new Monitoring(this, 'Monitoring', {
      cfg,
      foundation: f,
      data,
      loadBalancer: this.loadBalancer,
      targetGroups: this.targetGroups,
    });

    acknowledge(this, [
      {
        id: 'AwsSolutions-ECS2',
        reason:
          'Only non-secret settings are in the environment; secrets are read from Secrets Manager by the apps.',
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'Wildcards are limited to this environment: per-account secrets and callback queues are named sftp-campaign/<env>/<account>/… and <env>-client-callback-<account>; S3 grants are per prefix; KMS grants come from CDK grant methods.',
      },
    ]);
  }

  private addLoadBalancer(cfg: EnvConfig, network: NetworkStack, prefix: string) {
    const logs = new s3.Bucket(this, 'AlbLogs', {
      encryption: s3.BucketEncryption.S3_MANAGED, // ALB access logs can't use SSE-KMS
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: Duration.days(90) }],
    });
    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      loadBalancerName: prefix,
      vpc: network.vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: network.alb,
      dropInvalidHeaderFields: true,
    });
    alb.logAccessLogs(logs, 'alb');

    for (const name of ['dlr-receiver', 'campaign-api'] as const) {
      this.targetGroups[name] = new elbv2.ApplicationTargetGroup(this, `${name}Targets`, {
        vpc: network.vpc,
        port: PORT,
        protocol: elbv2.ApplicationProtocol.HTTP,
        targetType: elbv2.TargetType.IP,
        targets: [this.services[name]],
        deregistrationDelay: Duration.seconds(30),
        healthCheck: { path: HTTP[name]!, healthyThresholdCount: 2, interval: Duration.seconds(15) },
      });
    }
    const routes = (listener: elbv2.ApplicationListener) => {
      listener.addAction('Dlr', {
        priority: 10,
        conditions: [elbv2.ListenerCondition.pathPatterns(['/dlr/*'])],
        action: elbv2.ListenerAction.forward([this.targetGroups['dlr-receiver']]),
      });
    };

    if (cfg.domain) {
      const https = alb.addListener('Https', {
        port: 443,
        certificates: [elbv2.ListenerCertificate.fromArn(cfg.domain.certificateArn)],
        sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
        defaultAction: elbv2.ListenerAction.forward([this.targetGroups['campaign-api']]),
      });
      routes(https);
      alb.addRedirect({ sourcePort: 80, targetPort: 443 });
    } else {
      // No certificate yet (a first staging deploy): plain HTTP, never for production traffic.
      const http = alb.addListener('Http', {
        port: 80,
        defaultAction: elbv2.ListenerAction.forward([this.targetGroups['campaign-api']]),
      });
      routes(http);
    }

    if (cfg.waf) this.addWaf(alb, prefix);
    acknowledge(logs, [{ id: 'AwsSolutions-S1', reason: 'This is the access-log bucket.' }]);
    if (!cfg.waf) {
      acknowledge(alb, [
        {
          id: 'AwsSolutions-ELB2',
          reason: 'Access logs are on; this suppression is for the WAF finding below.',
        },
      ]);
    }
    return alb;
  }

  /**
   * Managed rules for the UI and API; the DLR path is left out of them (Kaleyra's callbacks
   * come in bursts from few IPs and may lack a User-Agent) but still gets the IP reputation
   * list. Sign-in attempts are rate-limited per IP.
   */
  private addWaf(alb: elbv2.ApplicationLoadBalancer, prefix: string) {
    const notDlr: wafv2.CfnWebACL.StatementProperty = {
      notStatement: {
        statement: {
          byteMatchStatement: {
            fieldToMatch: { uriPath: {} },
            positionalConstraint: 'STARTS_WITH',
            searchString: '/dlr/',
            textTransformations: [{ priority: 0, type: 'NONE' }],
          },
        },
      },
    };
    const managed = (priority: number, name: string, scoped: boolean): wafv2.CfnWebACL.RuleProperty => ({
      name,
      priority,
      overrideAction: { none: {} },
      statement: {
        managedRuleGroupStatement: {
          vendorName: 'AWS',
          name,
          ...(scoped ? { scopeDownStatement: notDlr } : {}),
        },
      },
      visibilityConfig: { cloudWatchMetricsEnabled: true, sampledRequestsEnabled: true, metricName: name },
    });
    const acl = new wafv2.CfnWebACL(this, 'Waf', {
      name: prefix,
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: { cloudWatchMetricsEnabled: true, sampledRequestsEnabled: true, metricName: prefix },
      rules: [
        managed(1, 'AWSManagedRulesAmazonIpReputationList', false),
        managed(2, 'AWSManagedRulesCommonRuleSet', true),
        managed(3, 'AWSManagedRulesKnownBadInputsRuleSet', true),
        {
          name: 'SignInRate',
          priority: 4,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              limit: 100, // per IP per 5 minutes
              aggregateKeyType: 'IP',
              scopeDownStatement: {
                byteMatchStatement: {
                  fieldToMatch: { uriPath: {} },
                  positionalConstraint: 'EXACTLY',
                  searchString: '/v1/auth/login',
                  textTransformations: [{ priority: 0, type: 'NONE' }],
                },
              },
            },
          },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            sampledRequestsEnabled: true,
            metricName: 'SignInRate',
          },
        },
      ],
    });
    new wafv2.CfnWebACLAssociation(this, 'WafAlb', {
      resourceArn: alb.loadBalancerArn,
      webAclArn: acl.attrArn,
    });
  }

  /**
   * Day and night task counts (08:45 and 21:15 IST), and scaling within the day range by the
   * signal the LLD names for each service.
   */
  private addScaling(cfg: EnvConfig) {
    for (const name of SERVICES) {
      const s = cfg.services[name];
      const scaling = this.services[name].autoScaleTaskCount({
        minCapacity: s.day.min,
        maxCapacity: s.day.max,
      });
      scaling.scaleOnSchedule('Night', {
        schedule: appscaling.Schedule.cron({ hour: '21', minute: '15' }),
        timeZone: TimeZone.ASIA_KOLKATA,
        minCapacity: s.night.min,
        maxCapacity: s.night.max,
      });
      scaling.scaleOnSchedule('Day', {
        schedule: appscaling.Schedule.cron({ hour: '8', minute: '45' }),
        timeZone: TimeZone.ASIA_KOLKATA,
        minCapacity: s.day.min,
        maxCapacity: s.day.max,
      });
      this.scalingPolicy(name, scaling);
    }
  }

  private scalingPolicy(name: ServiceName, scaling: ecs.ScalableTaskCount) {
    const q = this.foundation.queues;
    const age = (queue: {
      metricApproximateAgeOfOldestMessage(p?: cloudwatch.MetricOptions): cloudwatch.Metric;
    }) => queue.metricApproximateAgeOfOldestMessage({ period: Duration.minutes(1), statistic: 'Maximum' });
    const depth = (queue: {
      metricApproximateNumberOfMessagesVisible(p?: cloudwatch.MetricOptions): cloudwatch.Metric;
    }) =>
      queue.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(1), statistic: 'Maximum' });
    const steps = (metric: cloudwatch.IMetric, low: number, high: number, burst: number) =>
      scaling.scaleOnMetric('Backlog', {
        metric,
        adjustmentType: appscaling.AdjustmentType.CHANGE_IN_CAPACITY,
        scalingSteps: [
          { upper: low, change: -1 },
          { lower: high, change: +1 },
          { lower: burst, change: +3 },
        ],
        cooldown: Duration.minutes(2),
        evaluationPeriods: 2,
      });
    switch (name) {
      case 'sender':
        return steps(
          new cloudwatch.MathExpression({
            expression: 'MAX([sms, wa])',
            usingMetrics: { sms: age(q.sendSms.queue), wa: age(q.sendWhatsapp.queue) },
            period: Duration.minutes(1),
            label: 'Oldest send job (s)',
          }),
          10,
          30,
          120,
        );
      case 'dlr-processor':
        return steps(age(q.dlrInbound.queue), 10, 30, 120);
      case 'file-processor':
        return steps(depth(q.fileEvents.queue), 1, 5, 50);
      case 'report-builder':
        return steps(depth(q.reportJobs.queue), 1, 10, 100);
      case 'dlr-receiver':
        return scaling.scaleOnRequestCount('Requests', {
          requestsPerTarget: 30_000, // per minute
          targetGroup: this.targetGroups['dlr-receiver'],
        });
      case 'campaign-api':
      case 'callback-sender':
        return scaling.scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });
      default:
        return undefined; // sftp-poller and campaign-pacer: fixed counts
    }
  }
}
