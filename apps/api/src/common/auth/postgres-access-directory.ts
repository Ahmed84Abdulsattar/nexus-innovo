import { isIP } from 'node:net';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  isAdminWidePermissionKey,
  isPermissionKey,
  ROLE_CODES,
  type PermissionKey,
  type RoleCode,
} from '@nexus/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { AuditWriter } from '../audit/audit-writer.js';
import { DB } from '../db/database.module.js';
import {
  type AccessContext,
  type AccessDirectory,
  DEFAULT_SIGN_IN_GAP_MINUTES,
  type SignedInIdentity,
} from './access-context.js';

const uuid = z.uuid();

/** Most group ids stored per user (the token lists only the groups assigned to the application). */
const MAX_STORED_GROUPS = 200;

/** Valid, lower-case, sorted, without duplicates: the form stored in access.app_user.last_group_ids. */
export function normalizeGroupIds(groupIds: string[]): string[] {
  return [...new Set(groupIds.filter((g) => uuid.safeParse(g).success).map((g) => g.toLowerCase()))]
    .sort()
    .slice(0, MAX_STORED_GROUPS);
}

/**
 * The access schema in Postgres (docs/06, docs/08 section 2). Connects as the nexus_api role, which
 * may write access.app_user and audit.log but not roles or permissions.
 */
@Injectable()
export class PostgresAccessDirectory implements AccessDirectory {
  private readonly logger = new Logger(PostgresAccessDirectory.name);

