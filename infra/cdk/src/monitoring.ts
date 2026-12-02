import { QUEUES } from '@scm/config';
import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { Construct } from 'constructs';
import { type EnvConfig, names } from './config';
import type { DataStack } from './data-stack';
import type { FoundationStack } from './foundation-stack';

export interface MonitoringProps {
  cfg: EnvConfig;
  foundation: FoundationStack;
  data: DataStack;
  loadBalancer: elbv2.ApplicationLoadBalancer;
  targetGroups: Record<'dlr-receiver' | 'campaign-api', elbv2.ApplicationTargetGroup>;
}

const NAMESPACE = 'SftpCampaign';
/** Seconds a queue's oldest message may wait before ops hear about it (LLD: 300). */
const MAX_AGE: Record<string, number> = { reportJobs: 1800, fileEvents: 900, splitJobs: 900 };

/**
 * The ops alarms from the LLD that CloudWatch can judge (client-facing alerts, such as a
 * late file or a campaign that won't finish by 9 PM, are emailed by the services), and one
 * dashboard per environment.
 */
export class Monitoring extends Construct {
  readonly alarms: cloudwatch.Alarm[] = [];

  constructor(scope: Construct, id: string, props: MonitoringProps) {
    super(scope, id);
    const { cfg, foundation: f, data } = props;
    const n = names(cfg);
    const notify = new actions.SnsAction(f.opsTopic);
    const app = (metricName: string, service: string, statistic = 'Sum', period = Duration.minutes(5)) =>
      new cloudwatch.Metric({
        namespace: NAMESPACE,
        metricName,
        dimensionsMap: { service, env: cfg.name },
        statistic,
        period,
      });
    const alarm = (id: string, description: string, props: Omit<cloudwatch.AlarmProps, 'alarmName'>) => {
      const a = new cloudwatch.Alarm(this, id, {
        alarmName: `${n.prefix} ${description}`,
        alarmDescription: description,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        ...props,
      });
      a.addAlarmAction(notify);
      a.addOkAction(notify);
      this.alarms.push(a);
      return a;
    };

    // Queues: anything in a DLQ, and work waiting too long.
    for (const [key, { queue, dlq }] of Object.entries(f.queues)) {
      const name = `${n.queuePrefix}${QUEUES[key as keyof typeof QUEUES].name}`;
      alarm(`${key}Dlq`, `${name} has messages in its DLQ`, {
        metric: dlq.metricApproximateNumberOfMessagesVisible({
          period: Duration.minutes(5),
          statistic: 'Maximum',
        }),
        threshold: 0,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
      });
      alarm(`${key}Age`, `${name} backlog`, {
        metric: queue.metricApproximateAgeOfOldestMessage({
          period: Duration.minutes(5),
          statistic: 'Maximum',
        }),
        threshold: MAX_AGE[key] ?? 300,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 2,
      });
    }

    // Kaleyra failing more than 5% of sends for 5 minutes.
    alarm('KaleyraErrors', 'Kaleyra failing over 5% of sends', {
      metric: new cloudwatch.MathExpression({
        expression: 'IF(sent > 0, 100 * failed / sent, 0)',
        usingMetrics: { failed: app('SendFailures', 'sender'), sent: app('MessagesSent', 'sender') },
        period: Duration.minutes(5),
        label: 'Failed sends (%)',
      }),
      threshold: 5,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });
    // DLRs that match no message: over 0.1% in an hour.
    alarm('UnmatchedDlrs', 'Unmatched DLRs over 0.1%', {
      metric: new cloudwatch.MathExpression({
        expression: 'IF(applied > 0, 100 * orphans / applied, 0)',
        usingMetrics: {
          orphans: app('DlrOrphans', 'dlr-processor', 'Sum', Duration.hours(1)),
          applied: app('DlrApplied', 'dlr-processor', 'Sum', Duration.hours(1)),
        },
        period: Duration.hours(1),
        label: 'Unmatched DLRs (%)',
      }),
      threshold: 0.1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });
    // A client's dlr_url kept failing until the callback gave up (flag 16; replayable).
    alarm('CallbacksGivenUp', 'Client callbacks given up', {
      metric: app('CallbacksFailed', 'callback-sender', 'Sum', Duration.minutes(15)),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });

    // A report still unwritten 15 minutes after it was due (23:45 IST for most). Missing
    // data means the Report Builder isn't running, which is itself the problem.
    alarm('ReportsOverdue', 'Reports overdue', {
      // The sweep runs every 5 minutes, so a 15-minute period always holds a value.
      metric: app('ReportsOverdue', 'report-builder', 'Maximum', Duration.minutes(15)),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });

    // Load balancer: errors from the DLR Receiver or the API, and targets down.
    for (const [name, tg] of Object.entries(props.targetGroups)) {
      alarm(`${name}5xx`, `${name} 5xx over 1%`, {
        metric: new cloudwatch.MathExpression({
          expression: 'IF(requests > 0, 100 * errors / requests, 0)',
          usingMetrics: {
            errors: tg.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, {
              period: Duration.minutes(5),
            }),
            requests: tg.metrics.requestCount({ period: Duration.minutes(5) }),
          },
          period: Duration.minutes(5),
        }),
        threshold: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 2,
      });
      alarm(`${name}Unhealthy`, `${name} has unhealthy targets`, {
        metric: tg.metrics.unhealthyHostCount({ period: Duration.minutes(1), statistic: 'Maximum' }),
        threshold: 0,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 3,
      });
    }

