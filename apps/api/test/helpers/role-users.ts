import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { isPermissionKey, type PermissionKey } from '@nexus/shared';
import { createLocalJWKSet } from 'jose';
import pg from 'pg';
import { AppModule } from '../../src/app.module.js';
import { JWT_KEY_RESOLVER } from '../../src/common/auth/entra-jwt.guard.js';
import { DB, STATEMENT_TIMEOUT_MS } from '../../src/common/db/database.module.js';
import { configureApp } from '../../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../../src/config/env.js';
import { makeKeys, signToken, TEST_ENV, type TestKeys } from './auth.js';

/**
 * One test user per role, signed in through the real Entra path (S7-04).
 *
 * The app runs with AUTH_MODE=entra against a per-file test database: EntraJwtGuard, the access directory,
 * the permission guard and the project-scope guard are the production ones. Only the JWKS is replaced by a
 * local key pair (never a real Entra key; the tenant and client ids are the fake ones of `TEST_ENV`).
 *
 * Roles are read from the database (`access.role`, `access.role_permission`, as the migrations seed them), not
 * from a list in the test: each role gets its own made-up Entra group, mapped in `access.group_role`, and a
 * user whose token carries that group. A role added by a migration gets a test user without a test change.
 */

/** A seeded role as the database holds it. */
export interface SeededRole {
  code: string;
  allProjects: boolean;
  permissions: ReadonlySet<PermissionKey>;
}

/** Someone who calls the API in the tests. */
export interface Principal {
  /** The role code, or a label for the extra principals (`(no role)`, `(inactive)`). */
  key: string;
  /** The seeded role, or null for a signed-in user with no Nexus role. */
  role: SeededRole | null;
  /** False for the deactivated user (every route but the public ones is 403). */
  active: boolean;
  oid: string;
  groupId: string | null;
  token: string;
}

export interface RoleUsersApp {
  app: NestFastifyApplication;
  apiDb: Database;
  roles: SeededRole[];
  /** One per seeded role, in role-code order. */
  users: Principal[];
  /** Signed in, active, but in no Nexus group: only `@AnySignedIn` routes answer. */
  noRole: Principal;
  /** A deactivated user (role: the last seeded role); every non-public route is 403. */
  inactive: Principal;
  /** Grants `projectId` to the group of every role that does not see all projects. */
  grantScopedRoles: (projectId: string) => Promise<void>;
  /** `access.app_user.id` of a principal (signs in once if needed). */
  userId: (p: Principal) => Promise<string>;
  close: () => Promise<void>;
}

/** Made-up ids of the test users and groups (obviously fake, never a real Entra id). */
const testOid = (n: number): string => `cccccccc-7704-4000-8000-${String(n).padStart(12, '0')}`;
export const testGroupId = (n: number): string =>
  `bbbbbbbb-7704-4000-8000-${String(n).padStart(12, '0')}`;

export async function readSeededRoles(admin: pg.Client): Promise<SeededRole[]> {
  const { rows } = await admin.query<{ code: string; all_projects: boolean; keys: string[] }>(
    `SELECT r.code, r.all_projects,
            coalesce(array_agg(rp.permission_key ORDER BY rp.permission_key)
                     FILTER (WHERE rp.permission_key IS NOT NULL), '{}') AS keys
       FROM access.role r
       LEFT JOIN access.role_permission rp ON rp.role_code = r.code
      GROUP BY r.code, r.all_projects
      ORDER BY r.code`,
  );
  return rows.map((r) => {
    const unknown = r.keys.filter((k) => !isPermissionKey(k));
    if (unknown.length > 0) {
      throw new Error(`role ${r.code} holds keys missing from PERMISSION_KEYS: ${unknown.join()}`);
    }
    return {
      code: r.code,
      allProjects: r.all_projects,
      permissions: new Set(r.keys as PermissionKey[]),
    };
  });
}

/**
 * The real application (Entra mode) on `adminUrl`, with a signed-in user per seeded role. The API's own
 * queries run as `nexus_api` (SET ROLE), so a missing grant fails as it would in Azure.
 */
export async function createRoleUsersApp(
  adminUrl: string,
  admin: pg.Client,
): Promise<RoleUsersApp> {
  const keys: TestKeys = await makeKeys('s7-04-matrix');
  const config = loadConfig({ ...TEST_ENV, DATABASE_URL: adminUrl });
  const apiDb = createDatabase({
    url: adminUrl,
    applicationName: 'test-permission-matrix',
    sessionRole: 'nexus_api',
    poolMax: 6,
    statementTimeoutMs: STATEMENT_TIMEOUT_MS,
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(DB)
    .useValue(apiDb)
    .overrideProvider(JWT_KEY_RESOLVER)
    .useValue(createLocalJWKSet({ keys: [keys.publicJwk] }))
    .compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config));
  configureApp(app);
  await applySecurity(app, config);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  const roles = await readSeededRoles(admin);
  const sign = (oid: string, groupId: string | null, name: string): Promise<string> =>
    signToken({
      keys,
      claims: {
        oid,
        name,
        preferred_username: `${name.replace(/\W+/g, '.').toLowerCase()}@innovo.example`,
        groups: groupId ? [groupId] : [],
      },
    });

  const users: Principal[] = [];
  let n = 0;
  for (const role of roles) {
    n += 1;
    const groupId = testGroupId(n);
    await admin.query(
      `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, $2, $3)`,
      [groupId, role.code, `S7-04 test: ${role.code}`],
    );
    const oid = testOid(n);
    users.push({
      key: role.code,
      role,
      active: true,
      oid,
      groupId,
      token: await sign(oid, groupId, `S7-04 ${role.code}`),
    });
  }
  const noRoleOid = testOid(90);
  const noRole: Principal = {
    key: '(no role)',
    role: null,
    active: true,
    oid: noRoleOid,
    groupId: testGroupId(90),
    // A group that is not mapped to any role, like an Innovo account in some unrelated group.
    token: await sign(noRoleOid, testGroupId(90), 'S7-04 no role'),
  };
  const last = users[users.length - 1];
  if (!last) throw new Error('no roles seeded in access.role');
  const inactiveOid = testOid(91);
  const inactive: Principal = {
    key: '(inactive)',
    role: last.role,
    active: false,
    oid: inactiveOid,
    groupId: last.groupId,
    token: await sign(inactiveOid, last.groupId, 'S7-04 inactive'),
  };

  const userIds = new Map<string, string>();
  const userId = async (p: Principal): Promise<string> => {
    const known = userIds.get(p.oid);
    if (known) return known;
    const found = await admin.query<{ id: string }>(
      `SELECT id FROM access.app_user WHERE entra_oid = $1`,
      [p.oid],
    );
    let id = found.rows[0]?.id;
    if (!id) {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${p.token}` },
      });
      if (res.statusCode !== 200) throw new Error(`${p.key} cannot sign in: ${res.statusCode}`);
      id = res.json<{ id: string }>().id;
    }
    userIds.set(p.oid, id);
    return id;
  };
  // The inactive user signs in once (creating the row), then is deactivated as an admin would (never deleted).
  await userId(inactive);
  await admin.query(`UPDATE access.app_user SET is_active = false WHERE entra_oid = $1`, [
    inactive.oid,
  ]);

  return {
    app,
    apiDb,
    roles,
    users,
    noRole,
    inactive,
    userId,
    grantScopedRoles: async (projectId) => {
      for (const u of users) {
        if (u.role?.allProjects || !u.groupId) continue;
        await admin.query(
          `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING`,
          [projectId, u.groupId],
        );
      }
    },
    close: async () => {
      await app.close();
    },
  };
}
