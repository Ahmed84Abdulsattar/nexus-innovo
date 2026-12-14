import { z } from 'zod';
import { EVENTS_NUMBER_RANGES } from '../events-settings.js';
import { hasNoControlCharacters } from '../safe-text.js';
import { historyTimeSchema } from './history.js';

// ---- Notifications: DATOMS Customer Events as Nexus stored them (ADR 0015, D21-04a, D21-04b, docs/10) ----
// Every field is returned exactly as DATOMS reported it and Nexus stored it (CLAUDE.md hard rule 1): no severity,
// no state, no pairing of a `violation` with its `revocation`. A missing value is null (the UI shows "—"). Categories
// and trigger types are any text (no list in code, hard rule 3). Positions are removed at ingest and again at read
// (`redactEventPositions`, ADR 0015 section 7); `positionWithheld` says so.
//
// A property that can be null is written as a union with a bounded type wherever it sits below the top level of a
// response, so it renders as `anyOf` in OpenAPI (apps/api common/http/dto.ts).

const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);

/** Longest time range one list request may read (days); the default is the last 7 days. */
export const EVENTS_MAX_RANGE_DAYS = 92;
export const EVENTS_DEFAULT_RANGE_DAYS = 7;
/** Page size of the event lists: default 50, at most 200. */
export const EVENTS_DEFAULT_LIMIT = 50;
export const EVENTS_MAX_LIMIT = 200;
/** The `category` filter: at most 10 values of 1 to 64 characters, matched exactly against the stored value. */
export const EVENTS_MAX_CATEGORY_FILTERS = 10;
export const EVENT_CATEGORY_MAX_CHARS = 64;
/** The unread count stops here (`capped: true`), so many unread events never make the bell slow. */
export const UNREAD_COUNT_CAP = 100;
/** `POST /v1/events/read` marks at most this many events one by one. */
export const MARK_READ_MAX_ITEMS = 200;
/**
 * `asOf` of the event lists is this many seconds BEFORE the database read the page (D21-04h security review L1).
 * `received_at` is the start of the worker transaction that stored an event, and that transaction may commit after
 * the list was read; so "Mark all read" with `before: asOf` covers only events committed before asOf minus this
 * margin. It must be at least the longest worker events transaction (the D21-03e writer keeps them shorter). Events
 * stored inside the margin stay unread (the safe side); the web marks the ones it showed one by one.
 */
export const EVENTS_AS_OF_MARGIN_SECONDS = 120;

/**
 * `events.bell_categories` (core.setting, deploy-only, migration 0016; Q88 answered by Ahmed 2026-12-04): the
 * categories the header bell counts, as exact stored values. The list endpoints always return every category.
 * A missing or invalid value falls back to DEFAULT_BELL_CATEGORIES (Ahmed's decision), never to "all".
 */
export const DEFAULT_BELL_CATEGORIES: readonly string[] = Object.freeze([
  'fault',
  'violation',
  'maintenance',
]);
export const bellCategoriesSettingSchema = z
  .array(z.string().min(1).max(EVENT_CATEGORY_MAX_CHARS).refine(hasNoControlCharacters))
  .min(1)
  .max(20);

/**
 * Splits the `category` query value (a comma list) into its values. Each value is kept exactly as sent (no
 * trimming, no case change): categories are matched as stored. Returns null when the list is invalid.
 */
export function parseEventCategoryFilter(value: string): string[] | null {
  const parts = value.split(',');
  if (parts.length < 1 || parts.length > EVENTS_MAX_CATEGORY_FILTERS) return null;
  for (const p of parts) {
    if (p.length < 1 || p.length > EVENT_CATEGORY_MAX_CHARS || !hasNoControlCharacters(p)) {
      return null;
    }
  }
  return [...new Set(parts)].sort();
}

const categoryFilterSchema = z
  .string()
  .min(1)
  .max(EVENTS_MAX_CATEGORY_FILTERS * (EVENT_CATEGORY_MAX_CHARS + 1))
  .refine((v) => parseEventCategoryFilter(v) !== null, {
    message: `A comma list of 1 to ${EVENTS_MAX_CATEGORY_FILTERS} categories, each 1 to ${EVENT_CATEGORY_MAX_CHARS} characters.`,
  })
  .describe('Comma list of categories, matched exactly as stored (for example `fault,violation`).');

