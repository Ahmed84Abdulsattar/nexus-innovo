import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema } from '../paging.js';
import { safeText } from '../safe-text.js';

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
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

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
