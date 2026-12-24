import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  adminGroupRolePageSchema,
  adminGroupRoleSchema,
  adminProjectAccessPageSchema,
  adminProjectAccessSchema,
  adminUserDetailSchema,
  adminUserPageSchema,
  DEV_USERS,
  type AdminUser,
} from '@nexus/shared';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { AuditWriter } from '../src/common/audit/audit-writer.js';
import { AccessChangeListener } from '../src/common/auth/access-change-listener.js';
import {
  normalizeGroupIds,
  PostgresAccessDirectory,
} from '../src/common/auth/postgres-access-directory.js';
import { DB } from '../src/common/db/database.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import { AdminGroupRolesRepository } from '../src/modules/admin-access/admin-group-roles.repository.js';
import { AdminUsersRepository } from '../src/modules/admin-access/admin-users.repository.js';
import {
  AccessChangedBus,
  type AccessChanged,
} from '../src/modules/admin-access/access-changed.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

const GROUP = (n: number): string =>
  `00000000-0000-4000-8000-00000000a${String(n).padStart(3, '0')}`;
const PROJECT = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const NOBODY = '99999999-0000-4000-8000-000000000001';
const FAKE_GROUP = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a';
const FAKE_GROUP_2 = '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b';
const ADMIN_GROUP = GROUP(1);
const NON_ADMINS = ['leadership', 'project_manager', 'site_user', 'viewer'] as const;

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'admin users and roles API on PostgreSQL',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client; // superuser: setup and independent checks
    let apiDb: Database; // the nexus_api role, exactly like the API (grants are exercised for real)
    let app: NestFastifyApplication;
    let bus: AccessChangedBus;
    const tokens: Record<string, string> = {};
    const userIds: Record<string, string> = {};

    const call = (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      url: string,
      user?: string,
      body?: object,
    ) =>
      app.inject({
        method,
        url: `/v1${url}`,
        ...(user ? { headers: { authorization: `Bearer ${tokens[user]}` } } : {}),
        ...(body ? { payload: body } : {}),
      });
    const q = async (sql: string, ...args: unknown[]) => (await admin.query(sql, args)).rows;
    const auditRows = (action: string) =>
      q(`SELECT * FROM audit.log WHERE action = $1 ORDER BY id`, action);
    const auditCount = async (action: string): Promise<number> => (await auditRows(action)).length;
    const waitFor = async (check: () => Promise<boolean>, ms = 4000): Promise<void> => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error('condition not met in time');
    };
    const meRoles = async (user: string): Promise<string[]> =>
      ((await call('GET', '/me', user)).json() as { roles: string[] }).roles;

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(testDb.adminUrl);
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      apiDb = createDatabase({
        url: testDb.adminUrl,
        applicationName: 'test',
        sessionRole: 'nexus_api',
        poolMax: 8,
      });
      const config = loadConfig({
        APP_ENV: 'local',
        AUTH_MODE: 'dev',
        DATABASE_URL: testDb.adminUrl,
      });
      const moduleRef = await Test.createTestingModule({ imports: [await createAppModule(config)] })
        .overrideProvider(APP_CONFIG)
        .useValue(config)
        .overrideProvider(DB)
        .useValue(apiDb)
        .compile();
      app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config));
      configureApp(app);
      await applySecurity(app, config);
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      bus = app.get(AccessChangedBus);
      await waitFor(() => Promise.resolve(app.get(AccessChangeListener).isListening), 10_000);
      for (const u of DEV_USERS) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/dev/token',
          payload: { user: u.key },
        });
        tokens[u.key] = res.json<{ accessToken: string }>().accessToken;
        userIds[u.key] = (await call('GET', '/me', u.key)).json<{ id: string }>().id;
      }
    }, 120_000);
    afterAll(async () => {
      await app?.close(); // also destroys apiDb (the DB provider's lifecycle)
      await admin?.end();
      await testDb?.drop();
    });

    describe('who may call it', () => {
      const routes: [string, string, object | undefined][] = [
        ['GET', '/admin/users', undefined],
        ['GET', `/admin/users/${NOBODY}`, undefined],
        ['PATCH', `/admin/users/${NOBODY}`, { isActive: true }],
        ['POST', `/admin/users/${NOBODY}/roles`, { roleCode: 'viewer' }],
        ['DELETE', `/admin/users/${NOBODY}/roles/viewer`, undefined],
        ['GET', '/admin/group-roles', undefined],
        ['POST', '/admin/group-roles', { groupId: FAKE_GROUP, roleCode: 'viewer' }],
        ['DELETE', `/admin/group-roles/${FAKE_GROUP}/viewer`, undefined],
        ['GET', '/admin/project-access', undefined],
        ['POST', '/admin/project-access', { projectId: PROJECT(1), groupId: FAKE_GROUP }],
        ['DELETE', `/admin/project-access/${NOBODY}`, undefined],
      ];

      it.each(routes)('%s %s needs a token (401)', async (method, url, body) => {
        const res = await call(method as 'GET', url, undefined, body);
        expect(res.statusCode).toBe(401);
      });

      it.each(NON_ADMINS.flatMap((u) => routes.map((r) => [u, ...r] as const)))(
        '%s gets 403 on %s %s and nothing changes',
        async (user, method, url, body) => {
          const before = await q(
            `SELECT count(*)::int AS n FROM audit.log WHERE action LIKE 'access.%'`,
          );
          const res = await call(method as 'GET', url, user, body);
          expect(res.statusCode).toBe(403);
          expect(res.headers['content-type']).toContain('application/problem+json');
          expect(
            await q(`SELECT count(*)::int AS n FROM audit.log WHERE action LIKE 'access.%'`),
          ).toEqual(before);
        },
      );
    });

    describe('validation (422)', () => {
      it.each([
        ['a user id that is not a UUID', 'GET', '/admin/users/not-a-uuid', undefined],
        [
          'a bad role code in the path',
          'DELETE',
          `/admin/users/${NOBODY}/roles/Not%20A%20Role`,
          undefined,
        ],
        ['an unknown field type', 'PATCH', `/admin/users/${NOBODY}`, { isActive: 'yes' }],
        ['a missing isActive', 'PATCH', `/admin/users/${NOBODY}`, {}],
        [
          'a role code with capitals',
          'POST',
          `/admin/users/${NOBODY}/roles`,
          { roleCode: 'Admin' },
        ],
        ['limit 0', 'GET', '/admin/users?limit=0', undefined],
        ['limit 501', 'GET', '/admin/group-roles?limit=501', undefined],
        ['a bad active filter', 'GET', '/admin/users?active=maybe', undefined],
        ['a control character in q', 'GET', '/admin/users?q=a%00b', undefined],
        ['a garbage cursor', 'GET', '/admin/users?cursor=zzz', undefined],
        ['a garbage cursor on group roles', 'GET', '/admin/group-roles?cursor=zzz', undefined],
        [
          'a garbage cursor on project access',
          'GET',
          '/admin/project-access?cursor=zzz',
          undefined,
        ],
        [
          'a cursor with a bad id',
          'GET',
          `/admin/users?cursor=${Buffer.from('{"v":"a","i":"x"}').toString('base64url')}`,
          undefined,
        ],
        [
          'a group id that is not a GUID',
          'POST',
          '/admin/group-roles',
          { groupId: 'Nexus-Admins', roleCode: 'viewer' },
        ],
        [
          'a group id with a stray character',
          'POST',
          '/admin/group-roles',
          { groupId: `${FAKE_GROUP}x`, roleCode: 'viewer' },
        ],
        ['a missing role', 'POST', '/admin/group-roles', { groupId: FAKE_GROUP }],
        [
          'a zero-width character in the group name',
          'POST',
          '/admin/group-roles',
          { groupId: FAKE_GROUP, roleCode: 'viewer', groupName: 'Nexus\u200bAdmins' },
        ],
        [
          'a bidi override in the group name',
          'POST',
          '/admin/group-roles',
          { groupId: FAKE_GROUP, roleCode: 'viewer', groupName: 'abc\u202edef' },
        ],
        [
          'an unknown role',
          'POST',
          '/admin/group-roles',
          { groupId: FAKE_GROUP, roleCode: 'superhero' },
        ],
        [
          'a control character in the group name',
          'POST',
          '/admin/group-roles',
          { groupId: FAKE_GROUP, roleCode: 'viewer', groupName: 'a\u0000b' },
        ],
        [
          'an over-long group name',
          'POST',
          '/admin/group-roles',
          { groupId: FAKE_GROUP, roleCode: 'viewer', groupName: 'x'.repeat(201) },
        ],
        ['a group id in the delete path', 'DELETE', '/admin/group-roles/nope/viewer', undefined],
        ['no subject on a grant', 'POST', '/admin/project-access', { projectId: PROJECT(1) }],
        [
          'both subjects on a grant',
          'POST',
          '/admin/project-access',
          { projectId: PROJECT(1), userId: NOBODY, groupId: FAKE_GROUP },
        ],
        [
          'a bad project id on a grant',
          'POST',
          '/admin/project-access',
          { projectId: 'x', groupId: FAKE_GROUP },
        ],
        [
          'a bad group id on a grant',
          'POST',
          '/admin/project-access',
          { projectId: PROJECT(1), groupId: 'x' },
        ],
        ['a bad grant id in the path', 'DELETE', '/admin/project-access/x', undefined],
        ['a bad filter on the grant list', 'GET', '/admin/project-access?projectId=x', undefined],
      ])('%s', async (_name, method, url, body) => {
        const before = await q(
          `SELECT count(*)::int AS n FROM audit.log WHERE action LIKE 'access.%'`,
        );
        const res = await call(method as 'GET', url, 'admin', body);
        expect(res.statusCode, res.body).toBe(422);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(
          await q(`SELECT count(*)::int AS n FROM audit.log WHERE action LIKE 'access.%'`),
        ).toEqual(before);
      });

      it('answers an unknown role on a user with 422, and an unknown user with 404', async () => {
        expect(
          (
            await call('POST', `/admin/users/${userIds['viewer']}/roles`, 'admin', {
              roleCode: 'superhero',
            })
          ).statusCode,
        ).toBe(422);
        expect(
          (await call('POST', `/admin/users/${NOBODY}/roles`, 'admin', { roleCode: 'viewer' }))
            .statusCode,
        ).toBe(404);
        expect((await call('GET', `/admin/users/${NOBODY}`, 'admin')).statusCode).toBe(404);
        expect(
          (await call('PATCH', `/admin/users/${NOBODY}`, 'admin', { isActive: false })).statusCode,
        ).toBe(404);
      });
    });

    describe('users', () => {
      it('lists the users who signed in, with roles, groups and last seen', async () => {
        const res = await call('GET', '/admin/users?limit=500', 'admin');
        expect(res.statusCode, res.body).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        const page = adminUserPageSchema.parse(res.json());
        expect(page.nextCursor).toBeNull();
        const byKey = Object.fromEntries(
          DEV_USERS.map((u) => [u.key, page.items.find((i) => i.entraOid === u.oid)]),
        ) as Record<string, AdminUser | undefined>;
        for (const u of DEV_USERS) {
          const item = byKey[u.key];
          expect(item, u.key).toBeDefined();
          expect(item).toMatchObject({
            id: userIds[u.key],
            displayName: u.name,
            email: u.email,
            isActive: true,
            directRoles: [],
            roles: [u.key],
          });
          expect(item!.lastSeenAt).not.toBeNull();
          expect(item!.groupsSeenAt).not.toBeNull();
          expect(item!.groups).toEqual([
            {
              groupId: u.groupId,
              groupName: expect.stringContaining('Demo: Nexus-') as unknown,
              roles: [u.key],
            },
          ]);
        }
      });

      it('keeps at most 200 groups: lower-case, sorted, junk dropped', () => {
        const ids = Array.from(
          { length: 250 },
          (_, i) => `ABCDEF00-0000-4000-8000-${String(250 - i).padStart(12, '0')}`,
        );
        const kept = normalizeGroupIds([...ids, 'not-a-guid']);
        expect(kept).toHaveLength(200);
        expect(kept).toEqual([...kept].sort());
        expect(kept.every((g) => g === g.toLowerCase())).toBe(true);
        expect(kept).not.toContain('not-a-guid');
        // The first 200 of the sorted set are kept (001 .. 200), not the first 200 received.
        expect(kept[0]).toBe('abcdef00-0000-4000-8000-000000000001');
        expect(kept[199]).toBe('abcdef00-0000-4000-8000-000000000200');
      });

      it('stores the groups of the last token only when they change (D5)', async () => {
        const directory = new PostgresAccessDirectory(apiDb, new AuditWriter(apiDb));
        const oid = '00000000-0000-4000-8000-00000000d0aa';
        const tenant = '00000000-0000-4000-8000-0000000000aa';
        const seen = async () =>
          (
            await q(
              `SELECT last_group_ids::text[] AS g, groups_seen_at FROM access.app_user WHERE entra_oid = $1`,
              oid,
            )
          )[0] as {
            g: string[];
            groups_seen_at: Date;
          };
        await directory.upsertUser({
          oid,
          tenantId: tenant,
          groupIds: [FAKE_GROUP_2.toUpperCase(), FAKE_GROUP, FAKE_GROUP, 'not-a-guid'],
        });
        const first = await seen();
        expect(first.g).toEqual([FAKE_GROUP, FAKE_GROUP_2]); // lower-case, sorted, no duplicates, no junk
        await new Promise((r) => setTimeout(r, 15));
        await directory.upsertUser({ oid, tenantId: tenant, groupIds: [FAKE_GROUP_2, FAKE_GROUP] });
        expect((await seen()).groups_seen_at).toEqual(first.groups_seen_at); // same set: not moved
        await directory.upsertUser({ oid, tenantId: tenant, groupIds: [FAKE_GROUP] });
        const changed = await seen();
        expect(changed.g).toEqual([FAKE_GROUP]);
        expect(changed.groups_seen_at.getTime()).toBeGreaterThan(first.groups_seen_at.getTime());
        await q(`DELETE FROM access.app_user WHERE entra_oid = $1`, oid);
      });

      it('searches name and email (case-insensitive, % and _ are literal)', async () => {
        const find = async (qs: string) =>
          adminUserPageSchema.parse((await call('GET', `/admin/users?q=${qs}`, 'admin')).json())
            .items;
        expect((await find('demo%20site')).map((i) => i.entraOid)).toEqual([DEV_USERS[3].oid]);
        expect((await find('VIEWER%40NEXUS')).map((i) => i.entraOid)).toEqual([DEV_USERS[4].oid]);
        expect(await find('%25')).toEqual([]);
        expect(await find('demo_site')).toEqual([]);
        expect((await find('nexus.local')).length).toBe(5);
      });

      it('pages by cursor without gaps or repeats', async () => {
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const res = await call(
            'GET',
            `/admin/users?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
            'admin',
          );
          const page = adminUserPageSchema.parse(res.json());
          expect(page.items.length).toBeLessThanOrEqual(2);
          seen.push(...page.items.map((i) => i.id));
          cursor = page.nextCursor;
          pages += 1;
        } while (cursor && pages < 10);
        expect(pages).toBe(3);
        expect(new Set(seen).size).toBe(seen.length);
        expect(seen.length).toBe(5);
        const names = adminUserPageSchema
          .parse((await call('GET', '/admin/users?limit=500', 'admin')).json())
          .items.map((i) => i.id);
        expect(seen).toEqual(names); // the same order as one big page
      });

      it('returns one user with the projects granted to them directly', async () => {
        await q(
          `INSERT INTO access.project_access (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          PROJECT(7),
          userIds['viewer'],
        );
        const res = await call('GET', `/admin/users/${userIds['viewer']}`, 'admin');
        expect(res.statusCode).toBe(200);
        const user = adminUserDetailSchema.parse(res.json());
        expect(user.roles).toEqual(['viewer']);
        expect(user.projectAccess).toEqual([
          expect.objectContaining({
            projectId: PROJECT(7),
            projectName: 'Sample project 07',
            projectCode: 'SMP-07',
            projectRetired: false,
          }),
        ]);
        await q(`DELETE FROM access.project_access WHERE user_id = $1`, userIds['viewer']);
      });

      it('filters by active flag', async () => {
        await q(`UPDATE access.app_user SET is_active = false WHERE id = $1`, userIds['viewer']);
        const inactive = adminUserPageSchema.parse(
          (await call('GET', '/admin/users?active=false', 'admin')).json(),
        );
        expect(inactive.items.map((i) => i.id)).toEqual([userIds['viewer']]);
        const active = adminUserPageSchema.parse(
          (await call('GET', '/admin/users?active=true&limit=500', 'admin')).json(),
        );
        expect(active.items.map((i) => i.id)).not.toContain(userIds['viewer']);
        await q(`UPDATE access.app_user SET is_active = true WHERE id = $1`, userIds['viewer']);
      });
    });

    describe('activate and deactivate', () => {
      it('refuses the deactivated user at once, audits it, and signals S4-02', async () => {
        expect((await call('GET', '/me', 'viewer')).statusCode).toBe(200); // cached now
        const events: AccessChanged[] = [];
        const off = bus.subscribe((e) => void events.push(e));
        const before = await auditCount('access.user_active_changed');

        const res = await call('PATCH', `/admin/users/${userIds['viewer']}`, 'admin', {
          isActive: false,
        });
        expect(res.statusCode, res.body).toBe(200);
        expect(adminUserDetailSchema.parse(res.json()).isActive).toBe(false);
        expect((await call('GET', '/me', 'viewer')).statusCode).toBe(403);

        const rows = await auditRows('access.user_active_changed');
        expect(rows).toHaveLength(before + 1);
        const row = rows.at(-1);
        expect(row).toMatchObject({
          user_id: userIds['admin'],
          target_type: 'app_user',
          target_id: userIds['viewer'],
        });
        expect(row.details).toMatchObject({
          userId: userIds['viewer'],
          before: { isActive: true },
          after: { isActive: false },
          actor: { displayName: 'Demo Admin' },
        });
        expect(events).toEqual([
          { action: 'access.user_active_changed', userIds: [userIds['viewer']], projectIds: [] },
        ]);

        // Same value again: nothing written, nothing signalled.
        expect(
          (await call('PATCH', `/admin/users/${userIds['viewer']}`, 'admin', { isActive: false }))
            .statusCode,
        ).toBe(200);
        expect(await auditCount('access.user_active_changed')).toBe(before + 1);
        expect(events).toHaveLength(1);

        const back = await call('PATCH', `/admin/users/${userIds['viewer']}`, 'admin', {
          isActive: true,
        });
        expect(adminUserDetailSchema.parse(back.json()).isActive).toBe(true);
        expect((await call('GET', '/me', 'viewer')).statusCode).toBe(200);
        expect(events).toHaveLength(2);
        off();
      });

      it('does not let an admin deactivate their own account', async () => {
        const res = await call('PATCH', `/admin/users/${userIds['admin']}`, 'admin', {
          isActive: false,
        });
        expect(res.statusCode).toBe(409);
        expect(
          (await q(`SELECT is_active FROM access.app_user WHERE id = $1`, userIds['admin']))[0],
        ).toEqual({ is_active: true });
      });
    });

    describe('direct roles', () => {
      it('grants a role that applies on the next request, and revokes it', async () => {
        expect(await meRoles('site_user')).toEqual(['site_user']); // cached
        const events: AccessChanged[] = [];
        const off = bus.subscribe((e) => void events.push(e));
        const before = await auditCount('access.user_role_changed');

        const res = await call('POST', `/admin/users/${userIds['site_user']}/roles`, 'admin', {
          roleCode: 'leadership',
        });
        expect(res.statusCode, res.body).toBe(201);
        const user = adminUserDetailSchema.parse(res.json());
        expect(user.directRoles).toEqual(['leadership']);
        expect(user.roles).toEqual(['leadership', 'site_user']);
        await waitFor(async () => (await meRoles('site_user')).includes('leadership'));
        const granted = (await auditRows('access.user_role_changed')).at(-1);
        expect(granted).toMatchObject({
          target_type: 'app_user',
          target_id: userIds['site_user'],
          user_id: userIds['admin'],
        });
        expect(granted.details).toMatchObject({
          change: 'granted',
          userId: userIds['site_user'],
          role: 'leadership',
          before: { directRoles: [] },
          after: { directRoles: ['leadership'] },
        });

        expect(
          (
            await call('POST', `/admin/users/${userIds['site_user']}/roles`, 'admin', {
              roleCode: 'leadership',
            })
          ).statusCode,
        ).toBe(409);

        expect(
          (await call('DELETE', `/admin/users/${userIds['site_user']}/roles/leadership`, 'admin'))
            .statusCode,
        ).toBe(204);
        await waitFor(async () => !(await meRoles('site_user')).includes('leadership'));
        expect(
          (await call('DELETE', `/admin/users/${userIds['site_user']}/roles/leadership`, 'admin'))
            .statusCode,
        ).toBe(404);

        expect(await auditCount('access.user_role_changed')).toBe(before + 2); // the 409 and 404 wrote nothing
        expect((await auditRows('access.user_role_changed')).at(-1)!.details).toMatchObject({
          change: 'revoked',
          before: { directRoles: ['leadership'] },
          after: { directRoles: [] },
        });
        expect(events.map((e) => e.userIds)).toEqual([
          [userIds['site_user']],
          [userIds['site_user']],
        ]);
        off();
      });

      it('refuses to revoke the last direct admin or deactivate them when no admin mapping remains (409)', async () => {
        // Make the direct admin the only admin source: remove the mapping as the database owner.
        const [a, b] = await twoDirectAdmins();
        const savedMappings = await q(`SELECT * FROM access.group_role WHERE role_code = 'admin'`);
        await q(`DELETE FROM access.group_role WHERE role_code = 'admin'`);
        try {
          expect((await revokeAdmin(a)).status).toBe('fulfilled');
          const res = await revokeAdmin(b);
          expect(res.status).toBe('rejected');
          expect(String((res as PromiseRejectedResult).reason)).toContain('without an admin');
          expect(
            await q(`SELECT 1 FROM access.user_role WHERE user_id = $1 AND role_code = 'admin'`, b),
          ).toHaveLength(1);
          await expect(
            app
              .get(AdminUsersRepository)
              .setActive(b, false, { userId: userIds['admin']!, groupIds: [] }, { actor: null }),
          ).rejects.toThrow(/without an admin/);
          expect((await q(`SELECT is_active FROM access.app_user WHERE id = $1`, b))[0]).toEqual({
            is_active: true,
          });
        } finally {
          for (const m of savedMappings) {
            await q(
              `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, $2, $3)`,
              m.entra_group_id,
              m.role_code,
              m.group_name,
            );
          }
          await q(`DELETE FROM access.app_user WHERE id IN ($1, $2)`, a, b);
        }
      });

      it('two admins revoking / deactivating the last two direct admins at the same time leave one', async () => {
        const savedMappings = await q(`SELECT * FROM access.group_role WHERE role_code = 'admin'`);
        await q(`DELETE FROM access.group_role WHERE role_code = 'admin'`);
        try {
          for (let round = 0; round < 6; round++) {
            const [a, b] = await twoDirectAdmins();
            const users = app.get(AdminUsersRepository);
            const results = await Promise.allSettled(
              round % 2 === 0
                ? [
                    users.revokeRole(a, 'admin', { actor: null }),
                    users.revokeRole(b, 'admin', { actor: null }),
                  ]
                : [
                    users.setActive(
                      a,
                      false,
                      { userId: userIds['viewer']!, groupIds: [] },
                      { actor: null },
                    ),
                    users.revokeRole(b, 'admin', { actor: null }),
                  ],
            );
            expect(results.map((r) => r.status).sort(), `round ${round}`).toEqual([
              'fulfilled',
              'rejected',
            ]);
            const left = await q(
              `SELECT count(*)::int AS n FROM access.user_role ur JOIN access.app_user u ON u.id = ur.user_id
              WHERE ur.role_code = 'admin' AND u.is_active AND u.id IN ($1, $2)`,
              a,
              b,
            );
            expect(left[0]).toEqual({ n: 1 });
            await q(`DELETE FROM access.app_user WHERE id IN ($1, $2)`, a, b);
          }
        } finally {
          for (const m of savedMappings) {
            await q(
              `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, $2, $3)`,
              m.entra_group_id,
              m.role_code,
              m.group_name,
            );
          }
        }
      });

      async function twoDirectAdmins(): Promise<[string, string]> {
        const ids: string[] = [];
        for (const n of ['x1', 'x2']) {
          const rows = await q(
            `INSERT INTO access.app_user (entra_oid, tenant_id, display_name) VALUES (gen_random_uuid(), gen_random_uuid(), $1)
           RETURNING id`,
            `Break glass ${n}`,
          );
          ids.push(rows[0].id as string);
        }
        for (const id of ids)
          await q(`INSERT INTO access.user_role (user_id, role_code) VALUES ($1, 'admin')`, id);
        return [ids[0]!, ids[1]!];
      }
      async function revokeAdmin(userId: string): Promise<PromiseSettledResult<void>> {
        return (
          await Promise.allSettled([
            app.get(AdminUsersRepository).revokeRole(userId, 'admin', { actor: null }),
          ])
        )[0]!;
      }
    });

    describe('group-to-role mapping', () => {
      it('lists the seeded mappings with whether a token carried the group', async () => {
        const res = await call('GET', '/admin/group-roles?limit=500', 'admin');
        expect(res.statusCode, res.body).toBe(200);
        const page = adminGroupRolePageSchema.parse(res.json());
        expect(page.items).toHaveLength(5);
        const admin = page.items.find((i) => i.roleCode === 'admin');
        expect(admin).toMatchObject({
          groupId: ADMIN_GROUP,
          groupName: 'Demo: Nexus-Admins',
          seenInToken: true,
          seenUserCount: 1,
          createdBy: null,
        });
      });

      it('adds a mapping, lowers the group id, copies the name, 409s a duplicate, and audits', async () => {
        const events: AccessChanged[] = [];
        const off = bus.subscribe((e) => void events.push(e));
        const before = await auditCount('access.group_role_changed');
        const res = await call('POST', '/admin/group-roles', 'admin', {
          groupId: FAKE_GROUP.toUpperCase(),
          roleCode: 'viewer',
          groupName: '  Nexus-Contractors  ',
        });
        expect(res.statusCode, res.body).toBe(201);
        expect(adminGroupRoleSchema.parse(res.json())).toMatchObject({
          groupId: FAKE_GROUP,
          roleCode: 'viewer',
          groupName: 'Nexus-Contractors',
          seenInToken: false,
          seenUserCount: 0,
          createdBy: { userId: userIds['admin'], displayName: 'Demo Admin' },
        });
        // A second role for the same group reuses the name.
        const second = await call('POST', '/admin/group-roles', 'admin', {
          groupId: FAKE_GROUP,
          roleCode: 'site_user',
        });
        expect(second.statusCode).toBe(201);
        expect(adminGroupRoleSchema.parse(second.json()).groupName).toBe('Nexus-Contractors');
        expect(
          (
            await call('POST', '/admin/group-roles', 'admin', {
              groupId: FAKE_GROUP,
              roleCode: 'viewer',
            })
          ).statusCode,
        ).toBe(409);

        const rows = await auditRows('access.group_role_changed');
        expect(rows).toHaveLength(before + 2);
        expect(rows.at(-2)).toMatchObject({
          target_type: 'group',
          target_id: FAKE_GROUP,
          user_id: userIds['admin'],
        });
        expect(rows.at(-2).details).toMatchObject({
          change: 'added',
          groupId: FAKE_GROUP,
          roleCode: 'viewer',
          before: null,
          after: { roleCode: 'viewer', groupName: 'Nexus-Contractors' },
        });
        expect(events.map((e) => [e.action, e.groupId])).toEqual([
          ['access.group_role_changed', FAKE_GROUP],
          ['access.group_role_changed', FAKE_GROUP],
        ]);

        const unseen = adminGroupRolePageSchema.parse(
          (await call('GET', '/admin/group-roles?unseen=true', 'admin')).json(),
        );
        expect(unseen.items.map((i) => i.roleCode).sort()).toEqual(['site_user', 'viewer']);
        const seen = adminGroupRolePageSchema.parse(
          (await call('GET', '/admin/group-roles?unseen=false&limit=500', 'admin')).json(),
        );
        expect(seen.items).toHaveLength(5);

        expect(
          (await call('DELETE', `/admin/group-roles/${FAKE_GROUP.toUpperCase()}/viewer`, 'admin'))
            .statusCode,
        ).toBe(204);
        expect(
          (await call('DELETE', `/admin/group-roles/${FAKE_GROUP}/site_user`, 'admin')).statusCode,
        ).toBe(204);
        expect(
          (await call('DELETE', `/admin/group-roles/${FAKE_GROUP}/site_user`, 'admin')).statusCode,
        ).toBe(404);
        const removed = (await auditRows('access.group_role_changed')).at(-1)!;
        expect(removed.details).toMatchObject({
          change: 'removed',
          before: { roleCode: 'site_user', groupName: 'Nexus-Contractors' },
          after: null,
        });
        expect(await auditCount('access.group_role_changed')).toBe(before + 4);
        off();
      });

      it('searches and filters, and pages by cursor', async () => {
        const find = async (qs: string) =>
          adminGroupRolePageSchema.parse(
            (await call('GET', `/admin/group-roles?${qs}`, 'admin')).json(),
          );
        expect((await find('q=leadership')).items.map((i) => i.roleCode)).toEqual(['leadership']);
        expect((await find(`q=${GROUP(4).slice(-8)}`)).items.map((i) => i.groupId)).toEqual([
          GROUP(4),
        ]);
        expect((await find('roleCode=viewer')).items).toHaveLength(1);
        const names: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const page = await find(`limit=2${cursor ? `&cursor=${cursor}` : ''}`);
          names.push(...page.items.map((i) => i.roleCode));
          cursor = page.nextCursor;
          pages += 1;
        } while (cursor && pages < 10);
        expect(pages).toBe(3);
        expect(names.sort()).toEqual([
          'admin',
          'leadership',
          'project_manager',
          'site_user',
          'viewer',
        ]);
      });

      it('applies a new mapping on the next request, on every instance, and removes it again', async () => {
        // The viewer's token carries the viewer group; map that group to leadership as well.
        expect(await meRoles('viewer')).toEqual(['viewer']);
        const res = await call('POST', '/admin/group-roles', 'admin', {
          groupId: GROUP(5),
          roleCode: 'leadership',
        });
        expect(res.statusCode).toBe(201);
        await waitFor(async () => (await meRoles('viewer')).includes('leadership'));
        expect(
          (await call('DELETE', `/admin/group-roles/${GROUP(5)}/leadership`, 'admin')).statusCode,
        ).toBe(204);
        await waitFor(async () => !(await meRoles('viewer')).includes('leadership'));
      });

      it('refuses to remove the last mapping that gives the admin role (409, D6)', async () => {
        const before = await auditCount('access.group_role_changed');
        const res = await call('DELETE', `/admin/group-roles/${ADMIN_GROUP}/admin`, 'admin');
        expect(res.statusCode).toBe(409);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(res.json<{ detail: string }>().detail).toContain('last mapping');
        expect(res.json()).toMatchObject({ code: 'last_admin_group_mapping' });
        expect(
          await q(
            `SELECT 1 FROM access.group_role WHERE entra_group_id = $1 AND role_code = 'admin'`,
            ADMIN_GROUP,
          ),
        ).toHaveLength(1);
        expect(await auditCount('access.group_role_changed')).toBe(before);
        expect((await call('GET', '/admin/users', 'admin')).statusCode).toBe(200); // still an admin
      });

      it('with a second admin mapping, one can go and the other cannot', async () => {
        expect(
          (
            await call('POST', '/admin/group-roles', 'admin', {
              groupId: FAKE_GROUP,
              roleCode: 'admin',
            })
          ).statusCode,
        ).toBe(201);
        expect(
          (await call('DELETE', `/admin/group-roles/${FAKE_GROUP}/admin`, 'admin')).statusCode,
        ).toBe(204);
        expect(
          (await call('DELETE', `/admin/group-roles/${ADMIN_GROUP}/admin`, 'admin')).statusCode,
        ).toBe(409);
      });

      it('two admins removing the last two admin mappings at the same time leave one', async () => {
        const repo = app.get(AdminGroupRolesRepository);
        for (let round = 0; round < 8; round++) {
          await q(
            `INSERT INTO access.group_role (entra_group_id, role_code) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`,
            FAKE_GROUP,
          );
          const results = await Promise.allSettled([
            repo.remove(ADMIN_GROUP, 'admin', { actor: null }),
            repo.remove(FAKE_GROUP, 'admin', { actor: null }),
          ]);
          expect(results.map((r) => r.status).sort(), `round ${round}`).toEqual([
            'fulfilled',
            'rejected',
          ]);
          const left = await q(
            `SELECT entra_group_id FROM access.group_role WHERE role_code = 'admin'`,
          );
          expect(left).toHaveLength(1);
          await q(
            `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, 'admin', 'Demo: Nexus-Admins') ON CONFLICT DO NOTHING`,
            ADMIN_GROUP,
          );
          await q(
            `DELETE FROM access.group_role WHERE entra_group_id = $1 AND role_code = 'admin'`,
            FAKE_GROUP,
          );
        }
      });

      it('also holds over HTTP when the callers are not the groups being removed', async () => {
        // Two requests, each removing a different admin mapping, neither of which is the caller's own group.
        await q(
          `INSERT INTO access.group_role (entra_group_id, role_code) VALUES ($1, 'admin'), ($2, 'admin')`,
          FAKE_GROUP,
          FAKE_GROUP_2,
        );
        await q(
          `DELETE FROM access.group_role WHERE entra_group_id = $1 AND role_code = 'admin'`,
          ADMIN_GROUP,
        );
        await q(
          `INSERT INTO access.user_role (user_id, role_code) VALUES ($1, 'admin')`,
          userIds['admin'],
        ); // keeps the caller an admin
        try {
          const both = await Promise.all([
            call('DELETE', `/admin/group-roles/${FAKE_GROUP}/admin`, 'admin'),
            call('DELETE', `/admin/group-roles/${FAKE_GROUP_2}/admin`, 'admin'),
          ]);
          expect(both.map((r) => r.statusCode).sort()).toEqual([204, 409]);
          expect(await q(`SELECT 1 FROM access.group_role WHERE role_code = 'admin'`)).toHaveLength(
            1,
          );
        } finally {
          await q(`DELETE FROM access.user_role WHERE user_id = $1`, userIds['admin']);
          await q(
            `DELETE FROM access.group_role WHERE entra_group_id IN ($1, $2) AND role_code = 'admin'`,
            FAKE_GROUP,
            FAKE_GROUP_2,
          );
          await q(
            `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, 'admin', 'Demo: Nexus-Admins') ON CONFLICT DO NOTHING`,
            ADMIN_GROUP,
          );
        }
      });
    });

    describe('hardening from the security review', () => {
      const restoreAdminMapping = async (): Promise<void> => {
        await q(
          `DELETE FROM access.group_role WHERE entra_group_id IN ($1, $2) AND role_code = 'admin'`,
          FAKE_GROUP,
          FAKE_GROUP_2,
        );
        await q(
          `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, 'admin', 'Demo: Nexus-Admins') ON CONFLICT DO NOTHING`,
          ADMIN_GROUP,
        );
        await q(`DELETE FROM access.user_role WHERE user_id = $1`, userIds['admin']);
      };

      it('an upper-case id of the caller cannot get around the self-deactivation check (409)', async () => {
        const own = userIds['admin']!;
        const res = await call('PATCH', `/admin/users/${own.toUpperCase()}`, 'admin', {
          isActive: false,
        });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ code: 'cannot_deactivate_self' });
        expect((await q(`SELECT is_active FROM access.app_user WHERE id = $1`, own))[0]).toEqual({
          is_active: true,
        });
      });

      it('ids typed in upper case come out lower-case in audit rows and in the signal', async () => {
        const events: AccessChanged[] = [];
        const off = bus.subscribe((e) => void events.push(e));
        const viewer = userIds['viewer']!;
        const res = await call('PATCH', `/admin/users/${viewer.toUpperCase()}`, 'admin', {
          isActive: false,
        });
        expect(res.statusCode, res.body).toBe(200);
        await call('PATCH', `/admin/users/${viewer.toUpperCase()}`, 'admin', { isActive: true });
        const grant = await call('POST', '/admin/project-access', 'admin', {
          projectId: PROJECT(4).toUpperCase(),
          userId: viewer.toUpperCase(),
        });
        expect(grant.statusCode, grant.body).toBe(201);
        const id = grant.json<{ id: string }>().id;
        expect(
          (await call('DELETE', `/admin/project-access/${id.toUpperCase()}`, 'admin')).statusCode,
        ).toBe(204);
        expect(
          await call('POST', `/admin/users/${viewer.toUpperCase()}/roles`, 'admin', {
            roleCode: 'leadership',
          }),
        ).toMatchObject({ statusCode: 201 });
        expect(
          (await call('DELETE', `/admin/users/${viewer.toUpperCase()}/roles/leadership`, 'admin'))
            .statusCode,
        ).toBe(204);
        off();

        const rows = await q(
          `SELECT target_id, details::text AS d FROM audit.log WHERE action LIKE 'access.%' AND target_id ILIKE $1 OR details::text ILIKE $2`,
          `%${viewer}%`,
          `%${viewer}%`,
        );
        expect(rows.length).toBeGreaterThanOrEqual(6);
        for (const r of rows) {
          expect(r.target_id).toBe((r.target_id as string).toLowerCase());
          expect(r.d).not.toContain(viewer.toUpperCase());
          expect(r.d).not.toContain(PROJECT(4).toUpperCase());
        }
        for (const e of events) {
          expect(e.userIds).toEqual([viewer]);
          expect(e.projectIds.every((p) => p === p.toLowerCase())).toBe(true);
        }
        expect(events).toHaveLength(6);
      });

      it('a mapping to a group nobody holds is not an admin: the phantom sequence is refused (409)', async () => {
        const added = await call('POST', '/admin/group-roles', 'admin', {
          groupId: FAKE_GROUP,
          roleCode: 'admin',
        });
        expect(added.statusCode).toBe(201);
        try {
          const res = await call('DELETE', `/admin/group-roles/${ADMIN_GROUP}/admin`, 'admin');
          expect(res.statusCode, res.body).toBe(409);
          expect(
            await q(
              `SELECT 1 FROM access.group_role WHERE entra_group_id = $1 AND role_code = 'admin'`,
              ADMIN_GROUP,
            ),
          ).toHaveLength(1);
        } finally {
          await restoreAdminMapping();
        }
      });

      it('a mapping whose group a seen active user holds does count', async () => {
        // The viewer's last token carries GROUP(5): map it to admin as well, then the demo admin group can go.
        expect(
          (
            await call('POST', '/admin/group-roles', 'admin', {
              groupId: GROUP(5),
              roleCode: 'admin',
            })
          ).statusCode,
        ).toBe(201);
        // The caller (token group a001) loses admin by this; an effective admin remains (the viewer, via GROUP(5)).
        expect(
          (await call('DELETE', `/admin/group-roles/${ADMIN_GROUP}/admin`, 'admin')).statusCode,
        ).toBe(204);
        await q(
          `DELETE FROM access.group_role WHERE entra_group_id = $1 AND role_code = 'admin'`,
          GROUP(5),
        );
        await restoreAdminMapping();
      });

      it('self-revocation is refused while only a phantom mapping remains, and fine while a real admin does', async () => {
        const own = userIds['admin']!;
        // Positive control: with the real admin group mapped, the caller may grant and revoke their own direct role.
        expect(
          (await call('POST', `/admin/users/${own}/roles`, 'admin', { roleCode: 'admin' }))
            .statusCode,
        ).toBe(201);
        expect((await call('DELETE', `/admin/users/${own}/roles/admin`, 'admin')).statusCode).toBe(
          204,
        );

        // Now only the caller's direct role and a phantom mapping are left.
        await q(
          `DELETE FROM access.group_role WHERE entra_group_id = $1 AND role_code = 'admin'`,
          ADMIN_GROUP,
        );
        await q(
          `INSERT INTO access.group_role (entra_group_id, role_code) VALUES ($1, 'admin')`,
          FAKE_GROUP,
        );
        await q(`INSERT INTO access.user_role (user_id, role_code) VALUES ($1, 'admin')`, own);
        try {
          const res = await call('DELETE', `/admin/users/${own}/roles/admin`, 'admin');
          expect(res.statusCode, res.body).toBe(409);
          expect(res.json()).toMatchObject({ code: 'last_admin' });
          expect(
            await q(
              `SELECT 1 FROM access.user_role WHERE user_id = $1 AND role_code = 'admin'`,
              own,
            ),
          ).toHaveLength(1);
        } finally {
          await restoreAdminMapping();
        }
      });

      it('a caller who was deactivated meanwhile does not count as the remaining admin (N1)', async () => {
        const savedMappings = await q(`SELECT * FROM access.group_role WHERE role_code = 'admin'`);
        await q(`DELETE FROM access.group_role WHERE role_code = 'admin'`);
        const ids: string[] = [];
        for (const n of ['n1a', 'n1b']) {
          const rows = await q(
            `INSERT INTO access.app_user (entra_oid, tenant_id, display_name, last_seen_at)
             VALUES (gen_random_uuid(), gen_random_uuid(), $1, now()) RETURNING id`,
            `Race ${n}`,
          );
          ids.push(rows[0].id as string);
        }
        const [a, b] = ids as [string, string];
        try {
          for (const id of ids) {
            await q(`INSERT INTO access.user_role (user_id, role_code) VALUES ($1, 'admin')`, id);
          }
          // B deactivated A; A's request, already in flight, revokes B's admin role.
          await q(`UPDATE access.app_user SET is_active = false WHERE id = $1`, a);
          await expect(
            app
              .get(AdminUsersRepository)
              .revokeRole(b, 'admin', { actor: null }, { userId: a, groupIds: [] }),
          ).rejects.toThrow(/without an admin/);
          expect(
            await q(`SELECT 1 FROM access.user_role WHERE user_id = $1 AND role_code = 'admin'`, b),
          ).toHaveLength(1);
          // Control: an active caller who is still an admin (a direct role of their own) may do it.
          await q(`UPDATE access.app_user SET is_active = true WHERE id = $1`, a);
          await app
            .get(AdminUsersRepository)
            .revokeRole(b, 'admin', { actor: null }, { userId: a, groupIds: [] });
        } finally {
          for (const m of savedMappings) {
            await q(
              `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, $2, $3)`,
              m.entra_group_id,
              m.role_code,
              m.group_name,
            );
          }
          await q(`DELETE FROM access.app_user WHERE id IN ($1, $2)`, a, b);
        }
      });

      it('a user not seen for longer than access.admin_check_recent_days does not count (N2)', async () => {
        const rows = await q(
          `INSERT INTO access.app_user (entra_oid, tenant_id, display_name, last_seen_at, last_group_ids)
           VALUES (gen_random_uuid(), gen_random_uuid(), 'Departed', now() - interval '30 days', ARRAY[$1]::uuid[])
           RETURNING id`,
          FAKE_GROUP,
        );
        const stale = rows[0].id as string;
        expect(
          (
            await call('POST', '/admin/group-roles', 'admin', {
              groupId: FAKE_GROUP,
              roleCode: 'admin',
            })
          ).statusCode,
        ).toBe(201);
        try {
          // The only holder of the remaining admin mapping was last seen 30 days ago: refused.
          const res = await call('DELETE', `/admin/group-roles/${ADMIN_GROUP}/admin`, 'admin');
          expect(res.statusCode, res.body).toBe(409);
          // Seen today: the same removal is allowed.
          await q(`UPDATE access.app_user SET last_seen_at = now() WHERE id = $1`, stale);
          expect(
            (await call('DELETE', `/admin/group-roles/${ADMIN_GROUP}/admin`, 'admin')).statusCode,
          ).toBe(204);
        } finally {
          await restoreAdminMapping();
          await q(`DELETE FROM access.app_user WHERE id = $1`, stale);
        }
      });

      it('nexus_api can update the columns it writes, but not the identity of a user', async () => {
        const own = userIds['viewer']!;
        await apiDb
          .updateTable('access.app_user')
          .set({ job_title: 'Tester' })
          .where('id', '=', own)
          .execute();
        await apiDb
          .updateTable('access.app_user')
          .set({ job_title: null })
          .where('id', '=', own)
          .execute();
        await expect(
          sql`UPDATE access.app_user SET entra_oid = gen_random_uuid() WHERE id = ${own}::uuid`.execute(
            apiDb,
          ),
        ).rejects.toThrow(/permission denied/);
        await expect(
          sql`UPDATE access.app_user SET tenant_id = gen_random_uuid() WHERE id = ${own}::uuid`.execute(
            apiDb,
          ),
        ).rejects.toThrow(/permission denied/);
      });
    });

    describe('project assignment', () => {
      it('grants a project to a user (it appears on the next request), and revokes it (404 again)', async () => {
        const viewer = userIds['viewer'];
        const projectUrl = `/projects/${PROJECT(3)}`;
        expect((await call('GET', projectUrl, 'viewer')).statusCode).toBe(404);
        const events: AccessChanged[] = [];
        const off = bus.subscribe((e) => void events.push(e));
        const before = await auditCount('access.project_assignment_changed');

        const res = await call('POST', '/admin/project-access', 'admin', {
          projectId: PROJECT(3),
          userId: viewer,
        });
        expect(res.statusCode, res.body).toBe(201);
        const grant = adminProjectAccessSchema.parse(res.json());
        expect(grant).toMatchObject({
          projectId: PROJECT(3),
          projectName: 'Sample project 03',
          projectCode: 'SMP-03',
          projectRetired: false,
          subjectType: 'user',
          userId: viewer,
          userDisplayName: 'Demo Viewer',
          groupId: null,
          grantedBy: userIds['admin'],
        });
        await waitFor(async () => (await call('GET', projectUrl, 'viewer')).statusCode === 200);
        expect(
          (
            (await call('GET', '/projects?limit=50', 'viewer')).json() as {
              items: { id: string }[];
            }
          ).items.map((i) => i.id),
        ).toEqual([PROJECT(3)]);
        expect(
          (
            await call('POST', '/admin/project-access', 'admin', {
              projectId: PROJECT(3),
              userId: viewer,
            })
          ).statusCode,
        ).toBe(409);

        const row = (await auditRows('access.project_assignment_changed')).at(-1)!;
        expect(row).toMatchObject({
          target_type: 'project',
          target_id: PROJECT(3),
          user_id: userIds['admin'],
        });
        expect(row.details).toMatchObject({
          change: 'granted',
          subjectType: 'user',
          subjectId: viewer,
          projectId: PROJECT(3),
          before: null,
          after: { accessId: grant.id },
        });

        expect(
          (await call('DELETE', `/admin/project-access/${grant.id}`, 'admin')).statusCode,
        ).toBe(204);
        await waitFor(async () => (await call('GET', projectUrl, 'viewer')).statusCode === 404);
        expect(
          ((await call('GET', '/projects?limit=50', 'viewer')).json() as { items: unknown[] })
            .items,
        ).toEqual([]);
        expect(
          (await call('DELETE', `/admin/project-access/${grant.id}`, 'admin')).statusCode,
        ).toBe(404);
        expect(
          (await auditRows('access.project_assignment_changed')).at(-1)!.details,
        ).toMatchObject({ change: 'revoked', before: { accessId: grant.id }, after: null });
        expect(await auditCount('access.project_assignment_changed')).toBe(before + 2);
        expect(events).toEqual([
          {
            action: 'access.project_assignment_changed',
            userIds: [viewer],
            projectIds: [PROJECT(3)],
          },
          {
            action: 'access.project_assignment_changed',
            userIds: [viewer],
            projectIds: [PROJECT(3)],
          },
        ]);
        off();
      });

      it('grants a project to a group; the signal names the users seen in that group', async () => {
        const events: AccessChanged[] = [];
        const off = bus.subscribe((e) => void events.push(e));
        const res = await call('POST', '/admin/project-access', 'admin', {
          projectId: PROJECT(6),
          groupId: GROUP(5).toUpperCase(),
        });
        expect(res.statusCode, res.body).toBe(201);
        const grant = adminProjectAccessSchema.parse(res.json());
        expect(grant).toMatchObject({
          subjectType: 'group',
          groupId: GROUP(5),
          groupName: 'Demo: Nexus-Viewers',
          userId: null,
        });
        await waitFor(
          async () => (await call('GET', `/projects/${PROJECT(6)}`, 'viewer')).statusCode === 200,
        );
        expect(events).toEqual([
          {
            action: 'access.project_assignment_changed',
            userIds: [userIds['viewer']],
            projectIds: [PROJECT(6)],
            groupId: GROUP(5),
          },
        ]);
        expect(
          (await call('DELETE', `/admin/project-access/${grant.id}`, 'admin')).statusCode,
        ).toBe(204);
        await waitFor(
          async () => (await call('GET', `/projects/${PROJECT(6)}`, 'viewer')).statusCode === 404,
        );
        off();
      });

      it('answers 404 for a missing project, a retired project and an unknown user, and writes nothing', async () => {
        await q(`UPDATE core.project SET retired_at = now() WHERE id = $1`, PROJECT(10));
        const before = await auditCount('access.project_assignment_changed');
        for (const body of [
          { projectId: NOBODY, groupId: GROUP(5) },
          { projectId: PROJECT(10), groupId: GROUP(5) },
          { projectId: PROJECT(1), userId: NOBODY },
        ]) {
          const res = await call('POST', '/admin/project-access', 'admin', body);
          expect(res.statusCode, JSON.stringify(body)).toBe(404);
        }
        expect(await auditCount('access.project_assignment_changed')).toBe(before);
        // A grant that exists for a project that was retired later can still be revoked.
        const inserted = await q(
          `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2) RETURNING id`,
          PROJECT(10),
          GROUP(5),
        );
        const listed = adminProjectAccessPageSchema.parse(
          (await call('GET', `/admin/project-access?projectId=${PROJECT(10)}`, 'admin')).json(),
        );
        expect(listed.items).toHaveLength(1);
        expect(listed.items[0]!.projectRetired).toBe(true);
        expect(
          (await call('DELETE', `/admin/project-access/${inserted[0].id}`, 'admin')).statusCode,
        ).toBe(204);
        await q(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, PROJECT(10));
      });

      it('lists with filters and pages newest first', async () => {
        const find = async (qs: string) =>
          adminProjectAccessPageSchema.parse(
            (await call('GET', `/admin/project-access?${qs}`, 'admin')).json(),
          );
        const all = await find('limit=500');
        expect(all.items).toHaveLength(6); // the seeded demo grants
        expect(all.items.map((i) => i.grantedAt)).toEqual(
          [...all.items.map((i) => i.grantedAt)].sort().reverse(),
        );
        expect((await find(`projectId=${PROJECT(2)}`)).items.map((i) => i.groupId).sort()).toEqual([
          GROUP(3),
          GROUP(4),
        ]);
        expect((await find(`groupId=${GROUP(4)}`)).items).toHaveLength(2);
        expect((await find(`userId=${userIds['viewer']}`)).items).toEqual([]);
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const page = await find(`limit=4${cursor ? `&cursor=${cursor}` : ''}`);
          seen.push(...page.items.map((i) => i.id));
          cursor = page.nextCursor;
          pages += 1;
        } while (cursor && pages < 10);
        expect(pages).toBe(2);
        expect(seen).toEqual(all.items.map((i) => i.id));
      });
    });

    describe('every change is one transaction with its audit row', () => {
      const grantBody = () => ({ projectId: PROJECT(8), groupId: GROUP(5) });
      beforeEach(() => {
        vi.restoreAllMocks();
      });

      const changes: [string, () => Promise<{ statusCode: number }>, () => Promise<unknown>][] = [
        [
          'deactivating a user',
          () => call('PATCH', `/admin/users/${userIds['viewer']}`, 'admin', { isActive: false }),
          async () =>
            (await q(`SELECT is_active FROM access.app_user WHERE id = $1`, userIds['viewer']))[0],
        ],
        [
          'granting a direct role',
          () =>
            call('POST', `/admin/users/${userIds['viewer']}/roles`, 'admin', {
              roleCode: 'leadership',
            }),
          async () => q(`SELECT * FROM access.user_role WHERE user_id = $1`, userIds['viewer']),
        ],
        [
          'revoking a direct role',
          () => call('DELETE', `/admin/users/${userIds['viewer']}/roles/leadership`, 'admin'),
          async () => q(`SELECT * FROM access.user_role WHERE user_id = $1`, userIds['viewer']),
        ],
        [
          'adding a group mapping',
          () =>
            call('POST', '/admin/group-roles', 'admin', {
              groupId: FAKE_GROUP_2,
              roleCode: 'viewer',
            }),
          async () => q(`SELECT * FROM access.group_role WHERE entra_group_id = $1`, FAKE_GROUP_2),
        ],
        [
          'removing a group mapping',
          () => call('DELETE', `/admin/group-roles/${GROUP(2)}/leadership`, 'admin'),
          async () => q(`SELECT * FROM access.group_role WHERE entra_group_id = $1`, GROUP(2)),
        ],
        [
          'granting a project',
          () => call('POST', '/admin/project-access', 'admin', grantBody()),
          async () => q(`SELECT * FROM access.project_access WHERE project_id = $1`, PROJECT(8)),
        ],
        [
          'revoking a project',
          () => call('DELETE', `/admin/project-access/${seededGrantId}`, 'admin'),
          async () => q(`SELECT * FROM access.project_access`),
        ],
      ];
      let seededGrantId = NOBODY;

      it.each(changes)(
        'rolls %s back when the audit write fails, and signals nothing',
        async (_name, run, state) => {
          if (_name === 'revoking a direct role') {
            await q(
              `INSERT INTO access.user_role (user_id, role_code) VALUES ($1, 'leadership') ON CONFLICT DO NOTHING`,
              userIds['viewer'],
            );
          }
          if (_name === 'revoking a project') {
            seededGrantId = (await q(`SELECT id FROM access.project_access LIMIT 1`))[0]
              .id as string;
          }
          const stateBefore = JSON.stringify(await state());
          const auditBefore = await q(`SELECT count(*)::int AS n FROM audit.log`);
          const events: AccessChanged[] = [];
          const off = bus.subscribe((e) => void events.push(e));
          const spy = vi
            .spyOn(app.get(AuditWriter), 'record')
            .mockRejectedValueOnce(new Error('partition missing'));

          const res = await run();
          expect(res.statusCode).toBe(500);
          expect(spy).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(await state())).toBe(stateBefore); // the change rolled back
          expect(await q(`SELECT count(*)::int AS n FROM audit.log`)).toEqual(auditBefore);
          expect(events).toEqual([]);
          off();
          if (_name === 'revoking a direct role') {
            await q(`DELETE FROM access.user_role WHERE user_id = $1`, userIds['viewer']);
          }
        },
      );

      it('commits the change and its audit row together when nothing fails', async () => {
        const before = await auditCount('access.group_role_changed');
        const res = await call('POST', '/admin/group-roles', 'admin', {
          groupId: FAKE_GROUP_2,
          roleCode: 'viewer',
        });
        expect(res.statusCode).toBe(201);
        expect(await auditCount('access.group_role_changed')).toBe(before + 1);
        expect(
          (await call('DELETE', `/admin/group-roles/${FAKE_GROUP_2}/viewer`, 'admin')).statusCode,
        ).toBe(204);
      });
    });

    describe('every change reaches the other API instances (NOTIFY nexus_access)', () => {
      let listener: pg.Client;
      const notes: string[] = [];
      beforeAll(async () => {
        listener = new pg.Client({ connectionString: testDb.adminUrl });
        await listener.connect();
        await listener.query('LISTEN nexus_access');
        listener.on('notification', (m) => {
          if (m.channel === 'nexus_access' && m.payload) notes.push(m.payload);
        });
      });
      afterAll(async () => {
        await listener?.end();
      });

      const notified = async (run: () => Promise<{ statusCode: number }>): Promise<string[]> => {
        notes.length = 0;
        const res = await run();
        expect(res.statusCode).toBeLessThan(300);
        await waitFor(() => Promise.resolve(notes.length > 0));
        return [...new Set(notes)];
      };

      it('user role: one user', async () => {
        const viewer = userIds['viewer'];
        expect(
          await notified(() =>
            call('POST', `/admin/users/${viewer}/roles`, 'admin', { roleCode: 'leadership' }),
          ),
        ).toEqual([`{"scope": "user", "userId": "${viewer}"}`]);
        expect(
          await notified(() => call('DELETE', `/admin/users/${viewer}/roles/leadership`, 'admin')),
        ).toEqual([`{"scope": "user", "userId": "${viewer}"}`]);
      });
      it('active flag: one user', async () => {
        const viewer = userIds['viewer'];
        expect(
          await notified(() =>
            call('PATCH', `/admin/users/${viewer}`, 'admin', { isActive: false }),
          ),
        ).toEqual([`{"scope": "user", "userId": "${viewer}"}`]);
        expect(
          await notified(() =>
            call('PATCH', `/admin/users/${viewer}`, 'admin', { isActive: true }),
          ),
        ).toEqual([`{"scope": "user", "userId": "${viewer}"}`]);
      });
      it('group mapping: everybody', async () => {
        expect(
          await notified(() =>
            call('POST', '/admin/group-roles', 'admin', {
              groupId: FAKE_GROUP_2,
              roleCode: 'viewer',
            }),
          ),
        ).toEqual(['{"scope": "all"}']);
        expect(
          await notified(() =>
            call('DELETE', `/admin/group-roles/${FAKE_GROUP_2}/viewer`, 'admin'),
          ),
        ).toEqual(['{"scope": "all"}']);
      });
      it('project access: one user for a user grant, everybody for a group grant', async () => {
        const viewer = userIds['viewer'];
        let id = '';
        expect(
          await notified(async () => {
            const res = await call('POST', '/admin/project-access', 'admin', {
              projectId: PROJECT(9),
              userId: viewer,
            });
            id = res.json<{ id: string }>().id;
            return res;
          }),
        ).toEqual([`{"scope": "user", "userId": "${viewer}"}`]);
        expect(
          await notified(() => call('DELETE', `/admin/project-access/${id}`, 'admin')),
        ).toEqual([`{"scope": "user", "userId": "${viewer}"}`]);
        expect(
          await notified(async () => {
            const res = await call('POST', '/admin/project-access', 'admin', {
              projectId: PROJECT(9),
              groupId: FAKE_GROUP,
            });
            id = res.json<{ id: string }>().id;
            return res;
          }),
        ).toEqual(['{"scope": "all"}']);
        expect(
          await notified(() => call('DELETE', `/admin/project-access/${id}`, 'admin')),
        ).toEqual(['{"scope": "all"}']);
      });
    });

    describe('the in-process signal', () => {
      it('is not emitted for a change that failed, and a failing handler does not fail the request', async () => {
        const events: AccessChanged[] = [];
        const off = bus.subscribe((e) => void events.push(e));
        const offBad = bus.subscribe(() => {
          throw new Error('handler bug');
        });
        const offAsync = bus.subscribe(() => Promise.reject(new Error('async handler bug')));
        expect(
          (await call('DELETE', `/admin/group-roles/${ADMIN_GROUP}/admin`, 'admin')).statusCode,
        ).toBe(409);
        expect(
          (
            await call('POST', '/admin/project-access', 'admin', {
              projectId: NOBODY,
              groupId: FAKE_GROUP,
            })
          ).statusCode,
        ).toBe(404);
        expect(events).toEqual([]);
        const ok = await call('POST', '/admin/group-roles', 'admin', {
          groupId: FAKE_GROUP_2,
          roleCode: 'viewer',
        });
        expect(ok.statusCode).toBe(201);
        expect(events).toHaveLength(1);
        expect(
          (await call('DELETE', `/admin/group-roles/${FAKE_GROUP_2}/viewer`, 'admin')).statusCode,
        ).toBe(204);
        off();
        offBad();
        offAsync();
      });
    });
  },
);
