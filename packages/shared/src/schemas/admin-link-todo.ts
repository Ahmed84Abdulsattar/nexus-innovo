import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema, sourceNameCursorSchema } from '../paging.js';
import { safeLabel, safeText } from '../safe-text.js';
import { adminProjectSourceSchema } from './admin-projects.js';

// Linking to-do (S3-02, docs/10, ADR 0012 section 4.3) and the source's site list (D21-06g). Everything here needs
// `admin.integrations` and a role with all projects (a suggestion names a project, and a source id is global). Items
// are created by the worker; an admin confirms a suggested link or dismisses an item. Nothing is deleted.

const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
const boundedText = z.string().max(600);
const lowerUuid = z.uuid().toLowerCase();
const latitudeSchema = z.number().min(-90).max(90);
const longitudeSchema = z.number().min(-180).max(180);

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
  /**
   * `site` items: the site type name and the position as the source reported them (the worker's payload, D21-06),
   * for comparison with the projects. Null when the source gave none, for older rows and for the other kinds; a
   * position is a pair or both null. Always sent; optional only for older clients (additive).
   */
  siteTypeName: orNull(boundedText).optional(),
  latitude: orNull(latitudeSchema).optional(),
  longitude: orNull(longitudeSchema).optional(),
  /**
   * `site` items: the source's site list no longer has the site, as of the worker's last look at the item (its payload,
   * D21-06f; Q170). False when the payload does not say so and for the other kinds. It can still be linked (Q124).
   * Always sent; optional only for older clients (additive).
   */
  recordRetired: z.boolean().optional(),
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

// ---- DATOMS sites as the source lists them (D21-06g, ADR 0012 amendment, docs/10) ----

/** The site's link in force (`unlinked_at` null; a retired link still holds the identity, ADR 0012 section 1). */
export const adminSourceSiteLinkSchema = z.object({
  projectId: z.uuid(),
  /** From one scoped read of the projects; null only for a project outside the caller's scope. */
  projectName: orNull(boundedText),
  linkMethod: z.enum(['created', 'auto_name', 'admin']),
  feedsFields: z.boolean(),
  /** The source stopped reporting the site (worker, ADR 0012 section 5); the link still holds the identity. */
  retiredAt: orNull(z.iso.datetime()),
});
export type AdminSourceSiteLink = z.infer<typeof adminSourceSiteLinkSchema>;

/**
 * One `core.source_site` row: a site exactly as the source last listed it (DATOMS List Sites). A field the source
 * did not give is null, never a guess. Global admin information: all-projects admins only.
 */
export const adminSourceSiteSchema = z.object({
  id: z.uuid(),
  sourceSystem: z.string().max(100),
  /** The site id exactly as the source gives it. */
  externalId: z.string().max(300),
  name: orNull(boundedText),
  /** The source's site type (DATOMS `category_id` / `category_name`): a site type, not an asset category. */
  siteTypeId: orNull(z.string().max(100)),
  siteTypeName: orNull(boundedText),
  /** As reported: a pair, or both null. */
  latitude: orNull(latitudeSchema),
  longitude: orNull(longitudeSchema),
  firstSeenAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  /** The source stopped listing the site (the safe retire rule); the row is kept. */
  retiredAt: orNull(z.iso.datetime()),
  /** The link in force, or null when the site is linked to no project. */
  link: orNull(adminSourceSiteLinkSchema),
  /** Assets that report this site and are not retired, `kind = physical` only (ADR 0009). A count of records. */
  assetCount: z.number().int().min(0),
  /**
   * `POST /admin/source-sites/{id}/retire` would be accepted now: the record is not retired and the site was missing from
   * the last `catalogue.retire_after_misses` complete site lists, the worker's own rule, the newest read in the last 24 hours
   * (docs/07 section 6, D21-06j).
   * Always sent; optional only for older clients (additive).
   */
  retirable: z.boolean().optional(),
});
export type AdminSourceSite = z.infer<typeof adminSourceSiteSchema>;

export const adminSourceSitePageSchema = pageSchema(adminSourceSiteSchema);
export type AdminSourceSitePage = z.infer<typeof adminSourceSitePageSchema>;

/** Query of GET /v1/admin/source-sites, sorted by name (sites without a name last), then id. */
export const adminSourceSiteListQuerySchema = cursorPageQuerySchema.extend({
  cursor: sourceNameCursorSchema,
  /**
   * `active` (default): not retired; `missing`: the active ones the source no longer lists, exactly those with
   * `retirable: true` (Q300); `retired`: only retired; `all`.
   */
  status: z.enum(['active', 'missing', 'retired', 'all']).default('active'),
  /** `true`: only sites with a link in force; `false`: only those without. */
  linked: z.enum(['true', 'false']).optional(),
  /** Name or site id, case-insensitive, anywhere in the text (`%` and `_` are literal). */
  q: safeLabel(100).optional(),
});
export type AdminSourceSiteListQuery = z.infer<typeof adminSourceSiteListQuerySchema>;

export const adminSourceSiteParamsSchema = z.object({ id: lowerUuid });

/**
 * POST /v1/admin/source-sites/{id}/retire. `reason` is kept in the audit log only. `expectedProjectId` is optional, like
 * `expectedProjects` of the asset move: the project of the link the caller was shown (`link.projectId` of the list item,
 * also when that link is retired; null: no link). When the link in force is another one by now, the call is a 409
 * `source_site_project_changed` and nothing changes. Strict, so a misspelt name is a 422 and not a call without the check.
 */
export const adminSourceSiteRetireSchema = z.strictObject({
  reason: safeLabel(500).optional(),
  expectedProjectId: orNull(lowerUuid).optional(),
});
export type AdminSourceSiteRetire = z.infer<typeof adminSourceSiteRetireSchema>;
