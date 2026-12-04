import { z } from 'zod';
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
  /** True when `message` is null because it was withheld (ADR 0015 section 7), not because DATOMS sent none. */
  messageWithheld: z.boolean(),
  /** True when `ruleTemplateName` is null because it was withheld, not because DATOMS sent none. */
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
});
export type EventPage = z.infer<typeof eventPageSchema>;
