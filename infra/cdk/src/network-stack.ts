import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import type { EnvConfig } from './config';
import { acknowledge } from './nag';

export interface NetworkProps extends StackProps {
  cfg: EnvConfig;
}

/**
 * The VPC (new, or the existing one DocumentDB lives in) and the security groups. Tasks run
 * in private subnets; the NAT gateway is only for Kaleyra, client SFTP and client webhooks.
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.IVpc;
  /** Every ECS task. Only the ALB reaches them (port 8080). */
  readonly tasks: ec2.SecurityGroup;
  readonly alb: ec2.SecurityGroup;
  readonly db: ec2.SecurityGroup;
  readonly cache: ec2.SecurityGroup;
  private azNames: string[] = [];

  /** Two named AZs, so synth needs no AWS lookup. */
  override get availabilityZones(): string[] {
    return this.azNames;
  }

  constructor(scope: Construct, id: string, props: NetworkProps) {
    super(scope, id, props);
    const { cfg } = props;
    this.azNames = cfg.vpc?.availabilityZones ?? [`${cfg.region}a`, `${cfg.region}b`];

    if (cfg.vpc) {
      this.vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', {
        vpcId: cfg.vpc.id,
        availabilityZones: cfg.vpc.availabilityZones,
        privateSubnetIds: cfg.vpc.privateSubnetIds,
        publicSubnetIds: cfg.vpc.publicSubnetIds,
      });
      acknowledge(this.vpc, [
        {
          id: '@aws-cdk/aws-ec2:noSubnetRouteTableId',
          reason: 'Nothing here adds routes to the existing VPC; it keeps its own endpoints and NAT.',
        },
      ]);
    } else {
      const vpc = new ec2.Vpc(this, 'Vpc', {
        ipAddresses: ec2.IpAddresses.cidr(cfg.vpcCidr),
        availabilityZones: this.azNames,
        natGateways: cfg.natGateways,
        subnetConfiguration: [
          { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
          { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 20 },
        ],
      });
      // Rejected traffic only: enough to debug a security group, at little cost.
      vpc.addFlowLog('Rejected', {
        trafficType: ec2.FlowLogTrafficType.REJECT,
        destination: ec2.FlowLogDestination.toCloudWatchLogs(
          new logs.LogGroup(this, 'FlowLogs', {
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY,
          }),
        ),
      });
      acknowledge(vpc, [
        {
          id: 'CloudFormation-Validate::W3010',
          reason: 'Two named AZs on purpose, so that synth needs no AWS lookup.',
        },
      ]);
      this.vpc = vpc;
    }

    this.tasks = new ec2.SecurityGroup(this, 'Tasks', {
      vpc: this.vpc,
      description: 'SFTP campaign ECS tasks',
      allowAllOutbound: true,
    });
    this.alb = new ec2.SecurityGroup(this, 'Alb', {
      vpc: this.vpc,
      description: 'SFTP campaign load balancer: HTTPS from anywhere (Kaleyra DLRs, the campaign UI)',
      allowAllOutbound: false,
    });
    this.alb.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
    this.alb.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP, redirected to HTTPS');
    this.alb.addEgressRule(this.tasks, ec2.Port.tcp(8080), 'to the DLR Receiver and Campaign API');
    this.tasks.addIngressRule(this.alb, ec2.Port.tcp(8080), 'from the load balancer');
    acknowledge(this.alb, [
      {
        id: 'AwsSolutions-EC23',
        reason:
          'Public load balancer: Kaleyra posts DLRs and clients open the UI from anywhere; 80 and 443 only.',
      },
    ]);

    this.db = new ec2.SecurityGroup(this, 'Db', {
      vpc: this.vpc,
      description: 'SFTP campaign PostgreSQL',
      allowAllOutbound: false,
    });
    this.db.addIngressRule(this.tasks, ec2.Port.tcp(5432), 'from the tasks');
    this.cache = new ec2.SecurityGroup(this, 'Cache', {
      vpc: this.vpc,
      description: 'SFTP campaign Valkey',
      allowAllOutbound: false,
    });
    this.cache.addIngressRule(this.tasks, ec2.Port.tcp(6379), 'from the tasks');

    if (cfg.configDb.securityGroupId) {
      const docdb = ec2.SecurityGroup.fromSecurityGroupId(this, 'DocumentDb', cfg.configDb.securityGroupId, {
        mutable: true,
        allowAllOutbound: true,
      });
      docdb.addIngressRule(this.tasks, ec2.Port.tcp(27017), 'SFTP campaign tasks read account config');
    }

    // Endpoints only in a VPC made here: an existing VPC may already have them, and a second
    // endpoint with private DNS for the same service fails.
    if (!cfg.vpc) {
      // S3 through a gateway endpoint (free): raw files, reports and ECR image layers.
      this.vpc.addGatewayEndpoint('S3', { service: ec2.GatewayVpcEndpointAwsService.S3 });
    }
    if (!cfg.vpc && cfg.interfaceEndpoints) {
      const endpoints = new ec2.SecurityGroup(this, 'Endpoints', {
        vpc: this.vpc,
        description: 'SFTP campaign interface endpoints',
        allowAllOutbound: false,
      });
      endpoints.addIngressRule(this.tasks, ec2.Port.tcp(443), 'from the tasks');
      for (const [name, service] of [
        ['Sqs', ec2.InterfaceVpcEndpointAwsService.SQS],
        ['Kms', ec2.InterfaceVpcEndpointAwsService.KMS],
        ['Secrets', ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER],
      ] as const) {
        this.vpc.addInterfaceEndpoint(name, {
          service,
          securityGroups: [endpoints],
          subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
          privateDnsEnabled: true,
          open: false, // only the tasks, as above
        });
      }
    }
  }
}
