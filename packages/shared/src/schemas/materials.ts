import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema } from '../paging.js';
import { problemDetailsSchema } from '../problem.js';
import { hasNoControlCharacters, safeText } from '../safe-text.js';
import { sourceSystemQuerySchema } from './modules.js';
import { boundedText, count, day, int4, lowerUuid, orNull } from './phase2-common.js';

/**
 * Phase 2 `materials` contract: long-lead materials from the site store's list, uploaded by an admin
 * (05-architecture.md sections 7.5 and 8.7, ADR 0021, openapi-phase2.yaml tag `materials`). Request schemas are
 * strict; answer schemas drop a key they do not name.
 *
 * A status is the word the store wrote. Nexus never works a status out from dates. A tone is only the colour an
 * admin picked for a word, never a rule.
 */

// ---- The contract enums ----

/** The tones an admin can pick for a status word (`materials.status_label.display_tone`). */
export const MATERIAL_LABEL_TONES = ['positive', 'caution', 'negative', 'neutral'] as const;
export const materialLabelToneSchema = z.enum(MATERIAL_LABEL_TONES);
export type MaterialLabelTone = z.infer<typeof materialLabelToneSchema>;

/**
 * The tone of a status word in an answer. ADR 0026: nobody picks a tone, so every status word of phase 2 is
 * `neutral`. The other values are kept for a source that gives a tone itself; P2-49 trims the list.
 */
export const STATUS_TONES = [...MATERIAL_LABEL_TONES, 'unknown'] as const;
export const statusToneSchema = z.enum(STATUS_TONES);
export type StatusTone = z.infer<typeof statusToneSchema>;

/** `materials.package_history.change`. */
export const MATERIAL_CHANGES = ['created', 'changed', 'retired', 'restored'] as const;
export const materialChangeSchema = z.enum(MATERIAL_CHANGES);
export type MaterialChange = z.infer<typeof materialChangeSchema>;

/**
 * The `status` of an import answer. Only `applied` is stored. `preview` is a dry run, `unchanged` the same file
 * sent again. A rejected file answers 422 and a refused one 409.
 */
export const MATERIAL_IMPORT_STATUSES = ['preview', 'applied', 'unchanged'] as const;
export const materialImportStatusSchema = z.enum(MATERIAL_IMPORT_STATUSES);
export type MaterialImportStatus = z.infer<typeof materialImportStatusSchema>;

/** Why one row or one column of an uploaded file was refused. Fixed words, never cell text. */
export const MATERIAL_ROW_ERROR_CODES = [
  'required',
  'bad_date',
  'too_long',
  'duplicate_serial',
  'unknown_column',
  'missing_column',
  'too_many_rows',
  'empty_file',
] as const;
export const materialRowErrorCodeSchema = z.enum(MATERIAL_ROW_ERROR_CODES);
export type MaterialRowErrorCode = z.infer<typeof materialRowErrorCodeSchema>;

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

/** The fields a column of the store's list can be mapped to. No price field and no person field. */
export const MATERIAL_COLUMN_FIELDS = [
  'serialNo',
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
] as const;
export type MaterialColumnField = (typeof MATERIAL_COLUMN_FIELDS)[number];

/** The fields every column map must map. */
export const MATERIAL_REQUIRED_COLUMN_FIELDS = [
  'serialNo',
  'package',
  'status',
] as const satisfies readonly MaterialColumnField[];

/** The formats of the empty template file. */
export const MATERIALS_TEMPLATE_FORMATS = ['xlsx', 'csv'] as const;
export type MaterialsTemplateFormat = (typeof MATERIALS_TEMPLATE_FORMATS)[number];

/** The source system of an uploaded list in step 1, and the default of `?sourceSystem=`. */
export const MATERIALS_SHEET_SOURCE_SYSTEM = 'materials_sheet';

// ---- Limits written in the contract ----

export const MATERIAL_STATUS_MAX = 120;
export const MATERIAL_COLUMN_NAME_MAX = 120;
export const MATERIAL_IGNORED_COLUMNS_MAX = 50;
/** Most status words one PUT may set. */
export const MATERIAL_STATUS_LABELS_MAX = 100;
export const MATERIAL_STATUS_SORT_ORDER_MAX = 1000;
/** Most row errors a rejected file's answer lists; the rest are counted in `rowErrorsOmitted`. */
export const MATERIAL_ROW_ERRORS_MAX = 200;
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
 * The fields a `changed` history entry can name: the column fields without `serialNo`, which is the identity of the
 * row inside a project (`materials.material_package.external_id`) and so never changes. The import writes exactly
 * these camelCase keys in `materials.package_history.changed_fields`.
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

/** What one import changed on one material. `status` and `sourceUpdatedAt` are the values after the change. */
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

// ---- Imports (admin) ----

/** Query of POST …/materials/imports. `dryRun` checks and counts only. `confirmRetire` allows a large retirement. */
export const materialImportQuerySchema = z.strictObject({
  dryRun: z.enum(['true', 'false']).default('false'),
  confirmRetire: z.enum(['true', 'false']).default('false'),
});
export type MaterialImportQuery = z.infer<typeof materialImportQuerySchema>;

/** Query of GET …/materials/imports. */
export const materialImportListQuerySchema = z.strictObject(cursorPageQuerySchema.shape);
export type MaterialImportListQuery = z.infer<typeof materialImportListQuerySchema>;

/** What an import did, or would do (`materials.import.counts`). */
export const importCountsSchema = z.object({
  rows: count,
  created: count,
  changed: count,
  retired: count,
  restored: count,
  unchanged: count,
});
export type ImportCounts = z.infer<typeof importCountsSchema>;

