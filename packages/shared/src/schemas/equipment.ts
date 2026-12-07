import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema } from '../paging.js';
import { safeText } from '../safe-text.js';
import { displayStatusSchema } from './project-live.js';

// ---- Equipment table of one project (S6-01, docs/10) ----
// Everything is read from Nexus's database exactly as DATOMS reported it (CLAUDE.md hard rule 1, ADR 0014):
// nameplate fields and `asset_info` keys as sent (mostly null today, the UI shows "—"), the DATOMS category
// name next to the Nexus asset type, a status as stored source label plus status_map bucket. There is no
// owned/hired field: DATOMS does not send one.

// A property that can be null is a union here (renders as `anyOf` in OpenAPI), see projects.ts.
const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
const text = z.string().max(500);

/**
 * The nameplate of an asset as DATOMS reports it. `make`, `model`, `serialNo`, `ratedKva` and `capacity` are the
 * columns Nexus keeps for the common keys; `info` is the whole `asset_info` object unchanged, every key
 * (including those four and the ones whose value is null), because the keys differ per DATOMS category.
 */
export const nameplateSchema = z.object({
  make: orNull(text),
  model: orNull(text),
  serialNo: orNull(text),
  ratedKva: orNull(z.number().min(-1e12).max(1e12)),
  capacity: orNull(text),
  info: z.record(z.string(), z.unknown()),
  /** True when `info` was left out because it is over 8 KiB; strings in it are clipped to 500 characters. Positions are never in it (Q55). */
  infoTruncated: z.boolean(),
  /**
   * Unit per `asset_info` key for this asset's DATOMS category (Q85, `core.nameplate_field`, seeded from the
   * 21 Oct 2026 reference): `{ capacity: "L", battery_voltage: "V" }`. A unit the asset reports itself (Solar Inverter
   * `capacity` -> its `capacity_unit` value) is returned exactly as reported. A key with no unit in the reference is
   * absent. Applies to the typed fields too: `ratedKva` is `kva`, `capacity` is `capacity`. Always sent; optional
   * only so older clients stay valid (additive).
   */
  units: z
    .record(z.string().max(200), text)
    .optional()
    .describe(
      'Unit per asset_info key for this category (Q85, core.nameplate_field). A key without a unit is absent. ratedKva is key kva, capacity is key capacity.',
    ),
  /** Label per `asset_info` key where the reference says more than the key (DG Set `capacity`: "Fuel tank capacity"). */
  labels: z
    .record(z.string().max(200), text)
    .optional()
    .describe(
      'Label per asset_info key where the reference gives one (Q85, core.nameplate_field); otherwise absent (show the key).',
    ),
});
export type Nameplate = z.infer<typeof nameplateSchema>;

/** Sort keys of the equipment list; a `-` prefix sorts descending. Assets without a value come last. */
export const EQUIPMENT_SORTS = [
  'name',
  '-name',
  'type',
  '-type',
  'status',
  '-status',
  'statusSince',
  '-statusSince',
  'lastPacket',
  '-lastPacket',
] as const;
export const equipmentSortSchema = z.enum(EQUIPMENT_SORTS);
export type EquipmentSort = z.infer<typeof equipmentSortSchema>;

/** Query of GET /v1/projects/{projectId}/equipment. `status` is a DATOMS status label exactly as stored. */
export const equipmentQuerySchema = cursorPageQuerySchema.extend({
  type: safeText(100).optional().describe('Asset type code (core.asset_type.code).'),
  category: safeText(40).optional().describe('Asset type category.'),
  status: safeText(100).optional().describe('DATOMS status label exactly as stored.'),
  q: safeText(100).optional().describe('Searches the asset name.'),
  sort: equipmentSortSchema.default('name').describe('Sort key, `-` prefix for descending.'),
});
export type EquipmentQuery = z.infer<typeof equipmentQuerySchema>;

/**
 * One physical asset of the project. No latest values and no position (the device card has them).
 * `categoryName` is the DATOMS category name as reported (`assetType` is the Nexus type it is mapped to).
 * `siteName` is the asset's own DATOMS site name (`site_name`) exactly as the catalogue sync stored it
 * (`core.asset.source_site_name`, Q67), or null when DATOMS reports none. It is not the name of the project.
 */
export const equipmentItemSchema = z.object({
  id: z.uuid(),
  externalId: text,
  name: text,
  assetType: orNull(text),
  assetTypeName: orNull(text),
  /** `core.asset_type.icon` of the Nexus type; null without a type. Always sent; optional only for older clients. */
  icon: orNull(text).optional(),
  category: orNull(text),
  categoryName: orNull(text),
  siteName: orNull(text),
  lifecycleStatus: orNull(text),
  createdAt: orNull(z.iso.datetime()),
  nameplate: nameplateSchema,
  statusSourceValue: orNull(text),
  statusDisplay: displayStatusSchema,
  statusSince: orNull(z.iso.datetime()),
  lastPacketAt: orNull(z.iso.datetime()),
  stale: z.boolean(),
  offline: z.boolean(),
});
export type EquipmentItem = z.infer<typeof equipmentItemSchema>;

export const equipmentPageSchema = pageSchema(equipmentItemSchema);
export type EquipmentPage = z.infer<typeof equipmentPageSchema>;
