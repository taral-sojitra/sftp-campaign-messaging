import { SendEmailCommand, type SESv2Client } from '@aws-sdk/client-sesv2';
import type { Logger } from '@scm/observability';
import type { Redis } from './redis';

export interface Alert {
  /** Dedup key: the same key alerts at most once a day. */
  key: string;
  subject: string;
  body: string;
  /** Account contacts; ops addresses are always copied. */
  to?: string[];
}

export interface Alerter {
  /** Sends the alert unless one with the same key went out in the last 24 h. Never throws. */
  alertOnce(alert: Alert): Promise<boolean>;
}

/** Email alerts through SES, deduplicated with alerted:<key> in Redis. */
export class EmailAlerter implements Alerter {
  constructor(
    private readonly redis: Redis,
    private readonly ses: SESv2Client,
    private readonly from: string,
    private readonly ops: string[],
    private readonly log: Logger,
  ) {}

  async alertOnce(alert: Alert): Promise<boolean> {
    const dedup = `alerted:${alert.key}`;
    try {
      if ((await this.redis.set(dedup, '1', 'EX', 86_400, 'NX')) !== 'OK') return false;
      const to = [...new Set([...(alert.to ?? []), ...this.ops])];
      this.log.warn({ alert: alert.key, subject: alert.subject }, 'alert');
      if (!to.length) return true;
      await this.ses.send(
        new SendEmailCommand({
          FromEmailAddress: this.from,
          Destination: { ToAddresses: to },
          Content: {
            Simple: {
              Subject: { Data: alert.subject, Charset: 'UTF-8' },
              Body: { Text: { Data: alert.body, Charset: 'UTF-8' } },
            },
          },
        }),
      );
      return true;
    } catch (err) {
      // Let the next attempt try again; an alert must never break the work that raised it.
      await this.redis.del(dedup).catch(() => {});
      this.log.error({ err, alert: alert.key }, 'alert failed');
      return false;
    }
  }
}
