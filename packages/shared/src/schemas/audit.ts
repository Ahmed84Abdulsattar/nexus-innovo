import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema } from '../paging.js';
import { safeText } from '../safe-text.js';

/**
 * The audit actions phase 2 adds (05-architecture.md section 8.10 and the `x-audit` of openapi-phase2.yaml). Each is
 * written in the same transaction as the change it records. Details hold ids and counts only: never a file's
 * content, a ticket, a token or free text a person typed.
 */
export const PHASE2_AUDIT_ACTIONS = [
  /** A source project was linked to a Nexus project, or the link was removed. */
  'bim.source_linked',
  /** A file of the source catalogue was tracked as a model, or tracking was stopped. */
  'bim.source_item_tracked',
  /** A drawing file was given to a level. */
  'bim.plan_assigned',
  'bim.plan_retired',
  'bim.model_created',
  'bim.model_retired',
  /** A draft version was sent to the check job. */
  'bim.version_submitted',
  'bim.version_published',
  'bim.version_retired',
  /** Element links were made or changed. No route writes it yet: the admin screen waits for a test (05 section 8.6). */
  'bim.element_links_changed',
  'spatial.zone_created',
  'spatial.zone_changed',
  'spatial.zone_retired',
  /** A materials list was applied (ADR 0021). */
  'materials.imported',
  /** A materials file was refused: the only trace a rejected file leaves. */
  'materials.import_rejected',
  'materials.status_labels_changed',
  'materials.column_map_changed',
  /** A stream ticket was issued (ADR 0019, ADR 0022): who, which camera, which project, live or playback. */
  'cctv.stream_started',
  /** An admin changed a camera's admin-held fields. */
  'cctv.camera_changed',
] as const;

/**
 * Audit events the API writes (S1-04, docs/08 section 2 step 6). `audit.log.action` is free text, so
 * rows written by other parts of the system (for example `maintenance.partition_dropped`) are
 * listed too; this list is what the API itself records and what a UI can offer as a filter.
 */
export const AUDIT_ACTIONS = [
  'auth.sign_in',
  'export.explorer_csv',
  'settings.changed',
  'access.group_role_changed',
  'access.project_assignment_changed',
  'access.user_role_changed',
  'access.user_active_changed',
  'admin.project_changed',
  'admin.catalogue_changed',
  /**
   * A data issue report was stored (ADR 0016). Target `data_issue` id; details `projectId`, `assetId`, `parameterKey`,
   * `context`. Never the description: user free text lives only in events.data_issue.
   */
  'data_issue.reported',
  /**
   * A report was resolved or opened again (ADR 0016). Target `data_issue` id; details `projectId`, `before`, `after`,
   * `noteLength`. Never the note itself.
   */
  'data_issue.status_changed',
  /** Written only in local development (AUTH_MODE=dev) when the dev sign-in route issues a token. */
  'dev.token_issued',
  ...PHASE2_AUDIT_ACTIONS,
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** An action the API itself records: the writer refuses any other. */
export const auditActionSchema = z.enum(AUDIT_ACTIONS);

export const phase2AuditActionSchema = z.enum(PHASE2_AUDIT_ACTIONS);
export type Phase2AuditAction = z.infer<typeof phase2AuditActionSchema>;

/** Longest time range one request may read (days). The default range is the last 7 days. */
export const AUDIT_MAX_RANGE_DAYS = 400;
export const AUDIT_DEFAULT_RANGE_DAYS = 7;

/**
 * Query of GET /v1/admin/audit. Always time-bounded (the table is partitioned by month): without `from`
 * the range starts 7 days before `to`, without `to` it ends now. `action` is an exact event name, or
 * a prefix when it ends with `*` (for example `export.*`). Newest first.
 */
export const auditListQuerySchema = cursorPageQuerySchema.extend({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  /** The acting user (access.app_user id). */
  actor: z.uuid().optional(),
  action: safeText(100).optional(),
  targetType: safeText(100).optional(),
  targetId: safeText(200).optional(),
});
export type AuditListQuery = z.infer<typeof auditListQuerySchema>;

const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
const boundedText = z.string().max(600);

/** One audit row as stored. `details` is bounded and secret-free when written (apps/api common/audit). */
export const auditItemSchema = z.object({
  /** audit.log.id (bigint) as text. */
  id: z.string().regex(/^\d{1,19}$/),
  at: z.iso.datetime(),
  /** Null for system rows (no user) and rows whose user is unknown. */
  actor: orNull(
    z.object({
      userId: z.uuid(),
      displayName: orNull(boundedText),
      email: orNull(boundedText),
    }),
  ),
  action: z.string().max(200),
  targetType: orNull(boundedText),
  targetId: orNull(boundedText),
  details: orNull(z.looseObject({})),
  ip: orNull(boundedText),
  userAgent: orNull(boundedText),
  /** The request id shared with the problem+json `correlationId` of the same request. */
  requestId: orNull(boundedText),
});
export type AuditItem = z.infer<typeof auditItemSchema>;

export const auditPageSchema = pageSchema(auditItemSchema);
export type AuditPage = z.infer<typeof auditPageSchema>;
