import { runService } from '@scm/runtime';
import { buildServer } from './server';

/** DLR Receiver: an HTTP service behind the ALB; Kaleyra's callback profiles point here. */
await runService('dlr-receiver', async (ctx) => {
  const app = buildServer({
    sender: ctx.sender,
    callbackKey: () => ctx.secrets.get(ctx.env.DLR_CALLBACK_KEY_SECRET_ARN),
    log: ctx.log,
  });
  await app.listen({ port: ctx.env.DLR_PORT, host: '0.0.0.0' });
  ctx.log.info({ port: ctx.env.DLR_PORT }, 'listening');
  await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
  await app.close(); // finishes requests in flight
});
