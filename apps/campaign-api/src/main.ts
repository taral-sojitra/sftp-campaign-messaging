import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLocal } from '@scm/config';
import { runService } from '@scm/runtime';
import { buildApi } from './server';

/** Campaign API and UI: an HTTP service behind the ALB, for client users. */
await runService('campaign-api', async (ctx) => {
  // The bundle carries the UI next to main.mjs; in development it is built to ui-dist.
  const here = dirname(fileURLToPath(import.meta.url));
  const uiDir = [ctx.env.UI_DIR, join(here, 'ui'), join(here, '..', 'ui-dist')].find(
    (p): p is string => !!p && existsSync(join(p, 'index.html')),
  );
  const app = buildApi({
    db: ctx.db,
    redis: ctx.redis,
    accounts: ctx.accounts,
    sessionKey: () => ctx.secrets.get(ctx.env.API_SESSION_KEY_SECRET_ARN),
    secureCookies: !isLocal(ctx.env),
    maxBadLogins: ctx.env.LOGIN_MAX_BAD,
    ...(uiDir ? { uiDir } : {}),
    log: ctx.log,
  });
  if (!uiDir) ctx.log.warn('UI not built: serving the API only');
  const port = ctx.env.API_PORT ?? (isLocal(ctx.env) ? 8092 : 8080);
  await app.listen({ port, host: '0.0.0.0' });
  ctx.log.info({ port, ui: !!uiDir }, 'listening');
  await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
  await app.close();
});
