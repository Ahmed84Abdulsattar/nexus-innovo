import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { isPermissionKey, type PermissionKey } from '@nexus/shared';
import { createLocalJWKSet } from 'jose';
import pg from 'pg';
import { createAppModule } from '../../src/app.module.js';
import { JWT_KEY_RESOLVER } from '../../src/common/auth/entra-jwt.guard.js';
import { DB, STATEMENT_TIMEOUT_MS } from '../../src/common/db/database.module.js';
import { configureApp } from '../../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../../src/config/env.js';
import { MODEL_HOST } from '../../src/modules/bim/autodesk/model-host.js';
import { mountDocs } from '../../src/openapi/setup.js';
import { makeKeys, signToken, TEST_ENV, type TestKeys } from './auth.js';
import { stubModelHost } from './fake-model-host.js';

/**
 * Test users for every role, signed in through the real Entra path (S7-04).
 *
 * The app is built as main.ts builds it (`createAppModule(config)`, `configureApp`, `applySecurity`, `mountDocs`)
 * with AUTH_MODE=entra against a per-file test database: EntraJwtGuard, the access directory, the permission
 * guard and the project-scope guard are the production ones. Only the JWKS is replaced by a local key pair (never
 * a real Entra key; tenant and client ids are the fake ones of `TEST_ENV`), and the rate limits are raised so the
 * matrix's many requests are not answered 429.
 *
 * Roles are read from the database (`access.role`, `access.role_permission`), not from a list in the test: each
 * role gets its own made-up Entra group, mapped in `access.group_role`, a user whose token carries that group,
 * and a deactivated user in the same group. A role added by a migration gets test users without a test change.
 * Extra callers: a token whose group maps to no role, a token with no `groups` claim at all, a user who holds a
 * role directly (`access.user_role`, granted projects directly), and a user whose token carries two roles.
 */

/** A role as the database holds it. */
export interface SeededRole {
  code: string;
  allProjects: boolean;
  /** access.role.is_default: the role of a user who has no other role (ADR 0024). */
  isDefault: boolean;
  permissions: ReadonlySet<PermissionKey>;
}

/** What a caller may do: the union over its roles (docs/08 section 2 step 3). */
export interface EffectiveAccess {
  allProjects: boolean;
  permissions: ReadonlySet<PermissionKey>;
}

/** Someone who calls the API in the tests. */
export interface Principal {
  /** The role code for the one-role users, else a label such as `(no role)`. */
  key: string;
  /** The roles the user holds (through groups or directly). */
  roleCodes: string[];
  /** Union of those roles; null when the user holds none (no role and no default role). */
  access: EffectiveAccess | null;
  /** False for the deactivated users (every route but the public ones is 403). */
  active: boolean;
  oid: string;
  /** Groups in the token (empty also for the token without a `groups` claim). */
  groupIds: string[];
  /** Project grants go to the user (`access.project_access.user_id`), not to a group. */
  directGrant: boolean;
  token: string;
}

export interface RoleUsersApp {
  app: NestFastifyApplication;
  apiDb: Database;
  /** Every role in `access.role`, test-only roles included. */
  roles: SeededRole[];
  /** One active user per role (role-code order). */
  users: Principal[];
  /** One deactivated user per role, in the role's group. */
  inactive: Principal[];
  /** Token with a group that maps to no role. */
  noRole: Principal;
  /** Token with no `groups` claim. */
  noGroups: Principal;
  /** Holds `directRole` through `access.user_role`; its project grants are per user. */
  direct: Principal;
  /** Token carrying the groups of the two `unionRoles`. */
  union: Principal;
  /** Every principal, in a stable order. */
  all: () => Principal[];
  /** Routes as Fastify registered them (onRoute hook added before init), HEAD routes included. */
  fastifyRoutes: { method: string; url: string }[];
  /** Grants `projectId` to every principal that is limited to its projects and holds `permission` (default: any). */
  grantScoped: (projectId: string, permission?: PermissionKey) => Promise<void>;
  /** `access.app_user.id` of a principal (signs in once if needed). */
  userId: (p: Principal) => Promise<string>;
  close: () => Promise<void>;
}

