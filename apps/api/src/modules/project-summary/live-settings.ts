import { Logger } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { z } from 'zod';

/** ADR 0013 defaults, used when a setting is missing or invalid (warning logged). */
export const DEFAULT_STALE_AFTER_SECONDS = 300;
export const DEFAULT_OFFLINE_AFTER_SECONDS = 86_400;
const DEFAULT_POLL_INTERVAL_SECONDS = 60;

export interface LiveSettings {
  staleAfterSeconds: number;
  offlineAfterSeconds: number;
  /** poll.interval_seconds: the stale rule never goes below twice the type's poll interval (ADR 0006). */
  pollIntervalSeconds: number;
  /** Parameter categories (telemetry.parameter.category) an admin marked as energy; empty = none (Q60). */
  energyParameterCategories: string[];
  /**
   * privacy.location_withheld_category_ids. null = missing or invalid: positions are not returned
   * at all (fail closed, like the worker, Q55).
   */
  withheldCategoryIds: string[] | null;
}

const KEYS = [
  'display.stale_after_seconds',
  'display.offline_after_seconds',
  'poll.interval_seconds',
  'display.energy_parameter_category',
  'privacy.location_withheld_category_ids',
] as const;

const logger = new Logger('LiveSettings');

function positiveNumber(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

const categoriesSchema = z.union([
  z
    .string()
    .min(1)
    .max(100)
    .transform((s) => [s]),
  z.array(z.string().min(1).max(100)).max(50),
]);
const withheldSchema = z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(1_000);

/**
 * Reads the settings the live endpoints need, once per request (a few rows; no cache, so a privacy
 * change applies at once). Never throws for bad values: it falls back as described on each field.
 */
export async function loadLiveSettings(db: Database): Promise<LiveSettings> {
  const rows = await db
    .selectFrom('core.setting')
    .select(['key', 'value'])
    .where('key', 'in', [...KEYS])
    .execute();
  const byKey = new Map(rows.map((r) => [r.key, r.value]));

  let stale = positiveNumber(byKey.get('display.stale_after_seconds'));
  let offline = positiveNumber(byKey.get('display.offline_after_seconds'));
  if (stale === undefined) {
    if (byKey.has('display.stale_after_seconds')) {
      logger.warn('display.stale_after_seconds is not a positive number; using 300');
    }
    stale = DEFAULT_STALE_AFTER_SECONDS;
  }
  // The offline setting is added by the ADR 0013 migration; until then the default applies silently.
  if (offline === undefined && byKey.has('display.offline_after_seconds')) {
    logger.warn('display.offline_after_seconds is not a positive number; using 86400');
  }
  if (offline === undefined || offline <= stale) {
    if (offline !== undefined) {
      logger.warn(
        'display.offline_after_seconds must be greater than the stale value; using defaults',
      );
      stale = DEFAULT_STALE_AFTER_SECONDS;
    }
    offline = DEFAULT_OFFLINE_AFTER_SECONDS;
  }

  const categories = categoriesSchema.safeParse(byKey.get('display.energy_parameter_category'));
  const withheld = withheldSchema.safeParse(byKey.get('privacy.location_withheld_category_ids'));
  if (!withheld.success) {
    logger.warn(
      'privacy.location_withheld_category_ids is missing or invalid: no positions are returned',
    );
  }
  return {
    staleAfterSeconds: stale,
    offlineAfterSeconds: offline,
    pollIntervalSeconds:
      positiveNumber(byKey.get('poll.interval_seconds')) ?? DEFAULT_POLL_INTERVAL_SECONDS,
    energyParameterCategories: categories.success ? categories.data : [],
    withheldCategoryIds: withheld.success ? withheld.data : null,
  };
}
