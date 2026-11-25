import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema } from '../paging.js';
import { safeLabel, safeText } from '../safe-text.js';

// Admin users, group-to-role mapping and project assignment (S2-06, docs/10, docs/08). All of it needs
// `admin.users.manage`. Roles and permissions themselves are reference data changed by migrations.

// A property that can be null is written as a union here, not `.nullable()`, wherever it sits below
// the top level of a response: that renders as `anyOf` in OpenAPI (see apps/api common/http/dto.ts).
const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
// A bare `z.string()` in that union is rendered as `type: ["string", "null"]`; a length bound keeps `anyOf`.
const boundedText = z.string().max(600);

/** A role code as stored in access.role (a lower-case word with underscores). The API checks it exists. */
export const roleCodeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,49}$/, 'Must be a role code such as "viewer".');

/**
 * A UUID that is lower-cased on the way in. `z.uuid()` accepts upper-case hex, and the API compares ids as
 * strings (self-deactivation check, audit targets, the access-changed signal), so every id that comes from
 * a client is normalised at the boundary. Use it for inputs only; responses always hold lower-case ids.
 */
const lowerUuid = z.uuid().toLowerCase();

/** An Entra object id (user or group): a GUID. Stored and compared in lower case. */
export const entraIdSchema = lowerUuid;

// ---- Users ----

/** One group in a user's last token, with the roles its mapping gives (empty when it is not mapped). */
export const adminUserGroupSchema = z.object({
  groupId: z.uuid(),
  groupName: orNull(boundedText),
  /** Roles of the `access.group_role` rows for this group. Empty: the group is in the token but not mapped. */
  roles: z.array(roleCodeSchema),
});
export type AdminUserGroup = z.infer<typeof adminUserGroupSchema>;

/**
 * A user Nexus has seen sign in. `roles` is what the user holds now by their last token: the direct roles
 * plus the roles of the mapped groups of that token. The next token can differ, because Entra group
 * membership is read only from tokens (ADR 0008).
 */
export const adminUserSchema = z.object({
  id: z.uuid(),
  entraOid: z.uuid(),
  displayName: orNull(boundedText),
  email: orNull(boundedText),
  jobTitle: orNull(boundedText),
  isActive: z.boolean(),
  /** The last time the API processed a token of this user (at most a few minutes old). Null if never. */
  lastSeenAt: orNull(z.iso.datetime()),
  createdAt: z.iso.datetime(),
  /** Roles granted to the user directly (access.user_role). */
  directRoles: z.array(roleCodeSchema),
  /** Direct roles plus the roles of the mapped groups in the last token. */
  roles: z.array(roleCodeSchema),
  /** Groups of the last token (the groups assigned to the application). */
  groups: z.array(adminUserGroupSchema),
  /** When this set of groups was first seen; null for a user who signed in before Nexus stored groups. */
  groupsSeenAt: orNull(z.iso.datetime()),
});
export type AdminUser = z.infer<typeof adminUserSchema>;

/** A project granted straight to a user (access.project_access with `user_id`). */
export const adminUserProjectGrantSchema = z.object({
  /** The `access.project_access` id: what DELETE /admin/project-access/{id} takes. */
  id: z.uuid(),
  projectId: z.uuid(),
  projectName: boundedText,
  projectCode: orNull(boundedText),
  projectRetired: z.boolean(),
  grantedAt: z.iso.datetime(),
});

export const adminUserDetailSchema = adminUserSchema.extend({
  /** Projects granted to this user directly. Projects granted through a group are in the group's grants. */
  projectAccess: z.array(adminUserProjectGrantSchema),
});
export type AdminUserDetail = z.infer<typeof adminUserDetailSchema>;

/** Query of GET /v1/admin/users. `q` searches name and email; sorted by name (then email), then id. */
export const adminUserListQuerySchema = cursorPageQuerySchema.extend({
  q: safeText(100).optional(),
  active: z.enum(['true', 'false']).optional(),
});
export type AdminUserListQuery = z.infer<typeof adminUserListQuerySchema>;

export const adminUserPageSchema = pageSchema(adminUserSchema);
export type AdminUserPage = z.infer<typeof adminUserPageSchema>;

export const adminUserParamsSchema = z.object({ userId: lowerUuid });
export const adminUserRoleParamsSchema = z.object({ userId: lowerUuid, roleCode: roleCodeSchema });

