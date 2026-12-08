import { z } from 'zod';
import { nameplateSchema } from './equipment.js';
import { displayFormatField } from './parameter-meta.js';
import { displayStatusSchema, freshnessThresholdsSchema } from './project-live.js';

// ---- Device card of one asset (S6-02, docs/10) ----
// Identity, latest values, observed status timeline and position, all as stored (ADR 0014).

const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
const text = z.string().max(500);

/** The oldest and newest day the timeline accepts (a bound that keeps the date arithmetic in range). */
const MIN_DATE = '2000-01-01';
const MAX_DATE = '2100-12-31';

/** Query of GET /v1/assets/{assetId}: `date` is a Dubai calendar day for the timeline, default today. */
export const deviceCardQuerySchema = z.object({
  date: z.iso
    .date()
    .refine((d) => d >= MIN_DATE && d <= MAX_DATE, {
      message: `Must be ${MIN_DATE} to ${MAX_DATE}.`,
    })
    .optional()
    .describe('Dubai day (YYYY-MM-DD) of the status timeline; default today in Asia/Dubai.'),
});
export type DeviceCardQuery = z.infer<typeof deviceCardQuerySchema>;

/**
 * One reported parameter. `displayName`, `unit`, `category`, `dataType` and `displayFormat` come from telemetry.parameter for the
 * asset's own source type (ADR 0011); a key with no dictionary row is returned with them null (raw key, no unit).
 * `ts` is the device time of the reading the value is from (`latest.valuesTs`, Q93).
 */
export const deviceValueSchema = z.object({
  key: z.string().max(200),
  displayName: orNull(text),
  unit: orNull(text),
  category: orNull(text),
  dataType: orNull(text),
  displayFormat: displayFormatField,
  value: z.union([z.number(), z.string(), z.boolean()]),
  ts: z.iso.datetime(),
});
export type DeviceValue = z.infer<typeof deviceValueSchema>;

/** The DATOMS status as stored. `details` are the extra status fields the source sent, unchanged. */
export const deviceStatusSchema = z.object({
  sourceValue: orNull(text),
  display: displayStatusSchema,
  since: orNull(z.iso.datetime()),
  observedAt: orNull(z.iso.datetime()),
  details: orNull(z.record(z.string(), z.unknown())),
  /** True when `details` was left out because it is over 8 KiB (strings are clipped to 500 characters). */
  detailsTruncated: z.boolean(),
});

/**
 * Latest packet. `ts` is the newest reading of any kind ("last seen", drives `stale` and `offline`); null = no packet
 * stored (then `values` is empty): "—", never a zero. `receivedAt` is when Nexus stored that newest reading.
 * `values` are the last REAL values (Q93, Ahmed 2026-12-07): a reading with no values (empty or all-null) moves only
 * `ts`, so `values` stay those of the newest reading that had values, at `valuesTs`. `valuesTs` null = no reading with
 * values yet (then `values` is empty). `valuesTs` equals `ts` unless newer readings carried no values; a newer reading
 * with values replaces them all (never merged).
 */
export const deviceLatestSchema = z.object({
  ts: orNull(z.iso.datetime()),
  receivedAt: orNull(z.iso.datetime()),
  /** Always sent by the API; optional in the schema only so older clients and fixtures stay valid (additive). */
  valuesTs: orNull(z.iso.datetime()).optional(),
  stale: z.boolean(),
  offline: z.boolean(),
  values: z.array(deviceValueSchema),
});

/** Latest stored position and when the source read it. Null when none is stored or the category is withheld (Q55). */
export const deviceLocationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  altitudeM: orNull(z.number().min(-1e6).max(1e6)),
  headingDeg: orNull(z.number().min(-1e6).max(1e6)),
  observedAt: z.iso.datetime(),
});

/**
 * One status the asset had, as stored in `asset_status_history`. `startedAt` and `endedAt` are the change points
 * Nexus observed (about every 5 minutes, Q54); `endedAt` null = still in force. A segment is cut at the
 * boundaries of the periods the caller may see (docs/08 section 4): at the project move for a user of the old
 * project, and from the move for a user of the new one. The segment can start before `from` (it was already
 * in force) or end after `to`.
 */
export const timelineSegmentSchema = z.object({
  sourceValue: text,
  display: displayStatusSchema,
  startedAt: z.iso.datetime(),
  endedAt: orNull(z.iso.datetime()),
});
export type TimelineSegment = z.infer<typeof timelineSegmentSchema>;

export const timelineSchema = z.object({
  /** Always `observed`: Nexus saw these changes in its own polls, not DATOMS's status history (ADR 0007). */
  origin: z.literal('observed'),
  timezone: z.literal('Asia/Dubai'),
  date: z.iso.date(),
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  segments: z.array(timelineSegmentSchema),
});
export type Timeline = z.infer<typeof timelineSchema>;

/**
 * GET /v1/assets/{assetId}: the device card of a physical asset. `projectId` is the asset's current project
 * (null for an asset not yet assigned, which only an all-projects admin can open, Q66).
 * `siteName` is the asset's own DATOMS site name (`site_name`) exactly as the catalogue sync stored it
 * (`core.asset.source_site_name`, Q67), or null when DATOMS reports none. It is not the name of the project.
 */
export const deviceCardSchema = z.object({
  id: z.uuid(),
  externalId: text,
  name: text,
  projectId: orNull(z.uuid()),
  assetType: orNull(text),
  assetTypeName: orNull(text),
  category: orNull(text),
  categoryName: orNull(text),
  siteName: orNull(text),
  lifecycleStatus: orNull(text),
  createdAt: orNull(z.iso.datetime()),
  nameplate: nameplateSchema,
  status: deviceStatusSchema,
  latest: deviceLatestSchema,
  location: orNull(deviceLocationSchema),
  timeline: timelineSchema,
  thresholds: freshnessThresholdsSchema,
});
export type DeviceCard = z.infer<typeof deviceCardSchema>;
