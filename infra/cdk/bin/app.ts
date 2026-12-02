import { App } from 'aws-cdk-lib';
import { defineEnvironment } from '../src/app';
import { loadConfig } from '../src/config';

/**
 *   cdk deploy --all -c env=staging              settings from env/staging.json
 *   cdk deploy --all -c env=prod -c config=…     another settings file
 *   cdk synth Scm-floci-Foundation -c env=floci -c target=floci
 *       only the foundation, as a plain template for Floci (pnpm floci deploys and checks it)
 */
const app = new App();
const name = String(app.node.tryGetContext('env') ?? 'staging');
defineEnvironment(app, loadConfig(name, app.node.tryGetContext('config') as string | undefined), {
  floci: app.node.tryGetContext('target') === 'floci',
});
