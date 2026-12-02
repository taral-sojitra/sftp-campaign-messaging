import { existsSync, readFileSync } from 'node:fs';

/** The long-running services, one ECS service each. Names match apps/<name>. */
export const SERVICES = [
  'sftp-poller',
  'file-processor',
  'campaign-pacer',
  'sender',
  'dlr-receiver',
  'dlr-processor',
  'callback-sender',
  'report-builder',
  'campaign-api',
] as const;
export type ServiceName = (typeof SERVICES)[number];

/** Task size and count. day applies 08:45–21:15 IST, night the rest (scheduled scaling). */
export interface ServiceSize {
  /** Fargate CPU units: 256 = 0.25 vCPU. */
  cpu: number;
  memoryMiB: number;
  /** Task disk above the default 20 GiB, for services that stage files. */
  diskGiB?: number;
  /** Run on Fargate Spot: for work that is safe to retry when a task is reclaimed. */
  spot?: boolean;
  day: { min: number; max: number };
  night: { min: number; max: number };
}

/** Everything that differs between environments. Sizing is in code; account details come from env/<name>.json. */
export interface EnvConfig {
  /** staging or prod: names resources (sftp-campaign-<name>), queue prefix <name>-. */
  name: string;
  account: string;
  region: string;

  /** Use an existing VPC (where DocumentDB lives) instead of creating one. */
  vpc?: { id: string; availabilityZones: string[]; privateSubnetIds: string[]; publicSubnetIds: string[] };
  /** For a new VPC. */
  vpcCidr: string;
  natGateways: number;
  /** SQS, KMS and Secrets Manager endpoints, so that traffic stays off the NAT gateway. */
  interfaceEndpoints: boolean;

  db: {
    instanceType: string;
    multiAz: boolean;
    storageGiB: number;
    maxStorageGiB: number;
    backupDays: number;
    deletionProtection: boolean;
  };
  cache: { nodeType: string; nodes: number };

  /** The existing DocumentDB with the portal's user and org documents (read-only). */
  configDb: {
    /** Secret with { username, password, host, port }. */
    secretArn: string;
    name: string;
    /** Its security group: ingress on 27017 from the tasks is added when set. */
    securityGroupId?: string;
  };

  /** Public HTTPS for the DLR Receiver (/dlr/*) and the campaign UI. Without it, HTTP only (staging trials). */
  domain?: { name: string; certificateArn: string };
  waf: boolean;

  /** Alarm emails, and the address alerts and reports are sent from (verified in SES). */
  opsEmails: string[];
  alertFromEmail: string;
  kaleyraBaseUrl?: string;

  logRetentionDays: number;
  containerInsights: boolean;
  /** GitHub repository allowed to deploy through OIDC, e.g. owner/repo. */
  github?: { repo: string; createOidcProvider: boolean };

  services: Record<ServiceName, ServiceSize>;
}

const size = (
  cpu: number,
  memoryMiB: number,
  day: [number, number],
  night: [number, number],
  extra: Partial<ServiceSize> = {},
): ServiceSize => ({
  cpu,
  memoryMiB,
  day: { min: day[0], max: day[1] },
  night: { min: night[0], max: night[1] },
  ...extra,
});

/**
 * Production sizes from the LLD's deployment settings: starting values, to be tuned by the
 * staging load test. Report Builder keeps one task all day (Spot), so a report rewrite after
 * a resume doesn't wait for 23:30.
 */
const PROD_SERVICES: Record<ServiceName, ServiceSize> = {
  'sftp-poller': size(512, 1024, [2, 2], [1, 1]),
  'file-processor': size(1024, 2048, [1, 4], [1, 1], { diskGiB: 20, spot: true }),
  'campaign-pacer': size(256, 512, [2, 2], [2, 2]),
  sender: size(1024, 2048, [2, 8], [0, 0]),
  'dlr-receiver': size(512, 1024, [2, 4], [2, 2]),
  'dlr-processor': size(512, 1024, [2, 6], [1, 2]),
  'callback-sender': size(512, 1024, [2, 10], [1, 2]),
  'report-builder': size(1024, 2048, [1, 4], [1, 4], { diskGiB: 50, spot: true }),
  'campaign-api': size(512, 1024, [2, 4], [2, 2]),
};

/** Staging: one task each (two for the leader-elected Pacer), the same shapes. */
const STAGING_SERVICES: Record<ServiceName, ServiceSize> = Object.fromEntries(
  Object.entries(PROD_SERVICES).map(([name, s]) => [
    name,
    {
      ...s,
      day: { min: Math.min(s.day.min, 1), max: Math.min(s.day.max, 2) },
      night: { min: Math.min(s.night.min, 1), max: Math.min(s.night.max, 1) },
      spot: true,
    },
  ]),
) as Record<ServiceName, ServiceSize>;

