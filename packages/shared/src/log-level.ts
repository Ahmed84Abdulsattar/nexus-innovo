import { z } from 'zod';

/**
 * `LOG_LEVEL` of the api and the worker (docs/04). `info` is the lowest level on purpose: the alerts and the
 * health signals read info lines (`poll ok:`, `nexus.worker.heartbeat`, `nexus.api.requests`), so a level of
 * `warn` or `error` would look like "sync stopped" and hide the heartbeat. The level can only add detail.
 */
export const LOG_LEVELS = ['info', 'debug', 'verbose'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const LOG_LEVEL_HELP =
  'use info (default), debug or verbose. warn and error are refused: the alerts and health signals read info lines';

/** For an env schema: blank or unset is `info`; case and surrounding spaces do not matter. */
export const logLevelEnvSchema = z.preprocess((v) => {
  if (typeof v !== 'string') return v;
  const t = v.trim().toLowerCase();
  return t === '' ? undefined : t;
}, z.enum(LOG_LEVELS, LOG_LEVEL_HELP).default('info'));

/** The NestJS logger levels (`Logger.overrideLogger`) that a level switches on. */
export function nestLogLevels(
  level: LogLevel,
): ('fatal' | 'error' | 'warn' | 'log' | 'debug' | 'verbose')[] {
  if (level === 'verbose') return ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'];
  if (level === 'debug') return ['fatal', 'error', 'warn', 'log', 'debug'];
  return ['fatal', 'error', 'warn', 'log'];
}