  /**
   * `audit` is the application's single AuditWriter (one writeFailures metric); tests may omit it.
   * `authMode` 'dev' marks every sign-in row as a local development sign-in.
   */
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditWriter = new AuditWriter(db),
    private readonly authMode: 'entra' | 'dev' = 'entra',
  ) {}

  async upsertUser(identity: SignedInIdentity): Promise<{ userId: string; isActive: boolean }> {
    // Users are matched by oid only (never by email). A name or email that the token lacks keeps
    // its stored value. `new_session` is computed from the PREVIOUS last_seen_at, in the same statement.
    const gapMinutes = await this.signInGapMinutes();
    const groups = normalizeGroupIds(identity.groupIds);
    const { rows } = await sql<{ id: string; is_active: boolean; new_session: boolean }>`
      WITH previous AS (
        SELECT last_seen_at FROM access.app_user WHERE entra_oid = ${identity.oid}::uuid
      )
      INSERT INTO access.app_user (entra_oid, tenant_id, email, display_name, last_seen_at,
                                   last_group_ids, groups_seen_at)
      VALUES (${identity.oid}::uuid, ${identity.tenantId}::uuid, ${identity.email ?? null},
              ${identity.displayName ?? null}, now(), ${groups}::uuid[], now())
      ON CONFLICT (entra_oid) DO UPDATE SET
        email        = COALESCE(EXCLUDED.email, access.app_user.email),
        display_name = COALESCE(EXCLUDED.display_name, access.app_user.display_name),
        last_seen_at = now(),
        -- D5: the groups of the last token, for the admin users list only. groups_seen_at moves only
        -- when the set changes. This row is already written on a cache miss, so it adds no write.
        last_group_ids = EXCLUDED.last_group_ids,
        groups_seen_at = CASE WHEN access.app_user.last_group_ids IS DISTINCT FROM EXCLUDED.last_group_ids
                              THEN now() ELSE access.app_user.groups_seen_at END
      WHERE access.app_user.is_active
      RETURNING id, is_active,
        coalesce((SELECT last_seen_at FROM previous) < now() - make_interval(mins => ${gapMinutes}), true)
          AS new_session`.execute(this.db);
    const row = rows[0];
    if (!row) {
      // The conflict branch skips deactivated users (no write for them): read the flag instead.
      const existing = await this.db
        .selectFrom('access.app_user')
        .select(['id', 'is_active'])
        .where('entra_oid', '=', identity.oid)
        .executeTakeFirst();
      if (!existing) throw new Error('access.app_user upsert returned no row');
      return { userId: existing.id, isActive: existing.is_active };
    }

    if (row.is_active && row.new_session) await this.auditSignIn(row.id, identity);
    return { userId: row.id, isActive: row.is_active };
  }

  async isUserActive(userId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('access.app_user')
      .select('is_active')
      .where('id', '=', userId)
      .executeTakeFirst();
    return row?.is_active === true;
  }

  async loadAccess(userId: string, groupIds: string[]): Promise<AccessContext> {
    // The token is not trusted to be well formed: only UUIDs reach the uuid[] cast.
    const groups = [
      ...new Set(groupIds.filter((g) => uuid.safeParse(g).success).map((g) => g.toLowerCase())),
    ];

    // One statement = one snapshot, so roles, permissions and projects always agree with each other.
    const { rows } = await sql<{
      roles: string[];
      permissions: string[];
      all_projects: boolean;
      project_ids: string[];
    }>`
      WITH my_roles AS (
        SELECT r AS code FROM access.user_roles(${userId}::uuid, ${groups}::uuid[]) AS r
      ), flags AS (
        SELECT coalesce(bool_or(role.all_projects), false) AS all_projects
        FROM access.role role JOIN my_roles ON my_roles.code = role.code
      )
      SELECT
        coalesce((SELECT array_agg(code ORDER BY code) FROM my_roles), '{}') AS roles,
        coalesce((SELECT array_agg(DISTINCT rp.permission_key ORDER BY rp.permission_key)
                  FROM access.role_permission rp JOIN my_roles ON my_roles.code = rp.role_code), '{}') AS permissions,
        (SELECT all_projects FROM flags) AS all_projects,
        CASE WHEN (SELECT all_projects FROM flags) THEN '{}'::uuid[]
             ELSE coalesce(ARRAY(SELECT access.user_project_ids(${userId}::uuid, ${groups}::uuid[])), '{}') END AS project_ids`.execute(
      this.db,
    );
    const row = rows[0];
    if (!row) throw new Error('access query returned no row');

    let permissions = row.permissions.filter(isPermissionKey);
    if (!row.all_projects && permissions.some(isAdminWidePermissionKey)) {
      // Q115 runtime backstop: the database refuses an admin-wide key for a role without all projects (migration
      // 0022), but a disabled trigger must still not open admin-wide routes to a scoped user. Role codes only.
      permissions = permissions.filter((p) => !isAdminWidePermissionKey(p));
      this.logger.warn(
        `Q115: admin-wide permissions dropped for a user without all projects; roles: ${row.roles.join(', ')}`,
      );
    }

    return {
      userId,
      roles: row.roles.filter((r): r is RoleCode => (ROLE_CODES as readonly string[]).includes(r)),
      permissions: new Set<PermissionKey>(permissions),
      allProjects: row.all_projects,
      projectIds: new Set(row.project_ids.map((id) => id.toLowerCase())),
    };
  }

  /** How many sign-in audit writes failed since start (the log line has event=audit.write_failed). */
  get auditWriteFailures(): number {
    return this.audit.writeFailures;
  }

  private gapCache: { minutes: number; readAt: number } | undefined;

  /**
   * core.setting 'audit.sign_in_gap_minutes' (default 60, docs/08 section 2 step 6), cached for 60 s like
   * a setting should be. A missing or unreadable value falls back to the default.
   * TODO(Q38): switch to the Entra session id (sid) if S0-04 confirms tokens carry it.
   */
  private async signInGapMinutes(): Promise<number> {
    const now = Date.now();
    if (this.gapCache && now - this.gapCache.readAt < 60_000) return this.gapCache.minutes;
    let minutes = DEFAULT_SIGN_IN_GAP_MINUTES;
    try {
      const row = await this.db
        .selectFrom('core.setting')
        .select('value')
        .where('key', '=', 'audit.sign_in_gap_minutes')
        .executeTakeFirst();
      const n = Number(row?.value);
      if (Number.isFinite(n) && n >= 1 && n <= 10_080) minutes = Math.round(n);
      else if (row !== undefined)
        this.logger.warn('audit.sign_in_gap_minutes is not a number from 1 to 10080; using 60');
    } catch (error) {
      this.logger.warn(
        `could not read audit.sign_in_gap_minutes: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.gapCache = { minutes, readAt: now };
    return minutes;
  }

  /**
   * The sign-in audit row (docs/08 section 2, step 6; Q29 c), written by the shared AuditWriter. Written
   * when the access cache misses and the user's previous last_seen_at is older than the gap setting,
   * because a bearer-token API has no session of its own. A failed audit write does not lock everybody
   * out (a missing partition is an operations problem for the maintenance job), but it is counted and
   * logged as a structured event that an alert can match: event=audit.write_failed.
   */
  private async auditSignIn(userId: string, identity: SignedInIdentity): Promise<void> {
    const req = identity.request;
    await this.audit.recordStandalone(
      {
        action: 'auth.sign_in',
        target: { type: 'app_user', id: userId },
        details: {
          groupCount: identity.groupIds.length,
          ...(this.authMode === 'dev' ? { authMode: 'dev' as const } : {}),
        },
      },
      {
        actor: {
          userId,
          oid: identity.oid,
          ...(identity.displayName ? { displayName: identity.displayName } : {}),
        },
        ...(req?.ip !== undefined && isIP(req.ip) !== 0 ? { ip: req.ip } : {}),
        ...(req?.userAgent ? { userAgent: req.userAgent } : {}),
        ...(req?.correlationId ? { requestId: req.correlationId } : {}),
        ...(req?.clientCorrelationId ? { clientCorrelationId: req.clientCorrelationId } : {}),
      },
    );
  }
}
