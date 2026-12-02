import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { type EnvConfig, names } from './config';
import { acknowledge } from './nag';

export interface GithubDeployProps extends StackProps {
  cfg: EnvConfig;
  repo: string;
  createOidcProvider: boolean;
}

/**
 * The role GitHub Actions assumes (OIDC, no stored keys) to deploy this environment. It can
 * only assume the CDK bootstrap roles, which do the actual work, and only from a workflow job
 * that runs in the GitHub environment of the same name (where approvals for prod live).
 */
export class GithubDeployStack extends Stack {
  constructor(scope: Construct, id: string, props: GithubDeployProps) {
    super(scope, id, props);
    const { cfg } = props;
    const host = 'token.actions.githubusercontent.com';
    const providerArn = props.createOidcProvider
      ? new iam.OidcProviderNative(this, 'GitHub', {
          url: `https://${host}`,
          clientIds: ['sts.amazonaws.com'],
        }).oidcProviderArn
      : `arn:${this.partition}:iam::${this.account}:oidc-provider/${host}`;
    const role = new iam.Role(this, 'Deploy', {
      roleName: `${names(cfg).prefix}-github-deploy`,
      maxSessionDuration: Duration.hours(2),
      assumedBy: new iam.WebIdentityPrincipal(providerArn, {
        StringEquals: {
          [`${host}:aud`]: 'sts.amazonaws.com',
          [`${host}:sub`]: `repo:${props.repo}:environment:${cfg.name}`,
        },
      }),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [
          `arn:${this.partition}:iam::${this.account}:role/cdk-hnb659fds-*-${this.account}-${this.region}`,
        ],
      }),
    );
    acknowledge(role, [
      {
        id: 'AwsSolutions-IAM5',
        reason:
          "Only this account's CDK bootstrap roles (deploy, file and image publishing, lookup), which do the work.",
      },
    ]);
    new CfnOutput(this, 'RoleArn', {
      value: role.roleArn,
      description: `Set as the GitHub environment "${cfg.name}" variable DEPLOY_ROLE_ARN`,
    });
  }
}
