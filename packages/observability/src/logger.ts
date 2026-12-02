import pino from 'pino';

export type Logger = pino.Logger;

/**
 * JSON logs to stdout (CloudWatch in AWS). Rules: log once per batch or chunk with counts,
 * and per message only on errors; one line per message would cost about $360 a month at
 * full volume. Mobile numbers show only their last 4 digits; message text, variables,
 * tokens and keys are never logged.
 */
export function createLogger(service: string, env: string, level = 'info'): Logger {
  return pino({
    level,
    base: { service, env },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: {
      paths: [
        '*.token',
        '*.apiKey',
        '*.api_key',
        '*.password',
        '*.payload',
        '*.vars',
        '*.message',
        'headers.authorization',
        'headers["x-api-key"]',
      ],
      censor: '[redacted]',
    },
  });
}

export function msisdnLast4(msisdn: string | number | bigint | null | undefined): string | undefined {
  if (msisdn === null || msisdn === undefined) return undefined;
  const s = String(msisdn);
  return s.length <= 4 ? s : `****${s.slice(-4)}`;
}