/** The query both event lists share. */
const eventListBaseQuerySchema = z.object({
  category: categoryFilterSchema.optional(),
  from: historyTimeSchema
    .optional()
    .describe('Start of the window (inclusive, `occurredAt`). Default: 7 days before `to`.'),
  to: historyTimeSchema.optional().describe('End of the window (exclusive). Default: now.'),
  unread: z
    .enum(['true', 'false'])
    .optional()
    .describe('`true`: only events the caller has not read, within `events.unread_window_days`.'),
  limit: z.coerce.number().int().min(1).max(EVENTS_MAX_LIMIT).default(EVENTS_DEFAULT_LIMIT),
  cursor: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe(
      'Opaque; copy `nextCursor` from the last page. Bound to the filters (another set is 422).',
    ),
});

/** Query of GET /v1/events. `projectId` and `assetId` must be visible to the caller (else 404). */
export const eventListQuerySchema = eventListBaseQuerySchema.extend({
  projectId: z.uuid().optional(),
  assetId: z.uuid().optional(),
});
export type EventListQuery = z.infer<typeof eventListQuerySchema>;

/**
 * Query of GET /v1/assets/{assetId}/events: the list query without `projectId` and `assetId`. Strict, so a
 * `projectId` or `assetId` sent here is a 422 rather than silently ignored.
 */
export const assetEventListQuerySchema = z.strictObject(eventListBaseQuerySchema.shape);
export type AssetEventListQuery = z.infer<typeof assetEventListQuerySchema>;

/** A `rule_params` value or threshold as reported: a number, a text, a boolean or null. */
const eventParamScalarSchema = z.union([z.number(), z.string().max(256), z.boolean(), z.null()]);

/** One DATOMS rule parameter of an event. `displayName` comes from the asset's own source type (ADR 0011). */
export const eventRuleParamSchema = z.object({
  /** The parameter key exactly as reported. */
  param: z.string().max(200),
  /** telemetry.parameter.display_name for the asset's own source type; null = show the raw key. */
  displayName: orNull(z.string().max(500)),
  value: eventParamScalarSchema,
  /** As reported (`gt`, `lt`, `eq` or any other text). */
  operator: orNull(z.string().max(16)),
  /** The DATOMS rule threshold (Nexus sets none). */
  threshold: eventParamScalarSchema,
  /** The event's own unit. */
  unit: orNull(z.string().max(32)),
});
export type EventRuleParamItem = z.infer<typeof eventRuleParamSchema>;

/** One DATOMS event as stored. */
export const eventItemSchema = z.object({
  /** Nexus id (events.event.id). With `occurredAt` it names the event in `POST /v1/events/read`. */
  id: z.uuid(),
  /** The source's event id. */
  externalId: z.string().max(200),
  sourceSystem: z.string().max(100),
  /** When it happened (DATOMS `generated_at`), UTC, microseconds as stored. */
  occurredAt: z.iso.datetime(),
  /** When DATOMS recorded it; null when absent. */
  recordedAt: orNull(z.iso.datetime()),
  /** When Nexus stored it. */
  receivedAt: z.iso.datetime(),
  /** As reported (any text); null when absent. */
  category: orNull(z.string().max(EVENT_CATEGORY_MAX_CHARS)),
  /** DATOMS `trigger_type` as reported (`violation`, `revocation` or any other text); null when absent. */
  triggerType: orNull(z.string().max(64)),
  /** `asset`, `site` or any other text as reported; null when absent. */
  entityType: orNull(z.string().max(32)),
  /** The asset of an asset event; null for a site event. */
  asset: orNull(
    z.object({ id: z.uuid(), name: z.string().max(500), externalId: z.string().max(200) }),
  ),
  /**
   * The in-scope project that made the event visible (the period's project, or the site link's). Null only for an
   * all-projects admin reading an asset event from a time the asset had no project.
   */
  project: orNull(z.object({ id: z.uuid(), name: z.string().max(500) })),
  /** DATOMS `rule_template_name`; null when absent or withheld. */
  ruleTemplateName: orNull(z.string().max(512)),
  /** DATOMS `message` (`""` stays `""`); null when absent or withheld. */
  message: orNull(z.string().max(4096)),
  ruleParams: z.array(eventRuleParamSchema).max(100),
  /** True when position elements, position-like text or the message were removed (at ingest or at read). */
  positionWithheld: z.boolean(),
  /**
   * True when `message` is null because it was withheld (ADR 0015 section 7), not because DATOMS sent none. Always true
   * for a withheld or unknown category, so it never tells whether DATOMS sent any text.
   */
  messageWithheld: z.boolean(),
  /** True when `ruleTemplateName` is null because it was withheld, not because DATOMS sent none (always for a withheld category). */
  ruleNameWithheld: z.boolean(),
  /** The caller has read it (a marker covers it, or it was read one by one). */
  read: z.boolean(),
});
export type EventItem = z.infer<typeof eventItemSchema>;

