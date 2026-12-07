import { Logger } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  bellCategoriesSettingSchema,
  DEFAULT_BELL_CATEGORIES,
  parseEventsSettings,
} from '@nexus/shared';

/** The two `events.*` settings the API reads (deploy-only; migration 0015 and 0016). */
export interface EventsReadSettings {
  /** `events.unread_window_days`: the bell and `unread=true` count only events this recent (1 to 365, default 30). */
  unreadWindowDays: number;
  /** `events.bell_categories`: the categories the bell counts (Q88), exact stored values. */
  bellCategories: string[];
}

const logger = new Logger('EventsSettings');

/** What was last warned about, so a bad value is logged once per change, never per request. Key names only. */
const warned = new Map<string, string>();
function warnOnce(key: string, signature: string): void {
  if (warned.get(key) === signature) return;
  warned.set(key, signature);
  logger.warn(`${key} is missing or invalid; using the default`);
}

/**
 * Reads the settings on every request (two rows, no cache: a deploy changes them at once). Never throws for a bad
 * value: `events.unread_window_days` falls back to 30 (parseEventsSettings) and `events.bell_categories` to fault,
 * violation and maintenance (Ahmed's Q88 answer), never to "every category".
 */
export async function loadEventsReadSettings(db: Database): Promise<EventsReadSettings> {
  const rows = await db
    .selectFrom('core.setting')
    .select(['key', 'value'])
    .where('key', 'in', ['events.unread_window_days', 'events.bell_categories'])
    .execute();
  const byKey = new Map(rows.map((r) => [r.key, r.value as unknown]));

  const window = byKey.has('events.unread_window_days')
    ? { 'events.unread_window_days': byKey.get('events.unread_window_days') }
    : {};
  const parsed = parseEventsSettings(window);
  if (parsed.invalid.includes('events.unread_window_days')) {
    warnOnce('events.unread_window_days', JSON.stringify(window));
  } else warned.delete('events.unread_window_days');

  const bell = bellCategoriesSettingSchema.safeParse(byKey.get('events.bell_categories'));
  if (!bell.success) {
    warnOnce('events.bell_categories', JSON.stringify(byKey.get('events.bell_categories') ?? null));
  } else warned.delete('events.bell_categories');

  return {
    unreadWindowDays: parsed.settings.unreadWindowDays,
    bellCategories: bell.success ? [...new Set(bell.data)] : [...DEFAULT_BELL_CATEGORIES],
  };
}
