import { type App, BootstraplessSynthesizer, Tags, Validations } from 'aws-cdk-lib';
import type * as ecs from 'aws-cdk-lib/aws-ecs';
import { AwsSolutionsChecks } from 'cdk-nag';
import type { EnvConfig } from './config';
import { DataStack } from './data-stack';
import { FoundationStack } from './foundation-stack';
import { GithubDeployStack } from './github-deploy-stack';
import { NetworkStack } from './network-stack';
import { ServicesStack } from './services-stack';

export interface AppOptions {
  /** Only the foundation, as a plain template for Floci. */
  floci?: boolean;
  /** Use this image instead of building the repository's Dockerfile (tests). */
  image?: ecs.ContainerImage;
}

/** Every stack of one environment: Scm-<env>-Foundation, -Network, -Data, -Services, -GithubDeploy. */
export function defineEnvironment(app: App, cfg: EnvConfig, opts: AppOptions = {}) {
  const env = { account: cfg.account, region: cfg.region };
  const id = (part: string) => `Scm-${cfg.name}-${part}`;

  const foundation = new FoundationStack(app, id('Foundation'), {
    env,
    cfg,
    description: `SFTP campaign ${cfg.name}: keys, file bucket, queues, settings, secrets, alarm topic`,
    ...(opts.floci ? { synthesizer: new BootstraplessSynthesizer() } : {}),
  });
  Tags.of(app).add('project', 'sftp-campaign');
  Tags.of(app).add('environment', cfg.name);
  if (opts.floci) return { foundation };

  const network = new NetworkStack(app, id('Network'), {
    env,
    cfg,
    description: `SFTP campaign ${cfg.name}: VPC and security groups`,
  });
  const data = new DataStack(app, id('Data'), {
    env,
    cfg,
    network,
    description: `SFTP campaign ${cfg.name}: PostgreSQL and Valkey`,
  });
  const services = new ServicesStack(app, id('Services'), {
    env,
    cfg,
    foundation,
    network,
    data,
    ...(opts.image ? { image: opts.image } : {}),
    description: `SFTP campaign ${cfg.name}: ECS services, load balancer, alarms`,
  });
  const github = cfg.github
    ? new GithubDeployStack(app, id('GithubDeploy'), {
        env,
        cfg,
        repo: cfg.github.repo,
        createOidcProvider: cfg.github.createOidcProvider,
        description: `SFTP campaign ${cfg.name}: role GitHub Actions deploys with`,
      })
    : undefined;
  // AWS Solutions checks on every synth; a finding without a recorded reason fails it.
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
  return { foundation, network, data, services, github };
}