/** Response of the event lists: newest first, with the window the page read. */
export const eventPageSchema = z.object({
  items: z.array(eventItemSchema),
  nextCursor: z.string().nullable(),
  window: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }),
  /**
   * When Nexus read this page minus EVENTS_AS_OF_MARGIN_SECONDS (database time, UTC, microseconds). "Mark all read"
   * sends the first page's `asOf` as `before`, so an event Nexus stores after the list was loaded stays unread (Q89),
   * and so does one whose storing transaction was still open (security review L1).
   */
  asOf: z.iso.datetime(),
});
export type EventPage = z.infer<typeof eventPageSchema>;

// ---- Read state (D21-04b, R-41) ----

/** Query of GET /v1/events/unread-count. */
export const unreadCountQuerySchema = z.object({
  projectId: z.uuid().optional().describe('Count one project only (404 when it is not in scope).'),
});
export type UnreadCountQuery = z.infer<typeof unreadCountQuerySchema>;

const UNREAD_WINDOW_RANGE = EVENTS_NUMBER_RANGES['events.unread_window_days'];

/**
 * The bell badge: at most UNREAD_COUNT_CAP; `capped` when there are that many or more. `windowDays` is the unread
 * window the count used (`events.unread_window_days`, read with the count, so they always match; the default when the
 * stored value is invalid). The web builds the bell's link and the "Mark all read" coverage from it (Q113).
 */
export const unreadCountSchema = z.object({
  count: z.number().int().min(0).max(UNREAD_COUNT_CAP),
  capped: z.boolean(),
  windowDays: z
    .number()
    .int()
    .min(UNREAD_WINDOW_RANGE.min)
    .max(UNREAD_WINDOW_RANGE.max)
    .describe(
      'The unread window the count covers, in days (`events.unread_window_days`, 1 to 365, default 30).',
    ),
});
export type UnreadCount = z.infer<typeof unreadCountSchema>;

/**
 * Body of POST /v1/events/read: either `{ items: [{ eventId, occurredAt }] }` (1 to 200; `occurredAt` must equal the
 * stored time, because events and read state are partitioned by it) or `{ all: true, projectId?, before? }` (moves
 * the caller's marker, global or for one project, to `before`, default now, never later than now, never backwards).
 * A marker covers the events Nexus had STORED by then (`receivedAt`), whenever they occurred (Q89): `before` is the
 * `asOf` of the list the user was looking at, so an event stored after the list loaded stays unread.
 */
export const markEventsReadBodySchema = z
  .strictObject({
    items: z
      .array(z.strictObject({ eventId: z.uuid(), occurredAt: historyTimeSchema }))
      .min(1)
      .max(MARK_READ_MAX_ITEMS)
      .optional(),
    all: z.literal(true).optional(),
    projectId: z.uuid().optional(),
    before: historyTimeSchema
      .optional()
      .describe(
        'The `asOf` of the list the user saw: events Nexus stored after it stay unread (Q89). Default now; a later time counts as now.',
      ),
  })
  .refine((v) => (v.items === undefined) !== (v.all === undefined), {
    message: 'Send either `items` or `all: true`.',
  })
  .refine((v) => v.items === undefined || (v.projectId === undefined && v.before === undefined), {
    message: '`projectId` and `before` go with `all: true` only.',
  });
export type MarkEventsReadBody = z.infer<typeof markEventsReadBodySchema>;

/** `{ marked }` for items (how many of them are now read), `{ readBefore }` for all (the marker after the move). */
export const markEventsReadResponseSchema = z.object({
  marked: z.number().int().min(0).max(MARK_READ_MAX_ITEMS).optional(),
  readBefore: z.iso.datetime().optional(),
});
export type MarkEventsReadResponse = z.infer<typeof markEventsReadResponseSchema>;