    // PostgreSQL: CPU above 70% for 15 minutes, and storage running out.
    alarm('DbCpu', 'PostgreSQL CPU above 70% for 15 min', {
      metric: data.db.metricCPUUtilization({ period: Duration.minutes(5) }),
      threshold: 70,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
    });
    alarm('DbStorage', 'PostgreSQL free storage below 10%', {
      metric: data.db.metricFreeStorageSpace({ period: Duration.minutes(5), statistic: 'Minimum' }),
      threshold: cfg.db.storageGiB * 0.1 * 1024 ** 3,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });
    // Valkey never evicts (noeviction), so a full cache means failed writes: warn early.
    const cache = (metricName: string) =>
      new cloudwatch.Metric({
        namespace: 'AWS/ElastiCache',
        metricName,
        // The first node (<group>-001) starts as primary; replicas hold the same data.
        dimensionsMap: { CacheClusterId: `${data.cacheId}-001` },
        statistic: 'Maximum',
        period: Duration.minutes(5),
      });
    alarm('CacheMemory', 'Valkey memory above 75%', {
      metric: cache('DatabaseMemoryUsagePercentage'),
      threshold: 75,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 2,
    });

    const q = f.queues;
    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: n.prefix,
      defaultInterval: Duration.hours(12),
      widgets: [
        [
          new cloudwatch.GraphWidget({
            title: 'Sends and failures (per minute)',
            left: [
              app('MessagesSent', 'sender', 'Sum', Duration.minutes(1)),
              app('SendFailures', 'sender', 'Sum', Duration.minutes(1)),
            ],
            width: 8,
          }),
          new cloudwatch.GraphWidget({
            title: 'DLRs applied and unmatched',
            left: [
              app('DlrApplied', 'dlr-processor', 'Sum', Duration.minutes(1)),
              app('DlrOrphans', 'dlr-processor', 'Sum', Duration.minutes(1)),
            ],
            width: 8,
          }),
          new cloudwatch.GraphWidget({
            title: 'Client callbacks',
            left: [
              app('CallbacksSent', 'callback-sender', 'Sum', Duration.minutes(1)),
              app('CallbacksFailed', 'callback-sender', 'Sum', Duration.minutes(1)),
            ],
            width: 8,
          }),
        ],
        [
          new cloudwatch.GraphWidget({
            title: 'Oldest message per queue (s)',
            left: Object.values(q).map(({ queue }) =>
              queue.metricApproximateAgeOfOldestMessage({
                period: Duration.minutes(1),
                statistic: 'Maximum',
              }),
            ),
            width: 12,
          }),
          new cloudwatch.GraphWidget({
            title: 'Load balancer requests and 5xx',
            left: [props.loadBalancer.metrics.requestCount({ period: Duration.minutes(1) })],
            right: [
              props.loadBalancer.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, {
                period: Duration.minutes(1),
              }),
            ],
            width: 12,
          }),
        ],
        [
          new cloudwatch.GraphWidget({
            title: 'PostgreSQL CPU and connections',
            left: [data.db.metricCPUUtilization({ period: Duration.minutes(1) })],
            right: [data.db.metricDatabaseConnections({ period: Duration.minutes(1) })],
            width: 12,
          }),
          new cloudwatch.GraphWidget({
            title: 'Valkey memory and CPU (%)',
            left: [cache('DatabaseMemoryUsagePercentage'), cache('EngineCPUUtilization')],
            width: 12,
          }),
        ],
      ],
    });
  }
}
