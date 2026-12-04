import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema } from '../paging.js';
import { safeLabel, safeText } from '../safe-text.js';
import { adminProjectSourceSchema } from './admin-projects.js';

// Linking to-do (S3-02, docs/10, ADR 0012 section 4.3). Everything here needs `admin.integrations` and a role with
// all projects (a suggestion names a project, and a source id is global). Items are created by the worker; an
// admin confirms a suggested link or dismisses an item. Nothing is deleted.

const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
const boundedText = z.string().max(600);
const lowerUuid = z.uuid().toLowerCase();

export const LINK_TODO_ENTITY_TYPES = ['site', 'asset', 'asset_type', 'status_value'] as const;
export const LINK_TODO_STATUSES = ['open', 'linked', 'ignored'] as const;

/** One to-do item. `reason`, `name` and `siteExternalId` come from the worker's payload; absent in older rows. */
export const adminLinkTodoSchema = z.object({
  id: z.uuid(),
  sourceSystem: boundedText,
  entityType: z.enum(LINK_TODO_ENTITY_TYPES),
  /** The source id: a site id, an asset id, a type name or a status label, exactly as the source gives it. */
  externalId: boundedText,
  /** Why it is here (for example `site_not_linked`, `name_match`, `ambiguous_name`, `no_site`). */
  reason: orNull(boundedText),
  /** The name the source gave it, when it gave one. */
  name: orNull(boundedText),
  /** `site` items with an exact-name match under `linking.name_match = suggest`: the project to confirm. */
  suggestedProjectId: orNull(z.uuid()),
  suggestedProjectName: orNull(boundedText),
  /** `ambiguous_name` items: the projects that carry the same name (an admin picks one in the project screen). */
  candidateProjectIds: z.array(z.uuid()).max(20),
  /**
   * The same candidates with their names, in the order of `candidateProjectIds` (ids that name no project are left
   * out). `retired` says the project is retired (restore it before linking). The caller is always an all-projects
   * admin. Always sent; optional only for older clients (additive).
   */
  candidateProjects: z
    .array(z.object({ id: z.uuid(), name: boundedText, retired: z.boolean() }))
    .max(20)
    .optional(),
  status: z.enum(LINK_TODO_STATUSES),
  resolvedBy: orNull(z.uuid()),
  resolvedAt: orNull(z.iso.datetime()),
  createdAt: z.iso.datetime(),
});
export type AdminLinkTodo = z.infer<typeof adminLinkTodoSchema>;

export const adminLinkTodoPageSchema = pageSchema(adminLinkTodoSchema);
export type AdminLinkTodoPage = z.infer<typeof adminLinkTodoPageSchema>;

/** Query of GET /v1/admin/link-todo, oldest first (created time, then id). */
export const adminLinkTodoListQuerySchema = cursorPageQuerySchema.extend({
  /** `open` (default), `linked`, `ignored` or `all`. */
  status: z.enum([...LINK_TODO_STATUSES, 'all']).default('open'),
  entityType: z.enum(LINK_TODO_ENTITY_TYPES).optional(),
  sourceSystem: safeText(100).optional(),
  /** `true`: only items with a suggested project; `false`: only those without. */
  hasSuggestion: z.enum(['true', 'false']).optional(),
  /** Source id or name, case-insensitive, anywhere in the text. */
  q: safeLabel(100).optional(),
});
export type AdminLinkTodoListQuery = z.infer<typeof adminLinkTodoListQuerySchema>;

export const adminLinkTodoParamsSchema = z.object({ id: lowerUuid });

/** POST /v1/admin/link-todo/{id}/dismiss: the reason is kept in the audit log only. */
export const adminLinkTodoDismissSchema = z.object({ reason: safeLabel(500).optional() });
export type AdminLinkTodoDismiss = z.infer<typeof adminLinkTodoDismissSchema>;

/** POST /v1/admin/link-todo/{id}/confirm: the item (now `linked`) and the link that was made. */
export const adminLinkTodoConfirmResultSchema = z.object({
  item: adminLinkTodoSchema,
  link: adminProjectSourceSchema,
});
export type AdminLinkTodoConfirmResult = z.infer<typeof adminLinkTodoConfirmResultSchema>;
