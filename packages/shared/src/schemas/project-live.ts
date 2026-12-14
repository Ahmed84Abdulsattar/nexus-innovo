import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema } from '../paging.js';
import { safeText } from '../safe-text.js';
import { displayFormatField, energyRoleField } from './parameter-meta.js';

// ---- Live state of one project (S4-03, docs/10): equipment box, energy box, asset list ----
// Everything here is read from Nexus's database exactly as DATOMS reported it (CLAUDE.md hard rule 1):
// a status is the stored source value plus the status_map display bucket; a missing status or
// packet is null (the UI shows "—"), never 0. No total is derived that DATOMS did not provide.

// A property that can be null is a union here (renders as `anyOf` in OpenAPI), see projects.ts.
const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
const text = z.string().max(500);
const count = z.number().int().min(0);

/** The display buckets of telemetry.status_map; `unknown` also stands for "no status stored". */
export const DISPLAY_STATUSES = ['running', 'idle', 'maintenance', 'off', 'unknown'] as const;
export const displayStatusSchema = z.enum(DISPLAY_STATUSES);
export type DisplayStatus = z.infer<typeof displayStatusSchema>;

/**
 * How many assets have one DATOMS status. `sourceValue` is the label exactly as stored; it is null
 * for assets with no stored status (then `display` is `unknown`). `display` is the status_map
 * bucket, `unknown` when the label is not mapped.
 */
export const statusCountSchema = z.object({
  sourceValue: orNull(text),
  display: displayStatusSchema,
  count,
});
export type StatusCount = z.infer<typeof statusCountSchema>;

/**
 * Data-freshness counts (ADR 0013): labels about the age of the newest packet, never statuses.
 * `stale` includes `offline`. `noData` counts assets with no stored packet: they are neither.
 */
export const freshnessCountsSchema = z.object({
  newestPacketAt: orNull(z.iso.datetime()),
  noData: count,
  stale: count,
  offline: count,
});
export type FreshnessCounts = z.infer<typeof freshnessCountsSchema>;

export const freshnessThresholdsSchema = z.object({
  staleAfterSeconds: z.number().int().min(1),
  offlineAfterSeconds: z.number().int().min(1),
});

/** Assets of one asset type (core.asset_type). `assetType` null = assets with no mapped type. */
export const typeSummarySchema = z.object({
  assetType: orNull(text),
  displayName: orNull(text),
  category: orNull(text),
  count,
  byStatus: z.array(statusCountSchema),
  freshness: freshnessCountsSchema,
});
export type TypeSummary = z.infer<typeof typeSummarySchema>;

/**
 * GET /v1/projects/{projectId}/equipment/summary (Box 2): the project's physical, non-retired assets
 * (ADR 0009) outside the energy category (those are in Box 3, R-24), by type and by DATOMS status.
 * There is no idle or running logic: counts follow the stored status.
 */
export const equipmentSummarySchema = z.object({
  projectId: z.uuid(),
  total: count,
  byType: z.array(typeSummarySchema),
  byStatus: z.array(statusCountSchema),
  freshness: freshnessCountsSchema,
  thresholds: freshnessThresholdsSchema,
});
export type EquipmentSummary = z.infer<typeof equipmentSummarySchema>;

/** One value as reported, with its parameter metadata (telemetry.parameter for the asset's own type). */
export const liveValueSchema = z.object({
  key: z.string().max(200),
  displayName: orNull(text),
  unit: orNull(text),
  displayFormat: displayFormatField,
  energyRole: energyRoleField,
  value: z.union([z.number(), z.string(), z.boolean()]),
});
export type LiveValue = z.infer<typeof liveValueSchema>;

/**
 * Latest values of one asset (or site-level record). `ts` is the newest reading of any kind ("last seen", drives
 * `stale` and `offline`); `valuesTs` is the time of the reading the `values` came from, the newest one that had
 * values (Q93): a reading with no values moves only `ts`. `valuesTs` null = no reading with values yet.
 */