type Defaults = Omit<EnvConfig, 'account' | 'configDb' | 'opsEmails' | 'alertFromEmail'>;

export const DEFAULTS: Record<string, Defaults> = {
  staging: {
    name: 'staging',
    region: 'ap-south-1',
    vpcCidr: '10.40.0.0/16',
    natGateways: 1,
    interfaceEndpoints: false,
    db: {
      instanceType: 't4g.medium',
      multiAz: false,
      storageGiB: 50,
      maxStorageGiB: 200,
      backupDays: 3,
      deletionProtection: false,
    },
    cache: { nodeType: 'cache.t4g.small', nodes: 1 },
    waf: false,
    logRetentionDays: 14,
    containerInsights: false,
    services: STAGING_SERVICES,
  },
  prod: {
    name: 'prod',
    region: 'ap-south-1',
    vpcCidr: '10.41.0.0/16',
    natGateways: 2,
    interfaceEndpoints: true,
    db: {
      instanceType: 'r7g.xlarge',
      multiAz: true,
      storageGiB: 200,
      maxStorageGiB: 2000,
      backupDays: 7,
      deletionProtection: true,
    },
    cache: { nodeType: 'cache.r7g.large', nodes: 2 },
    waf: true,
    logRetentionDays: 30,
    containerInsights: true,
    services: PROD_SERVICES,
  },
};

/** What env/<name>.json holds: account details and anything overriding the defaults. */
export type EnvFile = Partial<Omit<EnvConfig, 'services'>> &
  Pick<EnvConfig, 'account' | 'configDb' | 'opsEmails' | 'alertFromEmail'> & {
    services?: Partial<Record<ServiceName, Partial<ServiceSize>>>;
  };

export function buildConfig(name: string, file: EnvFile): EnvConfig {
  const base = DEFAULTS[name] ?? { ...DEFAULTS.staging!, name };
  const services = { ...base.services };
  for (const [svc, over] of Object.entries(file.services ?? {})) {
    services[svc as ServiceName] = { ...services[svc as ServiceName], ...over } as ServiceSize;
  }
  const cfg: EnvConfig = {
    ...base,
    ...file,
    db: { ...base.db, ...file.db },
    cache: { ...base.cache, ...file.cache },
    name,
    services,
  };
  validate(cfg);
  return cfg;
}

/** Reads env/<name>.json (or the given path) and merges it over the defaults. */
export function loadConfig(name: string, path = `env/${name}.json`): EnvConfig {
  if (!existsSync(path)) {
    throw new Error(
      `No settings for "${name}": copy infra/cdk/env/example.json to ${path} and fill in the account details`,
    );
  }
  return buildConfig(name, JSON.parse(readFileSync(path, 'utf8')) as EnvFile);
}

function validate(c: EnvConfig) {
  const problems: string[] = [];
  if (!/^[a-z][a-z0-9-]{1,15}$/.test(c.name)) problems.push('name: lower-case letters, digits and -');
  if (!/^\d{12}$/.test(c.account)) problems.push('account: the 12-digit AWS account id');
  if (!c.configDb?.secretArn?.startsWith('arn:'))
    problems.push('configDb.secretArn: the DocumentDB secret ARN');
  if (!c.alertFromEmail?.includes('@')) problems.push('alertFromEmail: an SES-verified address');
  if (c.vpc && c.vpc.privateSubnetIds.length < 2) problems.push('vpc.privateSubnetIds: at least 2 (two AZs)');
  if (c.domain && !c.domain.certificateArn.startsWith('arn:aws:acm:')) {
    problems.push('domain.certificateArn: an ACM certificate ARN in the same region');
  }
  for (const [svc, s] of Object.entries(c.services)) {
    if (s.day.min > s.day.max || s.night.min > s.night.max) problems.push(`services.${svc}: min above max`);
  }
  if (problems.length) throw new Error(`Invalid ${c.name} settings:\n  ${problems.join('\n  ')}`);
}

/** Naming shared by every stack. */
export const names = (c: EnvConfig) => ({
  prefix: `sftp-campaign-${c.name}`,
  queuePrefix: `${c.name}-`,
  kmsAlias: `alias/sftp-campaign-${c.name}`,
  settingsParam: `/sftp-campaign/${c.name}/settings`,
  /** Per-account secrets that ops create: sftp-campaign/<env>/<account>/{sftp-key,kaleyra-api-key,callback-token}. */
  secretPrefix: `sftp-campaign/${c.name}`,
});
