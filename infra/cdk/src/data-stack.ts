import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as rds from 'aws-cdk-lib/aws-rds';
import { acknowledge } from './nag';
import type { Construct } from 'constructs';
import { type EnvConfig, names } from './config';
import type { NetworkStack } from './network-stack';

export interface DataProps extends StackProps {
  cfg: EnvConfig;
  network: NetworkStack;
}

/**
 * PostgreSQL 16 (campaigns, chunks, the daily-partitioned messages table) and Valkey (locks,
 * token buckets, campaign states, live counters).
 */
export class DataStack extends Stack {
  readonly db: rds.DatabaseInstance;
  /** { username, password, host, port, dbname }: what PG_SECRET_ARN points at. */
  readonly dbSecret: rds.DatabaseSecret;
  /** rediss://<primary endpoint>:6379 (TLS). */
  readonly redisUrl: string;
  /** The Valkey replication group id, for metrics. */
  readonly cacheId: string;

  constructor(scope: Construct, id: string, props: DataProps) {
    super(scope, id, props);
    const { cfg, network } = props;
    const n = names(cfg);
    const private_ = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };

    this.dbSecret = new rds.DatabaseSecret(this, 'DbSecret', {
      username: 'scm',
      secretName: `${n.secretPrefix}/postgres`,
    });
    const params = new rds.ParameterGroup(this, 'DbParams', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      description: 'SFTP campaign PostgreSQL 16',
      parameters: {
        'rds.force_ssl': '1',
        // An idle transaction holds back vacuum on the busy messages partition.
        idle_in_transaction_session_timeout: '300000',
        log_min_duration_statement: '2000',
        log_autovacuum_min_duration: '10000',
      },
    });
    this.db = new rds.DatabaseInstance(this, 'Db', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: new ec2.InstanceType(cfg.db.instanceType),
      credentials: rds.Credentials.fromSecret(this.dbSecret),
      databaseName: 'sftp_campaign',
      vpc: network.vpc,
      vpcSubnets: private_,
      securityGroups: [network.db],
      multiAz: cfg.db.multiAz,
      storageType: rds.StorageType.GP3,
      allocatedStorage: cfg.db.storageGiB,
      maxAllocatedStorage: cfg.db.maxStorageGiB,
      storageEncrypted: true,
      parameterGroup: params,
      backupRetention: Duration.days(cfg.db.backupDays),
      deletionProtection: cfg.db.deletionProtection,
      removalPolicy: cfg.db.deletionProtection ? RemovalPolicy.SNAPSHOT : RemovalPolicy.DESTROY,
      enablePerformanceInsights: true,
      monitoringInterval: Duration.seconds(60),
      cloudwatchLogsExports: ['postgresql'],
      autoMinorVersionUpgrade: true,
      preferredMaintenanceWindow: 'sun:20:30-sun:21:30', // 02:00–03:00 IST Monday, nothing sends
      preferredBackupWindow: '19:00-20:00', // 00:30–01:30 IST
    });

    // Cluster mode off: the Lua token bucket and MULTI blocks touch keys that would sit in
    // different slots in cluster mode (and in ElastiCache Serverless).
    const subnets = new elasticache.CfnSubnetGroup(this, 'CacheSubnets', {
      description: 'SFTP campaign Valkey',
      subnetIds: network.vpc.selectSubnets(private_).subnetIds,
    });
    const cacheParams = new elasticache.CfnParameterGroup(this, 'CacheParams', {
      cacheParameterGroupFamily: 'valkey8',
      description: 'noeviction: locks and campaign states must never be evicted',
      properties: { 'maxmemory-policy': 'noeviction' },
    });
    const failover = cfg.cache.nodes > 1;
    const cache = new elasticache.CfnReplicationGroup(this, 'Cache', {
      replicationGroupDescription: `SFTP campaign ${cfg.name}`,
      engine: 'valkey',
      engineVersion: '8.0',
      cacheNodeType: cfg.cache.nodeType,
      numCacheClusters: cfg.cache.nodes,
      automaticFailoverEnabled: failover,
      multiAzEnabled: failover,
      cacheSubnetGroupName: subnets.ref,
      cacheParameterGroupName: cacheParams.ref,
      securityGroupIds: [network.cache.securityGroupId],
      transitEncryptionEnabled: true,
      atRestEncryptionEnabled: true,
      port: 6379,
      snapshotRetentionLimit: 1,
      preferredMaintenanceWindow: 'sun:20:30-sun:21:30',
    });
    this.cacheId = cache.ref;
    this.redisUrl = `rediss://${cache.attrPrimaryEndPointAddress}:${cache.attrPrimaryEndPointPort}`;

    acknowledge(this.dbSecret, [
      {
        id: 'AwsSolutions-SMG4',
        reason:
          'Services cache the secret for 15 minutes and keep pooled connections; rotation needs a coordinated restart, done by hand.',
      },
    ]);
    acknowledge(this.db, [
      {
        id: 'AwsSolutions-IAM4',
        reason:
          'Enhanced Monitoring uses the AWS-managed AmazonRDSEnhancedMonitoringRole policy, as RDS requires.',
      },
      {
        id: 'AwsSolutions-RDS11',
        reason: 'The default port; access is limited to the tasks security group.',
      },
      {
        id: 'AwsSolutions-RDS3',
        reason: 'Staging runs single-AZ to save cost; production sets multiAz in the environment settings.',
      },
      {
        id: 'AwsSolutions-RDS10',
        reason: 'Staging allows deletion; production sets deletionProtection in the environment settings.',
      },
    ]);
    acknowledge(cache, [
      {
        id: 'AwsSolutions-AEC3',
        reason: 'Staging runs one node; production uses two with automatic failover.',
      },
      {
        id: 'AwsSolutions-AEC4',
        reason: 'Cluster mode is off on purpose (multi-key Lua scripts); see the comment above.',
      },
      {
        id: 'AwsSolutions-AEC5',
        reason: 'The default port; access is limited to the tasks security group.',
      },
      {
        id: 'AwsSolutions-AEC6',
        reason:
          'TLS in transit and the tasks-only security group; no AUTH token, to keep one connection string.',
      },
    ]);
  }
}
