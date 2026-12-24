import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema } from '../paging.js';
import { hasNoControlCharacters, safeText } from '../safe-text.js';
import { boundedText, count, day, lowerUuid, orNull } from './phase2-common.js';

/**
 * Phase 2 `materials` contract: long-lead materials, read from a system that is not named yet
 * (05-architecture.md sections 7.5 and 8.7, ADR 0026, P2-49, openapi-phase2.yaml tag `materials`). The read routes
 * are paused, and their shape is revised when the system is named. Answer schemas drop a key they do not name.
 *
 * ADR 0026: nobody uploads the list. The upload, the template, the column map and the status labels are gone from
 * the contract and from this file (P2-01d). A status is the word the source gives; Nexus never works a status out
 * from dates, and nobody picks a tone for a word.
 */

// ---- The contract enums ----

/**
 * The tone of a status word in an answer. ADR 0026: nobody picks a tone, so every status word of phase 2 is
 * `neutral`. The other values are kept for a source that gives a tone itself; P2-49 trims the list.
 */
export const STATUS_TONES = ['positive', 'caution', 'negative', 'neutral', 'unknown'] as const;
export const statusToneSchema = z.enum(STATUS_TONES);
export type StatusTone = z.infer<typeof statusToneSchema>;

/** What a history entry of the source says happened to a material. */
export const MATERIAL_CHANGES = ['created', 'changed', 'retired', 'restored'] as const;
export const materialChangeSchema = z.enum(MATERIAL_CHANGES);
export type MaterialChange = z.infer<typeof materialChangeSchema>;

/** Sorts of the materials table. A leading `-` is descending (docs/10 "Sorting"). */
export const MATERIAL_SORTS = [
  'requiredOnSiteDate',
  '-requiredOnSiteDate',
  'serialNo',
  '-serialNo',
  'sourceUpdatedAt',
  '-sourceUpdatedAt',
] as const;
export type MaterialSort = (typeof MATERIAL_SORTS)[number];

// ---- Limits written in the contract ----

export const MATERIAL_STATUS_MAX = 120;
/** Most timeline entries the detail of one material carries. */
export const MATERIAL_HISTORY_MAX = 200;

/** The longest text of one cell of the list, as an answer carries it. */
export const MATERIAL_CELL_TEXT_MAX = 2000;
const materialCellText = z.string().max(MATERIAL_CELL_TEXT_MAX);

// A status word is matched exactly as the store wrote it, so it is never trimmed.
const statusWord = z
  .string()
  .min(1)
  .max(MATERIAL_STATUS_MAX)
  .refine(hasNoControlCharacters, { message: 'Must not contain control characters.' });

// ---- GET /v1/projects/{projectId}/materials and …/materials/{materialId} ----

/** Query of the materials table. `status` is an exact status word, as stored. */
export const materialListQuerySchema = z.strictObject({
  ...cursorPageQuerySchema.shape,
  status: statusWord.optional(),
  /** Searches serial number, package, description, supplier and LPO number. */
  q: safeText(100).optional(),
  sort: z.enum(MATERIAL_SORTS).default('requiredOnSiteDate'),
});
export type MaterialListQuery = z.infer<typeof materialListQuerySchema>;

export const projectMaterialParamsSchema = z.object({
  projectId: lowerUuid,
  materialId: lowerUuid,
});

/** One tracked material as stored. Anything the list does not give is null: the web shows "—". */
export const materialSchema = z.object({
  id: z.uuid(),
  serialNo: z.string(),
  package: z.string(),
  description: orNull(materialCellText).optional(),
  supplier: orNull(boundedText).optional(),
  lpoNumber: orNull(boundedText).optional(),
  orderDate: orNull(day).optional(),
  requiredOnSiteDate: orNull(day).optional(),
  expectedDeliveryDate: orNull(day).optional(),
  /** As the store wrote it. */
  status: z.string(),
  statusTone: statusToneSchema,
  /** The store's own "last update". */
  sourceUpdatedAt: orNull(day).optional(),
  remarks: orNull(materialCellText).optional(),
  updatedAt: z.iso.datetime(),
});
export type Material = z.infer<typeof materialSchema>;

/** A page of materials. Retired rows are not listed. */
export const materialPageSchema = pageSchema(materialSchema);
export type MaterialPage = z.infer<typeof materialPageSchema>;

/**
 * The fields a `changed` history entry can name, in camelCase. Never `serialNo`, which is the identity of the row
 * inside a project and so never changes.
 */
export const MATERIAL_CHANGED_FIELDS = [
  'package',
  'status',
  'description',
  'supplier',
  'lpoNumber',
  'orderDate',
  'requiredOnSiteDate',
  'expectedDeliveryDate',
  'sourceUpdatedAt',
  'remarks',
] as const satisfies readonly Exclude<MaterialColumnField, 'serialNo'>[];
export type MaterialChangedField = (typeof MATERIAL_CHANGED_FIELDS)[number];

const materialFieldChange = z.object({
  before: orNull(materialCellText),
  after: orNull(materialCellText),
});

/** What changed on one material, as the source's own history gives it. `status` and `sourceUpdatedAt` are the values after the change. */
export const materialHistoryItemSchema = z.object({
  at: z.iso.datetime(),
  change: materialChangeSchema,
  status: orNull(boundedText).optional(),
  sourceUpdatedAt: orNull(day).optional(),
  /**
   * `{ field: { before, after } }` for a `changed` entry: only MATERIAL_CHANGED_FIELDS, as text or null. Like every
   * answer, a key that is not one of them is dropped, not refused.
   */
  changedFields: orNull(
    z.object({
      package: materialFieldChange.optional(),
      status: materialFieldChange.optional(),
      description: materialFieldChange.optional(),
      supplier: materialFieldChange.optional(),
      lpoNumber: materialFieldChange.optional(),
      orderDate: materialFieldChange.optional(),
      requiredOnSiteDate: materialFieldChange.optional(),
      expectedDeliveryDate: materialFieldChange.optional(),
      sourceUpdatedAt: materialFieldChange.optional(),
      remarks: materialFieldChange.optional(),
    } satisfies Record<MaterialChangedField, z.ZodType>),
  ).optional(),
});
export type MaterialHistoryItem = z.infer<typeof materialHistoryItemSchema>;

/**
 * One material. `history`, newest first, is there only when the source gives one: Nexus works out no history of
 * its own (ADR 0026).
 */
export const materialDetailSchema = materialSchema.extend({
  history: z.array(materialHistoryItemSchema).max(MATERIAL_HISTORY_MAX).optional(),
});
export type MaterialDetail = z.infer<typeof materialDetailSchema>;

// ---- GET /v1/projects/{projectId}/materials/summary ----

/**
 * How many materials are tracked, and the count per status word. The counts are plain counts of stored rows.
 * `lastSyncAt` is when the connector last read the source; null = never. A viewer route never shows the name of a
 * person who did an action (Q371).
 */
export const materialsSummarySchema = z.object({
  projectId: z.uuid(),
  sourceName: z.string(),
  total: count,
  byStatus: z.array(z.object({ status: z.string(), statusTone: statusToneSchema, count })),
  lastSyncAt: orNull(z.iso.datetime()),
});
export type MaterialsSummary = z.infer<typeof materialsSummarySchema>;
