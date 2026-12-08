import type { CatalogueSettings } from '@nexus/connectors-core';
import type { Database } from '@nexus/db';
import {
  LINKING_SETTING_KEYS,
  SITE_CATALOGUE_SETTING_KEYS,
  parseLinkingSettings,
  parseSiteCatalogueSettings,
} from '@nexus/shared';
import { z } from 'zod';

/** `core.setting` keys the catalogue sync reads (docs/06 seed data). Never constants in code. */
const schema = z.object({
  'catalogue.retire_after_misses': z.number().int().min(1),
  'catalogue.retire_max_fraction': z.number().min(0).max(1),
});

/** Interval bounds (M2): 5 minutes to 24 hours. Anything else falls back to the default. */
const intervalSchema = z.number().int().min(5).max(1440);
export const DEFAULT_INTERVAL_MINUTES = 60;

export interface LoadedCatalogueSettings {
  intervalMs: number;
  retire: CatalogueSettings;
}

/**
 * Reads the settings fresh at each run, so an admin change applies to the next sync. A missing or
 * invalid value throws: the sync then fails closed (it does not retire anything on a guess).
 *
 * The site settings (`catalogue.sites_enabled`, `catalogue.retire_max_sites_per_run`, D21-06) never throw: an invalid
 * value falls back to the fail-closed default (no site list call; at most 1 site retired) and its key is reported.
 */
export async function loadCatalogueSettings(
  db: Database,
  onInvalidInterval?: (configured: unknown) => void,
  /** Called with the `linking.*` keys whose stored value is invalid (the safe default is used instead). */
  onInvalidLinking?: (keys: string[]) => void,
  /** Called with the site setting keys whose stored value is invalid (the safe default is used instead). */
  onInvalidSites?: (keys: string[]) => void,
): Promise<LoadedCatalogueSettings> {
  const rows = await db
    .selectFrom('core.setting')
    .select(['key', 'value'])
    .where('key', 'in', [
      ...Object.keys(schema.shape),
      'catalogue.interval_minutes',
      ...LINKING_SETTING_KEYS,
      ...SITE_CATALOGUE_SETTING_KEYS,
    ])
    .execute();
  const values = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  // linking.*: a missing or invalid value falls back to the safe default (suggest, no creation) and never throws.
  const linking = parseLinkingSettings(values);
  if (linking.invalid.length > 0) onInvalidLinking?.(linking.invalid);
  // Site settings: the same, failing closed (an invalid catalogue.sites_enabled reads as false: no call).
  const sites = parseSiteCatalogueSettings(values);
  if (sites.invalid.length > 0) onInvalidSites?.(sites.invalid);
  const parsed = schema.safeParse(values);
  const interval = intervalSchema.safeParse(values['catalogue.interval_minutes']);
  if (!interval.success) onInvalidInterval?.(values['catalogue.interval_minutes']);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid catalogue settings in core.setting: ${problems.join('; ')}`);
  }
  return {
    intervalMs: (interval.success ? interval.data : DEFAULT_INTERVAL_MINUTES) * 60_000,
    retire: {
      retireAfterMisses: parsed.data['catalogue.retire_after_misses'],
      retireMaxFraction: parsed.data['catalogue.retire_max_fraction'],
      linking: linking.settings,
      sites: sites.settings,
    },
  };
}
