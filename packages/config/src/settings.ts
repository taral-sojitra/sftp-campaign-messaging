import { GetParameterCommand, ParameterNotFound, type SSMClient } from '@aws-sdk/client-ssm';
import { DEFAULT_WINDOW, configureWindow } from '@scm/core';
import { z } from 'zod';

/** Global settings, kept as one JSON parameter in SSM Parameter Store. */
export const SettingsSchema = z.object({
  window: z
    .object({
      sendStart: z.string(),
      sendEnd: z.string(),
      pickupCutoff: z.string(),
      claimDeadline: z.string(),
      reportTime: z.string(),
    })
    .default(DEFAULT_WINDOW),
  sendRetries: z
    .object({ backoffMs: z.array(z.number().int().positive()) })
    .default({ backoffMs: [1000, 4000, 16000] }),
  callbackRetries: z
    .object({ delaySeconds: z.array(z.number().int().positive().max(900)) })
    .default({ delaySeconds: [60, 300, 900] }),
  chunk: z
    .object({ secondsOfTraffic: z.number().positive(), min: z.number().int(), max: z.number().int() })
    .default({ secondsOfTraffic: 30, min: 50, max: 500 }),
  retentionMonths: z.number().int().positive().default(6),
  /** Most columns an MDN may have; more is rejected as F009. */
  mdnMaxColumns: z
    .object({ sms: z.number().int().positive(), whatsapp: z.number().int().positive() })
    .default({ sms: 12, whatsapp: 134 }),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = SettingsSchema.parse({});

/** Loads settings and applies the send window to the clock. A missing parameter means defaults. */
export async function loadSettings(ssm: SSMClient, name: string): Promise<Settings> {
  let raw: unknown = {};
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: name }));
    raw = JSON.parse(res.Parameter?.Value ?? '{}');
  } catch (err) {
    if (!(err instanceof ParameterNotFound)) throw err;
  }
  const settings = SettingsSchema.parse(raw);
  configureWindow(settings.window);
  return settings;
}

/** Chunk size for an account: TPS x 30 s, kept between 50 and 500. */
export function chunkSize(tps: number, settings: Settings = DEFAULT_SETTINGS): number {
  const { secondsOfTraffic, min, max } = settings.chunk;
  return Math.min(max, Math.max(min, Math.round(tps * secondsOfTraffic)));
}