/** PATCH /v1/admin/users/{userId}: activate or deactivate. Users are never deleted. */
export const adminUserUpdateSchema = z.object({ isActive: z.boolean() });
export type AdminUserUpdate = z.infer<typeof adminUserUpdateSchema>;

/** POST /v1/admin/users/{userId}/roles: grant a role to the user directly. */
export const adminUserRoleGrantSchema = z.object({ roleCode: roleCodeSchema });
export type AdminUserRoleGrant = z.infer<typeof adminUserRoleGrantSchema>;

// ---- Group to role mappings ----

export const adminGroupRoleSchema = z.object({
  groupId: z.uuid(),
  roleCode: roleCodeSchema,
  /** The name an admin typed; Entra is not asked for it (ADR 0008). */
  groupName: orNull(boundedText),
  createdAt: z.iso.datetime(),
  createdBy: orNull(z.object({ userId: z.uuid(), displayName: orNull(boundedText) })),
  /** Whether any user's last token carried this group. false: check that the group is assigned to the app (docs/08 section 1). */
  seenInToken: z.boolean(),
  /** How many users' last token carried this group. */
  seenUserCount: z.number().int().min(0),
});
export type AdminGroupRole = z.infer<typeof adminGroupRoleSchema>;

/** Query of GET /v1/admin/group-roles, sorted by group name, group id, role. */
export const adminGroupRoleListQuerySchema = cursorPageQuerySchema.extend({
  q: safeText(100).optional(),
  roleCode: roleCodeSchema.optional(),
  /** `true`: only mappings no token has carried; `false`: only those that have. */
  unseen: z.enum(['true', 'false']).optional(),
});
export type AdminGroupRoleListQuery = z.infer<typeof adminGroupRoleListQuerySchema>;

export const adminGroupRolePageSchema = pageSchema(adminGroupRoleSchema);
export type AdminGroupRolePage = z.infer<typeof adminGroupRolePageSchema>;

/** POST /v1/admin/group-roles. A group can hold several roles (one mapping each). */
export const adminGroupRoleCreateSchema = z.object({
  groupId: entraIdSchema,
  roleCode: roleCodeSchema,
  /** Optional label for the admin screen. Without it, the name of another mapping of the same group is reused. */
  groupName: safeLabel(200).optional(),
});
export type AdminGroupRoleCreate = z.infer<typeof adminGroupRoleCreateSchema>;

export const adminGroupRoleParamsSchema = z.object({
  groupId: entraIdSchema,
  roleCode: roleCodeSchema,
});

// ---- Project access ----

export const adminProjectAccessSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  projectName: boundedText,
  projectCode: orNull(boundedText),
  projectRetired: z.boolean(),
  subjectType: z.enum(['user', 'group']),
  /** Set when `subjectType` is `user`. */
  userId: orNull(z.uuid()),
  userDisplayName: orNull(boundedText),
  userEmail: orNull(boundedText),
  /** Set when `subjectType` is `group`. */
  groupId: orNull(z.uuid()),
  /** The admin-typed name of the group from its role mapping, if it has one. */
  groupName: orNull(boundedText),
  grantedBy: orNull(z.uuid()),
  grantedAt: z.iso.datetime(),
});
export type AdminProjectAccess = z.infer<typeof adminProjectAccessSchema>;

/** Query of GET /v1/admin/project-access, newest grant first. */
export const adminProjectAccessListQuerySchema = cursorPageQuerySchema.extend({
  projectId: lowerUuid.optional(),
  userId: lowerUuid.optional(),
  groupId: entraIdSchema.optional(),
});
export type AdminProjectAccessListQuery = z.infer<typeof adminProjectAccessListQuerySchema>;

export const adminProjectAccessPageSchema = pageSchema(adminProjectAccessSchema);
export type AdminProjectAccessPage = z.infer<typeof adminProjectAccessPageSchema>;

/** POST /v1/admin/project-access: grant one project to a user (`userId`) or to a group (`groupId`), exactly one. */
export const adminProjectAccessCreateSchema = z
  .object({
    projectId: lowerUuid,
    userId: lowerUuid.optional(),
    groupId: entraIdSchema.optional(),
  })
  .refine((v) => (v.userId === undefined) !== (v.groupId === undefined), {
    message: 'Give exactly one of userId and groupId.',
    path: ['userId'],
  });
export type AdminProjectAccessCreate = z.infer<typeof adminProjectAccessCreateSchema>;

export const adminProjectAccessParamsSchema = z.object({ id: lowerUuid });