export const energyValuesSchema = z.object({
  assetId: z.uuid(),
  externalId: text,
  name: text,
  assetType: orNull(text),
  statusSourceValue: orNull(text),
  statusDisplay: displayStatusSchema,
  ts: orNull(z.iso.datetime()),
  receivedAt: orNull(z.iso.datetime()),
  /** Always sent by the API; optional in the schema only so older clients and fixtures stay valid (additive). */
  valuesTs: orNull(z.iso.datetime()).optional(),
  stale: z.boolean(),
  offline: z.boolean(),
  values: z.array(liveValueSchema),
});
export type EnergyValues = z.infer<typeof energyValuesSchema>;

/**
 * GET /v1/projects/{projectId}/energy/summary (Box 3):
 * - `equipment`: the project's energy-category physical assets (DGs, solar, mains ...) by type and
 *   DATOMS status, same shape as Box 2.
 * - `assets`: per energy asset, the latest values of the parameters whose telemetry.parameter
 *   `category` is one named by the setting `display.energy_parameter_category` (Q60). When the
 *   setting is missing, `parameterCategories` is empty and every `values` list is empty: nothing
 *   is guessed from parameter names or units.
 * - `siteMetrics`: site-level records (kind `site_metric`, ADR 0009) with all their values, as
 *   DATOMS reports them. Empty when DATOMS provides none (Q3).
 * Nothing is summed or derived (Q3).
 */
export const energySummarySchema = z.object({
  projectId: z.uuid(),
  equipment: z.object({
    total: count,
    byType: z.array(typeSummarySchema),
    byStatus: z.array(statusCountSchema),
    freshness: freshnessCountsSchema,
  }),
  parameterCategories: z.array(text),
  /** At most 200 assets; `assetsTruncated` says more exist (GET .../energy/assets pages through all). */
  assets: z.array(energyValuesSchema),
  assetsTruncated: z.boolean(),
  /** At most 100 site-level records. */
  siteMetrics: z.array(energyValuesSchema),
  siteMetricsTruncated: z.boolean(),
  thresholds: freshnessThresholdsSchema,
});
export type EnergySummary = z.infer<typeof energySummarySchema>;

/** GET /v1/projects/{projectId}/energy/assets: every energy asset, paged, same gating as the summary. */
export const energyAssetPageSchema = pageSchema(energyValuesSchema);
export type EnergyAssetPage = z.infer<typeof energyAssetPageSchema>;

/** Query of GET /v1/projects/{projectId}/assets. `status` is a DATOMS status label exactly as stored. */
export const projectAssetsQuerySchema = cursorPageQuerySchema.extend({
  type: safeText(100).optional().describe('Asset type code (core.asset_type.code).'),
  category: safeText(40).optional().describe('Asset type category.'),
  status: safeText(100).optional().describe('DATOMS status label exactly as stored.'),
  q: safeText(100).optional().describe('Searches the asset name.'),
});
export type ProjectAssetsQuery = z.infer<typeof projectAssetsQuerySchema>;

/**
 * One physical asset with its live status, location and newest packet time. No latest values
 * (fetch them per asset, docs/10). Latitude and longitude are null when there is no stored position
 * and unless the asset's category is reviewed and not withheld (settings
 * privacy.location_reviewed_category_ids and privacy.location_withheld_category_ids; Q55, Q71).
 */
export const projectAssetItemSchema = z.object({
  id: z.uuid(),
  externalId: text,
  name: text,
  assetType: orNull(text),
  assetTypeName: orNull(text),
  /**
   * `core.asset_type.icon` of the asset's Nexus type (data, never hard-coded); null when the asset has no type.
   * Always sent by the API; optional in the schema only so older clients and fixtures stay valid (additive).
   */
  icon: orNull(text).optional(),
  category: orNull(text),
  make: orNull(text),
  model: orNull(text),
  statusSourceValue: orNull(text),
  statusDisplay: displayStatusSchema,
  statusSince: orNull(z.iso.datetime()),
  lastPacketAt: orNull(z.iso.datetime()),
  stale: z.boolean(),
  offline: z.boolean(),
  latitude: orNull(z.number().min(-90).max(90)),
  longitude: orNull(z.number().min(-180).max(180)),
  locationAt: orNull(z.iso.datetime()),
});
export type ProjectAssetItem = z.infer<typeof projectAssetItemSchema>;

export const projectAssetPageSchema = pageSchema(projectAssetItemSchema);
export type ProjectAssetPage = z.infer<typeof projectAssetPageSchema>;
