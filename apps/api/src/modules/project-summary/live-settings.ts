import { Logger } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { categoryIdListSchema } from '@nexus/shared';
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
  /**
   * privacy.location_reviewed_category_ids: the categories an admin has reviewed (Q71, "hide until reviewed"). Only
   * their positions are returned (and only when not withheld). null = missing or invalid: no positions at all.
   */
  reviewedCategoryIds: string[] | null;
}

const KEYS = [
  'display.stale_after_seconds',
  'display.offline_after_seconds',
  'poll.interval_seconds',
  'display.energy_parameter_category',
  'privacy.location_withheld_category_ids',
  'privacy.location_reviewed_category_ids',
] as const;

const logger = new Logger('LiveSettings');

/** Bounds of the numeric settings (L1): a value outside them is treated as invalid. */
export const STALE_BOUNDS = { min: 60, max: 2_592_000 } as const;
export const OFFLINE_MAX_SECONDS = 365 * 86_400;
export const POLL_BOUNDS = { min: 60, max: 86_400 } as const;

function boundedNumber(value: unknown, min: number, max: number): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return undefined;
  const r = Math.round(n);
  return r >= min && r <= max ? r : undefined;
}

/** What was last warned about, so a bad value is logged once per change, not once per request (L4). */
const warned = new Map<string, string>();
function warnOnce(key: string, signature: string, message: string): void {
  if (warned.get(key) === signature) return;
  warned.set(key, signature);
  logger.warn(message);
}
function clearWarning(key: string): void {
  warned.delete(key);
}

const categoriesSchema = z.union([
  z
    .string()
    .min(1)
    .max(100)
    .transform((s) => [s]),
  z.array(z.string().min(1).max(100)).max(50),
]);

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

  const rawStale = byKey.get('display.stale_after_seconds');
  const rawOffline = byKey.get('display.offline_after_seconds');
  let stale = boundedNumber(rawStale, STALE_BOUNDS.min, STALE_BOUNDS.max);
  let offline = boundedNumber(rawOffline, 1, OFFLINE_MAX_SECONDS);
  const staleBad = rawStale !== undefined && stale === undefined;
  // The offline setting is added by the ADR 0013 migration; until then the default applies silently.
  const offlineBad = rawOffline !== undefined && offline === undefined;
  stale ??= DEFAULT_STALE_AFTER_SECONDS;
  const orderBad = offline !== undefined && offline <= stale;
  if (staleBad || offlineBad || orderBad) {
    // One warning, and both fall back to the defaults, so offline stays greater than stale.
    warnOnce(
      'freshness',
      JSON.stringify([rawStale, rawOffline]),
      'display.stale_after_seconds (60 to 2592000) or display.offline_after_seconds (greater than stale, up to 365 days) is invalid; using 300 and 86400',
    );
    stale = DEFAULT_STALE_AFTER_SECONDS;
    offline = DEFAULT_OFFLINE_AFTER_SECONDS;
  } else {
    clearWarning('freshness');
    offline ??= Math.max(DEFAULT_OFFLINE_AFTER_SECONDS, stale + 1);
  }

  const categories = categoriesSchema.safeParse(byKey.get('display.energy_parameter_category'));
  const withheld = categoryIdListSchema.safeParse(
    byKey.get('privacy.location_withheld_category_ids'),
  );
  if (!withheld.success) {
    warnOnce(
      'withheld',
      JSON.stringify(byKey.get('privacy.location_withheld_category_ids') ?? null),
      'privacy.location_withheld_category_ids is missing or invalid: no positions are returned',
    );
  } else clearWarning('withheld');
  const reviewed = categoryIdListSchema.safeParse(
    byKey.get('privacy.location_reviewed_category_ids'),
  );
  if (!reviewed.success) {
    warnOnce(
      'reviewed',
      JSON.stringify(byKey.get('privacy.location_reviewed_category_ids') ?? null),
      'privacy.location_reviewed_category_ids is missing or invalid: no positions are returned',
    );
  } else clearWarning('reviewed');
  const rawPoll = byKey.get('poll.interval_seconds');
  const poll = boundedNumber(rawPoll, POLL_BOUNDS.min, POLL_BOUNDS.max);
  if (rawPoll !== undefined && poll === undefined) {
    warnOnce(
      'poll',
      JSON.stringify(rawPoll),
      'poll.interval_seconds is invalid (60 to 86400); using 60',
    );
  } else clearWarning('poll');
  return {
    staleAfterSeconds: stale,
    offlineAfterSeconds: offline,
    pollIntervalSeconds: poll ?? DEFAULT_POLL_INTERVAL_SECONDS,
    energyParameterCategories: categories.success ? categories.data : [],
    withheldCategoryIds: withheld.success ? withheld.data : null,
    reviewedCategoryIds: reviewed.success ? reviewed.data : null,
  };
}
