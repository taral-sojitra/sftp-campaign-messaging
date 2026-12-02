import { CustomResource, Duration } from 'aws-cdk-lib';
import type * as ec2 from 'aws-cdk-lib/aws-ec2';
import type * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';
import { acknowledge } from './nag';
import { Construct } from 'constructs';

export interface MigrationsProps {
  cluster: ecs.ICluster;
  taskDefinition: ecs.FargateTaskDefinition;
  subnets: ec2.ISubnet[];
  securityGroup: ec2.ISecurityGroup;
}

// Runs the db-migrate task and returns its ARN. Lambda's Node runtime ships AWS SDK v3.
const ON_EVENT = `
const { ECSClient, RunTaskCommand } = require('@aws-sdk/client-ecs');
const ecs = new ECSClient({});
exports.handler = async (event) => {
  if (event.RequestType === 'Delete') return { PhysicalResourceId: event.PhysicalResourceId };
  const p = event.ResourceProperties;
  const res = await ecs.send(new RunTaskCommand({
    cluster: p.Cluster,
    taskDefinition: p.TaskDefinition,
    launchType: 'FARGATE',
    count: 1,
    networkConfiguration: { awsvpcConfiguration: { subnets: p.Subnets, securityGroups: [p.SecurityGroup], assignPublicIp: 'DISABLED' } },
    startedBy: 'cdk-db-migrate',
  }));
  const task = res.tasks && res.tasks[0];
  if (!task) throw new Error('db-migrate did not start: ' + JSON.stringify(res.failures));
  return { PhysicalResourceId: 'db-migrate', Data: { TaskArn: task.taskArn } };
};`;

// Done when the task stopped with exit code 0; any other exit fails the deploy (and
// CloudFormation rolls back, so services keep the old image).
const IS_COMPLETE = `
const { ECSClient, DescribeTasksCommand } = require('@aws-sdk/client-ecs');
const ecs = new ECSClient({});
exports.handler = async (event) => {
  if (event.RequestType === 'Delete') return { IsComplete: true };
  const { tasks } = await ecs.send(new DescribeTasksCommand({
    cluster: event.ResourceProperties.Cluster,
    tasks: [event.Data.TaskArn],
  }));
  const task = tasks && tasks[0];
  if (!task || task.lastStatus !== 'STOPPED') return { IsComplete: false };
  const exit = task.containers && task.containers[0] && task.containers[0].exitCode;
  if (exit !== 0) {
    throw new Error('db-migrate failed (exit ' + exit + ', ' + (task.stoppedReason || 'no reason') + '); see its CloudWatch logs');
  }
  return { IsComplete: true };
};`;

/**
 * Runs db-migrate as a one-off ECS task during each deploy and waits for it. Services depend
 * on it, so CloudFormation updates them only after the schema is up to date.
 */
export class Migrations extends Construct {
  readonly resource: CustomResource;

  constructor(scope: Construct, id: string, props: MigrationsProps) {
    super(scope, id);
    const fn = (name: string, code: string) =>
      new lambda.Function(this, name, {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: 'index.handler',
        code: lambda.Code.fromInline(code),
        timeout: Duration.seconds(30),
        logGroup: new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.ONE_MONTH }),
      });
    const onEvent = fn('Start', ON_EVENT);
    const isComplete = fn('Check', IS_COMPLETE);

    const td = props.taskDefinition;
    onEvent.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:RunTask'],
        resources: [td.taskDefinitionArn],
        conditions: { ArnEquals: { 'ecs:cluster': props.cluster.clusterArn } },
      }),
    );
    onEvent.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: [td.taskRole.roleArn, td.obtainExecutionRole().roleArn],
      }),
    );
    isComplete.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:DescribeTasks'],
        resources: ['*'],
        conditions: { ArnEquals: { 'ecs:cluster': props.cluster.clusterArn } },
      }),
    );

    const provider = new cr.Provider(this, 'Provider', {
      onEventHandler: onEvent,
      isCompleteHandler: isComplete,
      queryInterval: Duration.seconds(15),
      totalTimeout: Duration.minutes(30),
    });
    this.resource = new CustomResource(this, 'Run', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::DbMigrate',
      properties: {
        Cluster: props.cluster.clusterArn,
        TaskDefinition: td.taskDefinitionArn,
        Subnets: props.subnets.map((s) => s.subnetId),
        // A new image makes a new task definition revision, so this reruns on every rollout.
        SecurityGroup: props.securityGroup.securityGroupId,
      },
    });

    acknowledge(this, [
      {
        id: 'AwsSolutions-IAM4',
        reason: 'Lambda basic execution role, as the custom resource provider sets it.',
      },
      {
        id: 'AwsSolutions-IAM5',
        reason: 'DescribeTasks has no task-level ARN before the task exists; it is limited to this cluster.',
      },
      { id: 'AwsSolutions-L1', reason: 'Provider framework functions follow the CDK release.' },
      {
        id: 'AwsSolutions-SF1',
        reason: "The provider framework's waiter; failures show in the custom resource and task logs.",
      },
      { id: 'AwsSolutions-SF2', reason: 'A short waiter state machine; X-Ray adds nothing here.' },
    ]);
  }
}