/** Made-up ids of the test users and groups (obviously fake, never a real Entra id). */
const testOid = (n: number): string => `cccccccc-7704-4000-8000-${String(n).padStart(12, '0')}`;
export const testGroupId = (n: number): string =>
  `bbbbbbbb-7704-4000-8000-${String(n).padStart(12, '0')}`;

export async function readSeededRoles(admin: pg.Client): Promise<SeededRole[]> {
  const { rows } = await admin.query<{
    code: string;
    all_projects: boolean;
    is_default: boolean;
    keys: string[];
  }>(
    `SELECT r.code, r.all_projects, r.is_default,
            coalesce(array_agg(rp.permission_key ORDER BY rp.permission_key)
                     FILTER (WHERE rp.permission_key IS NOT NULL), '{}') AS keys
       FROM access.role r
       LEFT JOIN access.role_permission rp ON rp.role_code = r.code
      GROUP BY r.code, r.all_projects, r.is_default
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
      isDefault: r.is_default,
      permissions: new Set(r.keys as PermissionKey[]),
    };
  });
}

function unionOf(roles: SeededRole[]): EffectiveAccess | null {
  if (roles.length === 0) return null;
  return {
    allProjects: roles.some((r) => r.allProjects),
    permissions: new Set(roles.flatMap((r) => [...r.permissions])),
  };
}

export interface RoleUsersOptions {
  /** Role held directly by the `direct` user. */
  directRole: (roles: SeededRole[]) => string;
  /** The two roles of the `union` user. */
  unionRoles: (roles: SeededRole[]) => [string, string];
}

/** The real application (Entra mode) on `adminUrl`. The API's queries run as `nexus_api` (SET ROLE). */
export async function createRoleUsersApp(
  adminUrl: string,
  admin: pg.Client,
  options: RoleUsersOptions,
): Promise<RoleUsersApp> {
  const keys: TestKeys = await makeKeys('s7-04-matrix');
  const config = loadConfig({
    ...TEST_ENV,
    DATABASE_URL: adminUrl,
    RATE_LIMIT_USER_PER_MINUTE: '100000',
    RATE_LIMIT_IP_PER_MINUTE: '1000000',
  });
  const apiDb = createDatabase({
    url: adminUrl,
    applicationName: 'test-permission-matrix',
    sessionRole: 'nexus_api',
    poolMax: 6,
    statementTimeoutMs: STATEMENT_TIMEOUT_MS,
  });
  const moduleRef = await Test.createTestingModule({ imports: [await createAppModule(config)] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(DB)
    .useValue(apiDb)
    .overrideProvider(JWT_KEY_RESOLVER)
    .useValue(createLocalJWKSet({ keys: [keys.publicJwk] }))
    // Model access (P2-38) asks the model host for a token: a stub, so the matrix never calls outside.
    .overrideProvider(MODEL_HOST)
    .useValue(stubModelHost)
    .compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config));
  const fastifyRoutes: { method: string; url: string }[] = [];
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRoute', (route) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) fastifyRoutes.push({ method, url: route.url });
    });
  // The same order as main.ts.
  configureApp(app);
  await applySecurity(app, config);
  mountDocs(app, config.appEnv);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  const roles = await readSeededRoles(admin);
  const byCode = (code: string): SeededRole => {
    const r = roles.find((x) => x.code === code);
    if (!r) throw new Error(`no role ${code}`);
    return r;
  };
  const sign = (oid: string, groupIds: string[] | undefined, name: string): Promise<string> =>
    signToken({
      keys,
      claims: {
        oid,
        name,
        preferred_username: `${name.replace(/\W+/g, '.').toLowerCase()}@innovo.example`,
        // undefined removes the claim (signToken), as for a token issued without the groups claim.
        groups: groupIds,
      },
    });

  const users: Principal[] = [];
  const inactive: Principal[] = [];
  const groupOf = new Map<string, string>();
  let n = 0;
  for (const role of roles) {
    n += 1;
    const groupId = testGroupId(n);
    groupOf.set(role.code, groupId);
    await admin.query(
      `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, $2, $3)`,
      [groupId, role.code, `S7-04 test: ${role.code}`],
    );
    const make = async (oid: string, key: string, active: boolean): Promise<Principal> => ({
      key,
      roleCodes: [role.code],
      access: unionOf([role]),
      active,
      oid,
      groupIds: [groupId],
      directGrant: false,
      token: await sign(oid, [groupId], `S7-04 ${key}`),
    });
    users.push(await make(testOid(n), role.code, true));
    inactive.push(await make(testOid(100 + n), `(inactive) ${role.code}`, false));
  }

  // A user without a role gets the default role, when the database has one (access.user_roles(), ADR 0024).
  const defaultRoles = roles.filter((r) => r.isDefault);
  const defaultCodes = defaultRoles.map((r) => r.code);
  const noRole: Principal = {
    key: '(no role)',
    roleCodes: defaultCodes,
    access: unionOf(defaultRoles),
    active: true,
    oid: testOid(90),
    groupIds: [testGroupId(90)],
    directGrant: false,
    // A group that is not mapped to any role, like an Innovo account in some unrelated group.
    token: await sign(testOid(90), [testGroupId(90)], 'S7-04 no role'),
  };
  const noGroups: Principal = {
    key: '(no groups claim)',
    roleCodes: defaultCodes,
    access: unionOf(defaultRoles),
    active: true,
    oid: testOid(91),
    groupIds: [],
    directGrant: false,
    token: await sign(testOid(91), undefined, 'S7-04 no groups claim'),
  };
  // Deactivated and without a role: the default role must not let a deactivated account in (ADR 0024).
  inactive.push({
    key: '(inactive) (no role)',
    roleCodes: defaultCodes,
    access: unionOf(defaultRoles),
    active: false,
    oid: testOid(190),
    groupIds: [testGroupId(90)],
    directGrant: false,
    token: await sign(testOid(190), [testGroupId(90)], 'S7-04 inactive no role'),
  });
  const directRole = byCode(options.directRole(roles));
  const direct: Principal = {
    key: `(direct ${directRole.code})`,
    roleCodes: [directRole.code],
    access: unionOf([directRole]),
    active: true,
    oid: testOid(92),
    groupIds: [],
    directGrant: true,
    token: await sign(testOid(92), [], 'S7-04 direct role'),
  };
  const [u1, u2] = options.unionRoles(roles).map(byCode) as [SeededRole, SeededRole];
  const union: Principal = {
    key: `(${u1.code} + ${u2.code})`,
    roleCodes: [u1.code, u2.code],
    access: unionOf([u1, u2]),
    active: true,
    oid: testOid(93),
    groupIds: [groupOf.get(u1.code)!, groupOf.get(u2.code)!],
    directGrant: false,
    token: await sign(testOid(93), [groupOf.get(u1.code)!, groupOf.get(u2.code)!], 'S7-04 two'),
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
      // Signing in creates the row (upsert by oid); a deactivated user is deactivated only afterwards.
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
  await admin.query(
    `INSERT INTO access.user_role (user_id, role_code) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [await userId(direct), directRole.code],
  );
  for (const p of inactive) {
    await admin.query(`UPDATE access.app_user SET is_active = false WHERE id = $1`, [
      await userId(p),
    ]);
  }

  const all = (): Principal[] => [...users, noRole, noGroups, direct, union, ...inactive];

  return {
    app,
    apiDb,
    roles,
    users,
    inactive,
    noRole,
    noGroups,
    direct,
    union,
    all,
    fastifyRoutes,
    userId,
    grantScoped: async (projectId, permission) => {
      for (const p of all()) {
        if (!p.access || p.access.allProjects) continue;
        if (permission && !p.access.permissions.has(permission)) continue;
        if (p.directGrant) {
          await admin.query(
            `INSERT INTO access.project_access (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [projectId, await userId(p)],
          );
          continue;
        }
        for (const g of p.groupIds) {
          await admin.query(
            `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)
               ON CONFLICT DO NOTHING`,
            [projectId, g],
          );
        }
      }
    },
    close: async () => {
      await app.close();
    },
  };
}
