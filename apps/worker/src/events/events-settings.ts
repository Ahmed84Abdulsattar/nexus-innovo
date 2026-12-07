import type { Database } from '@nexus/db';
import { EVENTS_SETTING_KEYS, parseEventsSettings, type EventsSettings } from '@nexus/shared';

/**
 * The `events.*` settings (ADR 0015 section 2, migration 0015), read fresh at every tick and parsed by
 * `parseEventsSettings` (`@nexus/shared`): a bad number falls back to its default, a bad or missing `events.enabled`
 * means off. `onInvalid` gets the key NAMES only (never the stored value).
 */
export async function loadEventsSettings(
  db: Database,
  onInvalid?: (keys: readonly string[]) => void,
): Promise<EventsSettings> {
  const rows = await db
    .selectFrom('core.setting')
    .select(['key', 'value'])
    .where('key', 'in', [...EVENTS_SETTING_KEYS])
    .execute();
  const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const r of rows) values[r.key] = r.value;
  const { settings, invalid } = parseEventsSettings(values);
  if (invalid.length > 0) onInvalid?.(invalid);
  return settings;
}

/**
 * May the events job call the source at all (ADR 0015 section 2; D21-03d security review L4)? Fixtures never reach
 * DATOMS, and prod reads events when `events.enabled` is true. Outside prod a LIVE worker reads events only when its
 * environment also has `DATOMS_EVENTS_NONPROD=true`: an opt-in that does not depend on database values (a prod dump
 * restored into dev keeps `events.enabled = true`). The events list has no id mode, so `poll.subset_external_ids`
 * cannot limit it.
 */
export function eventsCallsAllowed(
  appEnv: 'local' | 'dev' | 'prod',
  mode: 'live' | 'fixtures',
  eventsNonProd: boolean,
): boolean {
  return mode === 'fixtures' || appEnv === 'prod' || eventsNonProd;
}