/** One import. `id` and `importedAt` are null for a dry run. The file itself is never kept. */
export const materialImportSchema = z.object({
  id: orNull(z.uuid()),
  status: materialImportStatusSchema,
  fileName: z.string(),
  fileSha256: z.string(),
  columnMapVersion: int4.min(0).optional(),
  counts: importCountsSchema,
  importedAt: orNull(z.iso.datetime()).optional(),
  importedByName: orNull(boundedText).optional(),
});
export type MaterialImport = z.infer<typeof materialImportSchema>;

export const materialImportPageSchema = pageSchema(materialImportSchema);
export type MaterialImportPage = z.infer<typeof materialImportPageSchema>;

/** One refused row or column. `row` is the sheet row number, 0 for a header problem. `column` is the header text. */
export const materialRowErrorSchema = z.object({
  row: count,
  column: z.string(),
  code: materialRowErrorCodeSchema,
});
export type MaterialRowError = z.infer<typeof materialRowErrorSchema>;

/** The 422 problem of a rejected file. Nothing changed. */
export const materialsFileRejectedProblemSchema = problemDetailsSchema.extend({
  code: z.literal('materials_file_rejected'),
  rowErrors: z.array(materialRowErrorSchema).max(MATERIAL_ROW_ERRORS_MAX),
  rowErrorsOmitted: count.optional(),
});
export type MaterialsFileRejectedProblem = z.infer<typeof materialsFileRejectedProblemSchema>;

/** The 409 problem of an import that would retire too many rows. Send again with `confirmRetire=true`. */
export const materialsRetireConfirmationProblemSchema = problemDetailsSchema.extend({
  code: z.literal('materials_retire_confirmation_required'),
  counts: importCountsSchema.optional(),
});
export type MaterialsRetireConfirmationProblem = z.infer<
  typeof materialsRetireConfirmationProblemSchema
>;

// ---- Template, column map and status tones (admin) ----

/** Query of GET /v1/admin/materials/template. */
export const materialsTemplateQuerySchema = z.strictObject({
  format: z.enum(MATERIALS_TEMPLATE_FORMATS).default('xlsx'),
});
export type MaterialsTemplateQuery = z.infer<typeof materialsTemplateQuerySchema>;

/** Query of GET and PUT /v1/admin/materials/column-map. */
export const materialsColumnMapQuerySchema = z.strictObject({
  sourceSystem: sourceSystemQuerySchema.default(MATERIALS_SHEET_SOURCE_SYSTEM),
});
export type MaterialsColumnMapQuery = z.infer<typeof materialsColumnMapQuerySchema>;

// A column header of the store's list, exactly as it is written there (not trimmed), but not only white space.
const columnName = z
  .string()
  .min(1)
  .max(MATERIAL_COLUMN_NAME_MAX)
  .refine(hasNoControlCharacters, { message: 'Must not contain control characters.' })
  .refine((name) => name.trim() !== '', { message: 'Must not be only white space.' });

/**
 * Which column of the store's list holds each field (the setting `materials.column_map.<source>`), as returned and
 * as an admin sets it: strict in both directions, so no field outside MATERIAL_COLUMN_FIELDS can be mapped.
 * `serialNo`, `package` and `status` must be mapped. A column of a file that is neither mapped nor in
 * `ignoredColumns` makes an import fail. A map that is well-formed but wrong is the API's 422
 * `materials_column_map_invalid`.
 */
export const materialsColumnMapSchema = z.strictObject({
  sourceSystem: safeText(100).optional(),
  version: int4.min(0).optional(),
  columns: z.strictObject({
    serialNo: columnName,
    package: columnName,
    status: columnName,
    description: columnName.optional(),
    supplier: columnName.optional(),
    lpoNumber: columnName.optional(),
    orderDate: columnName.optional(),
    requiredOnSiteDate: columnName.optional(),
    expectedDeliveryDate: columnName.optional(),
    sourceUpdatedAt: columnName.optional(),
    remarks: columnName.optional(),
  } satisfies Record<MaterialColumnField, z.ZodType>),
  ignoredColumns: z.array(columnName).max(MATERIAL_IGNORED_COLUMNS_MAX).optional(),
});
export type MaterialsColumnMap = z.infer<typeof materialsColumnMapSchema>;

/** One status word seen in the data and the tone picked for it. `inUse` = live rows that carry the word. */
export const materialStatusLabelSchema = z.object({
  sourceSystem: z.string().max(100),
  status: z.string(),
  statusTone: statusToneSchema,
  sortOrder: int4.optional(),
  inUse: count,
});
export type MaterialStatusLabel = z.infer<typeof materialStatusLabelSchema>;

/** Every word in use, mapped or not. */
export const materialStatusLabelListSchema = z.object({
  items: z.array(materialStatusLabelSchema),
});
export type MaterialStatusLabelList = z.infer<typeof materialStatusLabelListSchema>;

/** Body of PUT /v1/admin/materials/status-labels: pick a tone for status words. `unknown` cannot be picked. */
export const materialStatusLabelsPutSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        sourceSystem: safeText(100),
        status: statusWord,
        statusTone: materialLabelToneSchema,
        sortOrder: z.number().int().min(0).max(MATERIAL_STATUS_SORT_ORDER_MAX).optional(),
      }),
    )
    .min(1)
    .max(MATERIAL_STATUS_LABELS_MAX),
});
export type MaterialStatusLabelsPut = z.infer<typeof materialStatusLabelsPutSchema>;
