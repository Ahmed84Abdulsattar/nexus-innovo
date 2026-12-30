import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  adminAssetPageSchema,
  adminDistrictListSchema,
  adminProjectAssetsResultSchema,
  adminProjectPageSchema,
  adminProjectSchema,
  adminProjectSourceSchema,
  adminProjectSourcesSchema,
  DEV_USERS,
  PROJECT_STATES,
  type AdminProject,
  type AdminProjectSource,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { AuditWriter } from '../src/common/audit/audit-writer.js';
import { AccessChangeListener } from '../src/common/auth/access-change-listener.js';
import { DB } from '../src/common/db/database.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import {
  AccessChangedBus,
  type AccessChanged,
} from '../src/modules/admin-access/access-changed.js';
import { PROJECT_STATE_KEYS } from '../src/modules/config/client-config.js';
import { assertTimeZoneKnown, knownTimeZones } from '../src/modules/admin-projects/support.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

const SAMPLE = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const NOBODY = '99999999-0000-4000-8000-000000000001';
/** An id with letters in it, and `n` different unknown ids as a comma list. */
const HEX_ID = 'abcdef00-0000-4000-8000-00000000000a';
const manyIds = (n: number) =>
  Array.from(
    { length: n },
    (_, i) => `abcdef00-0000-4000-8000-${String(i).padStart(12, '0')}`,
  ).join(',');
const NON_ADMINS = ['leadership', 'project_manager', 'site_user', 'viewer'] as const;
const SQUARE = {
  type: 'Polygon',
  coordinates: [
    [
      [55.27, 25.2],
      [55.28, 25.2],
      [55.28, 25.21],
      [55.27, 25.21],
      [55.27, 25.2],
    ],
  ],
};

describe.skipIf(testDatabaseAdminUrl === undefined)('admin projects API on PostgreSQL', () => {
  let testDb: TestDatabase;
  let admin: pg.Client; // superuser: setup and independent checks
  let apiDb: Database; // the nexus_api role, exactly like the API (grants are exercised for real)
  let app: NestFastifyApplication;
  let bus: AccessChangedBus;
  const tokens: Record<string, string> = {};
  let adminUserId = '';
  let seq = 0;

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
  const q = async (text: string, ...args: unknown[]) => (await admin.query(text, args)).rows;
  const auditRows = (change: string) =>
    q(
      `SELECT * FROM audit.log WHERE action = 'admin.project_changed' AND details->>'change' = $1 ORDER BY id`,
      change,
    );
  const auditTotal = async (): Promise<number> =>
    (
      (
        await q(`SELECT count(*)::int AS n FROM audit.log WHERE action = 'admin.project_changed'`)
      )[0] as { n: number }
    ).n;
  const projectCount = async (): Promise<number> =>
    ((await q(`SELECT count(*)::int AS n FROM core.project`))[0] as { n: number }).n;
  const waitFor = async (check: () => Promise<boolean>, ms = 4000): Promise<void> => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('condition not met in time');
  };
  /** A project made through the API, with a unique name. */
  const makeProject = async (extra: object = {}): Promise<AdminProject> => {
    seq += 1;
    const res = await call('POST', '/admin/projects', 'admin', {
      name: `Test site ${seq}`,
      ...extra,
    });
    expect(res.statusCode, res.body).toBe(201);
    return adminProjectSchema.parse(res.json());
  };
  /** An asset row (unassigned unless `projectId` is given). */
  const makeAsset = async (
    extra: { projectId?: string; retired?: boolean; kind?: string } = {},
  ) => {
    seq += 1;
    const rows = await q(
      `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, retired_at)
       VALUES ($1, $2, $3, 'datoms', $4, $5) RETURNING id`,
      extra.projectId ?? null,
      extra.kind ?? 'physical',
      `Asset ${seq}`,
      `ext-asset-${seq}`,
      extra.retired ? new Date() : null,
    );
    return (rows[0] as { id: string }).id;
  };

  /** Assign with the project each asset is believed to be in. */
  type Expected = { assetId: string; projectId: string | null }[];
  const assignFrom = (projectId: string, expectedProjects: Expected, user = 'admin') =>
    call('POST', `/admin/projects/${projectId}/assets`, user, {
      assetIds: expectedProjects.map((e) => e.assetId),
      expectedProjects,
    });
  const expectChanged = (res: Awaited<ReturnType<typeof assignFrom>>, ...hidden: string[]) => {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'asset_project_changed' });
    for (const id of hidden) expect(res.body).not.toContain(id);
  };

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
    }
    adminUserId = ((await call('GET', '/me', 'admin')).json() as { id: string }).id;
  }, 120_000);
  afterAll(async () => {
    await app?.close(); // also destroys apiDb (the DB provider's lifecycle)
    await admin?.end();
    await testDb?.drop();
  });

  describe('who may call it', () => {
    const LINK = NOBODY;
    const routes: [string, string, object | undefined][] = [
      ['GET', '/admin/projects', undefined],
      ['POST', '/admin/projects', { name: 'Nope' }],
      ['GET', `/admin/projects/${SAMPLE(10)}`, undefined],
      ['PATCH', `/admin/projects/${SAMPLE(10)}`, { name: 'Nope' }],
      ['GET', `/admin/projects/${SAMPLE(10)}/sources`, undefined],
      [
        'POST',
        `/admin/projects/${SAMPLE(10)}/sources`,
        { sourceSystem: 'datoms', externalId: 'x' },
      ],
      ['PATCH', `/admin/projects/${SAMPLE(10)}/sources/${LINK}`, { feedsFields: true }],
      ['POST', `/admin/projects/${SAMPLE(10)}/sources/${LINK}/unlink`, {}],
      ['POST', `/admin/projects/${SAMPLE(10)}/assets`, { assetIds: [NOBODY] }],
      ['POST', `/admin/projects/${SAMPLE(10)}/assets/remove`, { assetIds: [NOBODY] }],
      ['GET', '/admin/assets', undefined],
      ['GET', '/admin/districts', undefined],
    ];

    it.each(routes)('%s %s needs a token (401)', async (method, url, body) => {
      expect((await call(method as 'GET', url, undefined, body)).statusCode).toBe(401);
    });

    it.each(NON_ADMINS.flatMap((u) => routes.map((r) => [u, ...r] as const)))(
      '%s gets 403 on %s %s and nothing changes',
      async (user, method, url, body) => {
        const before = [await auditTotal(), await projectCount()];
        const res = await call(method as 'GET', url, user, body);
        expect(res.statusCode).toBe(403);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect([await auditTotal(), await projectCount()]).toEqual(before);
      },
    );
  });

  describe('scope: a role that holds the permission but not every project', () => {
    // project_manager sees samples 1 to 4 only. Giving that role the permission (as a migration could) must
    // not let it reach any other project: ProjectScopeGuard answers 404 and withProjectScope filters reads.
    beforeAll(async () => {
      await q(
        `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('project_manager', 'admin.projects.manage')`,
      );
      await waitFor(
        async () => (await call('GET', '/admin/projects', 'project_manager')).statusCode === 200,
      );
    });
    afterAll(async () => {
      await q(
        `DELETE FROM access.role_permission WHERE role_code = 'project_manager' AND permission_key = 'admin.projects.manage'`,
      );
      await waitFor(
        async () => (await call('GET', '/admin/projects', 'project_manager')).statusCode === 403,
      );
    });

    it('the list holds only the projects in scope', async () => {
      const page = adminProjectPageSchema.parse(
        (await call('GET', '/admin/projects?limit=500', 'project_manager')).json(),
      );
      expect(page.items.map((p) => p.id).sort()).toEqual([1, 2, 3, 4].map(SAMPLE).sort());
    });

    it.each([
      ['GET', '', undefined],
      ['PATCH', '', { name: 'Hijack' }],
      ['GET', '/sources', undefined],
      ['POST', '/sources', { sourceSystem: 'datoms', externalId: 'scope-x' }],
      ['PATCH', `/sources/${NOBODY}`, { feedsFields: true }],
      ['POST', `/sources/${NOBODY}/unlink`, {}],
      ['POST', '/assets', { assetIds: [NOBODY] }],
      ['POST', '/assets/remove', { assetIds: [NOBODY] }],
    ])(
      '%s /admin/projects/{id}%s of a project outside the scope is 404',
      async (method, suffix, body) => {
        const before = await auditTotal();
        const res = await call(
          method as 'GET',
          `/admin/projects/${SAMPLE(5)}${suffix}`,
          'project_manager',
          body,
        );
        expect(res.statusCode).toBe(404);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(await auditTotal()).toBe(before);
      },
    );

    it('create is 403 and link is 404 for a scoped admin, and neither reveals other projects', async () => {
      const before = [await projectCount(), await auditTotal()];
      // Names, codes and source ids are global: a duplicate must not answer 409 to someone who cannot see the owner.
      const create = await call('POST', '/admin/projects', 'project_manager', {
        name: 'Sample project 05',
        code: 'SMP-05',
      });
      expect(create.statusCode).toBe(403);
      expect(create.body).not.toContain('Sample project 05');
      await q(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, linked_by) VALUES ($1,'datoms','scope-taken','admin',$2)`,
        SAMPLE(5),
        adminUserId,
      );
      for (const project of [SAMPLE(1), SAMPLE(5)]) {
        const link = await call('POST', `/admin/projects/${project}/sources`, 'project_manager', {
          sourceSystem: 'datoms',
          externalId: 'scope-taken',
        });
        expect(link.statusCode, project).toBe(404);
      }
      expect([await projectCount(), await auditTotal()]).toEqual(before);
    });

    it('PATCH of a project in scope: a new name or code, or a restore, is 403 for a scoped admin (L7)', async () => {
      const own = SAMPLE(1);
      const [row] = (await q(`SELECT name, code FROM core.project WHERE id = $1`, own)) as {
        name: string;
        code: string | null;
      }[];
      const before = await auditTotal();
      // Names and codes are global: a duplicate check would answer 409 for a project outside the scope.
      for (const body of [
        { name: 'Sample project 05' },
        { name: 'A fresh name' },
        { code: 'SMP-05' },
        { name: 'A fresh name', address: 'Somewhere' },
      ]) {
        const res = await call('PATCH', `/admin/projects/${own}`, 'project_manager', body);
        expect(res.statusCode, JSON.stringify(body)).toBe(403);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(res.json()).toMatchObject({ detail: 'Needs a role with all projects.' });
        expect(res.body).not.toContain('Sample project 05');
      }
      expect(await q(`SELECT name, code FROM core.project WHERE id = $1`, own)).toEqual([row]);
      expect(await auditTotal()).toBe(before);
      // Sending the stored name and code again changes nothing, so it is not refused.
      const same = await call('PATCH', `/admin/projects/${own}`, 'project_manager', {
        name: row!.name,
        ...(row!.code === null ? {} : { code: row!.code }),
      });
      expect(same.statusCode, same.body).toBe(200);
      expect(await auditTotal()).toBe(before);

      // A restore checks the name against every active project: 403 for a scoped admin, and it stays retired.
      const retiredOwn = SAMPLE(2);
      await q(`UPDATE core.project SET retired_at = now() WHERE id = $1`, retiredOwn);
      try {
        const restore = await call('PATCH', `/admin/projects/${retiredOwn}`, 'project_manager', {
          retired: false,
        });
        expect(restore.statusCode, restore.body).toBe(403);
        expect(
          await q(
            `SELECT retired_at IS NOT NULL AS retired FROM core.project WHERE id = $1`,
            retiredOwn,
          ),
        ).toEqual([{ retired: true }]);
        expect(await auditTotal()).toBe(before);
        // Asking for the state it already has is a no-op, not a 403.
        const again = await call('PATCH', `/admin/projects/${retiredOwn}`, 'project_manager', {
          retired: true,
        });
        expect(again.statusCode, again.body).toBe(200);
      } finally {
        await q(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, retiredOwn);
      }
    });

    it('assets: only those of the projects in scope are listed or movable; unassigned ones are not visible', async () => {
      const mine = await makeAsset({ projectId: SAMPLE(2) });
      const theirs = await makeAsset({ projectId: SAMPLE(5) });
      const loose = await makeAsset();
      const page = adminAssetPageSchema.parse(
        (await call('GET', '/admin/assets?limit=500', 'project_manager')).json(),
      );
      const ids = page.items.map((a) => a.id);
      expect(ids).toContain(mine);
      expect(ids).not.toContain(theirs);
      expect(ids).not.toContain(loose);
      // By id too: out of scope, in no project and unknown are all just not in the answer.
      const byId = await call(
        'GET',
        `/admin/assets?ids=${[theirs, loose, mine, NOBODY].join(',')}`,
        'project_manager',
      );
      expect(byId.statusCode, byId.body).toBe(200);
      expect(adminAssetPageSchema.parse(byId.json()).items.map((a) => a.id)).toEqual([mine]);
      for (const id of [theirs, loose, NOBODY]) {
        const alone = await call('GET', `/admin/assets?ids=${id}`, 'project_manager');
        expect(alone.statusCode).toBe(200);
        expect(alone.json()).toEqual({ items: [], nextCursor: null });
      }
      for (const asset of [theirs, loose]) {
        const res = await call('POST', `/admin/projects/${SAMPLE(1)}/assets`, 'project_manager', {
          assetIds: [asset],
        });
        expect(res.statusCode).toBe(404);
      }
      expect((await q(`SELECT project_id FROM core.asset WHERE id = $1`, theirs))[0]).toEqual({
        project_id: SAMPLE(5),
      });
    });

    it('expectedProjects: an asset out of scope or unknown stays 404, also beside one that is elsewhere', async () => {
      const mine = await makeAsset({ projectId: SAMPLE(2) });
      const theirs = await makeAsset({ projectId: SAMPLE(5) });
      for (const hidden of [theirs, await makeAsset(), NOBODY]) {
        for (const projectId of [SAMPLE(5), SAMPLE(2), null]) {
          const res = await assignFrom(
            SAMPLE(1),
            [
              { assetId: mine, projectId: SAMPLE(1) },
              { assetId: hidden, projectId },
            ],
            'project_manager',
          );
          expect(res.statusCode, res.body).toBe(404);
          expect(res.json()).not.toHaveProperty('code');
        }
      }
      expectChanged(
        await assignFrom(SAMPLE(1), [{ assetId: mine, projectId: null }], 'project_manager'),
        SAMPLE(2),
      );
      expect((await q(`SELECT project_id FROM core.asset WHERE id = $1`, theirs))[0]).toEqual({
        project_id: SAMPLE(5),
      });
    });
  });

  describe('validation (422)', () => {
    const tooMany = Array.from({ length: 2001 }, (_, i) => [
      55 + (i % 100) / 1000,
      25 + (i % 90) / 1000,
    ]);
    tooMany[2000] = tooMany[0]!;
    it.each<[string, object]>([
      ['a missing name', {}],
      ['an empty name', { name: '   ' }],
      ['a name with a control character', { name: 'a\u0000b' }],
      ['a name with an invisible character', { name: 'a​b' }],
      ['a name over 200 characters', { name: 'x'.repeat(201) }],
      ['a code over 50 characters', { name: 'C1', code: 'x'.repeat(51) }],
      ['a state that is not in the list', { name: 'S1', state: 'on_fire' }],
      ['a latitude over 90', { name: 'L1', latitude: 91, longitude: 55 }],
      ['a longitude under -180', { name: 'L2', latitude: 25, longitude: -181 }],
      ['a latitude without a longitude', { name: 'L3', latitude: 25 }],
      ['a null latitude with a longitude', { name: 'L4', latitude: null, longitude: 55 }],
      ['a text latitude', { name: 'L5', latitude: '25', longitude: 55 }],
      ['a district that is not a UUID', { name: 'D1', districtId: 'dubai' }],
      ['a time zone with a bad shape', { name: 'T1', timezone: 'Dubai Time!' }],
      ['an address with a control character', { name: 'A1', address: 'a\nb' }],
      [
        'a boundary that is a Point',
        { name: 'B1', boundary: { type: 'Point', coordinates: [55, 25] } },
      ],
      [
        'a boundary with an extra member',
        { name: 'B2', boundary: { ...SQUARE, crs: { type: 'name' } } },
      ],
      [
        'a boundary that is not closed',
        {
          name: 'B3',
          boundary: {
            type: 'Polygon',
            coordinates: [
              [
                [55, 25],
                [55.1, 25],
                [55.1, 25.1],
                [55, 25.1],
              ],
            ],
          },
        },
      ],
      [
        'a boundary ring with fewer than four positions',
        {
          name: 'B4',
          boundary: {
            type: 'Polygon',
            coordinates: [
              [
                [55, 25],
                [55.1, 25],
                [55, 25],
              ],
            ],
          },
        },
      ],
      [
        'a boundary position with an altitude',
        {
          name: 'B5',
          boundary: {
            type: 'Polygon',
            coordinates: [
              [
                [55, 25, 10],
                [55.1, 25, 10],
                [55.1, 25.1, 10],
                [55, 25, 10],
              ],
            ],
          },
        },
      ],
      [
        'a boundary with a latitude over 90',
        {
          name: 'B6',
          boundary: {
            type: 'Polygon',
            coordinates: [
              [
                [55, 25],
                [55.1, 95],
                [55.2, 25],
                [55, 25],
              ],
            ],
          },
        },
      ],
      [
        'a boundary with more than 2,000 positions',
        { name: 'B7', boundary: { type: 'Polygon', coordinates: [tooMany] } },
      ],
    ])('POST /admin/projects with %s', async (_label, body) => {
      const before = [await projectCount(), await auditTotal()];
      const res = await call('POST', '/admin/projects', 'admin', body);
      expect(res.statusCode).toBe(422);
      expect(res.headers['content-type']).toContain('application/problem+json');
      expect([await projectCount(), await auditTotal()]).toEqual(before);
    });

    it.each<[string, object]>([
      ['an empty body', {}],
      ['a null name', { name: null }],
      ['a null state', { state: null }],
      ['a null time zone', { timezone: null }],
      ['retired together with a field', { retired: true, name: 'Both' }],
      ['retired that is not a boolean', { retired: 'yes' }],
      ['a latitude alone', { latitude: 25 }],
    ])('PATCH /admin/projects/{id} with %s', async (_label, body) => {
      const res = await call('PATCH', `/admin/projects/${SAMPLE(10)}`, 'admin', body);
      expect(res.statusCode).toBe(422);
    });

    it.each<[string, string, object]>([
      ['a source system with capitals', 'sources', { sourceSystem: 'DATOMS', externalId: 'x' }],
      ['an empty external id', 'sources', { sourceSystem: 'datoms', externalId: ' ' }],
      [
        'an external id with a control character',
        'sources',
        { sourceSystem: 'datoms', externalId: 'a\u0000' },
      ],
      [
        'feedsFields that is not a boolean',
        'sources',
        { sourceSystem: 'datoms', externalId: 'x', feedsFields: 'yes' },
      ],
      ['an empty asset list', 'assets', { assetIds: [] }],
      ['an asset id that is not a UUID', 'assets', { assetIds: ['1'] }],
      ['the same asset twice', 'assets', { assetIds: [NOBODY, NOBODY] }],
      [
        'a misspelt expectedProjects',
        'assets',
        { assetIds: [NOBODY], expectedProject: [{ assetId: NOBODY, projectId: null }] },
      ],
      [
        'an expected project for the same asset twice',
        'assets',
        {
          assetIds: [NOBODY],
          expectedProjects: [
            { assetId: NOBODY, projectId: null },
            { assetId: NOBODY, projectId: SAMPLE(1) },
          ],
        },
      ],
      [
        'an expected project for an asset that is not in assetIds',
        'assets',
        { assetIds: [NOBODY], expectedProjects: [{ assetId: SAMPLE(1), projectId: null }] },
      ],
      [
        'an expected project without projectId',
        'assets',
        { assetIds: [NOBODY], expectedProjects: [{ assetId: NOBODY }] },
      ],
      [
        'an expected project that is not a UUID',
        'assets',
        { assetIds: [NOBODY], expectedProjects: [{ assetId: NOBODY, projectId: 'none' }] },
      ],
      [
        'an unknown field in an expected project',
        'assets',
        {
          assetIds: [NOBODY],
          expectedProjects: [{ assetId: NOBODY, projectId: null, projectName: 'x' }],
        },
      ],
      [
        'expected projects that are not a list',
        'assets',
        { assetIds: [NOBODY], expectedProjects: { [NOBODY]: null } },
      ],
      [
        'more than 500 assets',
        'assets',
        {
          assetIds: Array.from(
            { length: 501 },
            (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          ),
        },
      ],
      ['an empty list to remove', 'assets/remove', { assetIds: [] }],
    ])('POST /admin/projects/{id}/%s with %s', async (_label, suffix, body) => {
      const res = await call('POST', `/admin/projects/${SAMPLE(10)}/${suffix}`, 'admin', body);
      expect(res.statusCode).toBe(422);
    });

    it.each([
      '/admin/projects?limit=0',
      '/admin/projects?limit=501',
      '/admin/projects?status=deleted',
      '/admin/projects?state=on_fire',
      '/admin/projects?awaitingSource=maybe',
      '/admin/projects?cursor=zzz',
      '/admin/projects?q=a%00b',
      '/admin/assets?limit=0',
      '/admin/assets?unassigned=maybe',
      '/admin/assets?projectId=not-a-uuid',
      '/admin/assets?kind=widget',
      '/admin/assets?cursor=zzz',
      '/admin/assets?ids=',
      '/admin/assets?ids=not-a-uuid',
      `/admin/assets?ids=${NOBODY},`,
      `/admin/assets?ids=${NOBODY},%20${SAMPLE(1)}`,
      // Twice, also in another case or as a repeated parameter.
      `/admin/assets?ids=${NOBODY},${NOBODY}`,
      `/admin/assets?ids=${HEX_ID},${HEX_ID.toUpperCase()}`,
      `/admin/assets?ids=${NOBODY}&ids=${SAMPLE(1)}`,
      `/admin/assets?ids=${manyIds(101)}`,
      '/admin/projects/not-a-uuid/sources',
    ])('GET %s', async (url) => {
      const res = await call('GET', url, 'admin');
      expect([404, 422]).toContain(res.statusCode);
      if (!url.includes('not-a-uuid/sources')) expect(res.statusCode).toBe(422);
    });

    it('an unknown district and an unknown time zone are 422 and store nothing', async () => {
      const before = [await projectCount(), await auditTotal()];
      expect(
        (await call('POST', '/admin/projects', 'admin', { name: 'Z1', districtId: NOBODY }))
          .statusCode,
      ).toBe(422);
      expect(
        (await call('POST', '/admin/projects', 'admin', { name: 'Z2', timezone: 'Mars/Olympus' }))
          .statusCode,
      ).toBe(422);
      const p = await makeProject();
      expect(
        (await call('PATCH', `/admin/projects/${p.id}`, 'admin', { timezone: 'Mars/Olympus' }))
          .statusCode,
      ).toBe(422);
      expect(
        (await call('PATCH', `/admin/projects/${p.id}`, 'admin', { districtId: NOBODY }))
          .statusCode,
      ).toBe(422);
      expect([await projectCount(), await auditTotal()]).toEqual([before[0]! + 1, before[1]! + 1]);
    });

    it('reads the zone list once, outside the transaction, and keeps it (QA note)', async () => {
      const first = knownTimeZones(apiDb);
      expect(knownTimeZones(apiDb)).toBe(first);
      const zones = await first;
      expect(zones.has('Asia/Dubai')).toBe(true);
      expect(zones.has('Mars/Olympus')).toBe(false);
      expect(() => assertTimeZoneKnown(zones, 'Mars/Olympus')).toThrow(/Unknown time zone/);
      expect(() => assertTimeZoneKnown(zones, 'Asia/Dubai')).not.toThrow();
    });
  });

  describe('create, read and edit', () => {
    it('stores what was sent, as an admin-owned project, and answers with the stored values', async () => {
      const district = adminDistrictListSchema.parse(
        (await call('GET', '/admin/districts', 'admin')).json(),
      ).items;
      expect(district.length).toBeGreaterThan(0);
      const dubai = district.find((d) => d.name === 'Dubai');
      const p = await makeProject({
        name: '  GHAFWOODS   Phase 1 ',
        code: 'GHAF-01',
        state: 'active',
        type: 'residential',
        districtId: dubai?.id,
        address: 'Plot 12, Al Barsha',
        latitude: 25.1234567,
        longitude: 55.2,
        boundary: SQUARE,
        timezone: 'Asia/Dubai',
        clientName: 'Client LLC',
        consultantName: 'Consultant',
        managerName: 'A Manager',
      });
      expect(p).toMatchObject({
        name: 'GHAFWOODS   Phase 1',
        code: 'GHAF-01',
        state: 'active',
        stateOrigin: 'admin',
        type: 'residential',
        district: 'Dubai',
        address: 'Plot 12, Al Barsha',
        latitude: 25.123457,
        longitude: 55.2,
        boundary: SQUARE,
        timezone: 'Asia/Dubai',
        clientName: 'Client LLC',
        retiredAt: null,
        activeSourceCount: 0,
        awaitingSource: true,
        assetCount: 0,
        sources: [],
      });
      const again = adminProjectSchema.parse(
        (await call('GET', `/admin/projects/${p.id}`, 'admin')).json(),
      );
      expect(again).toEqual(p);
    });

    it('defaults: state unknown, time zone Asia/Dubai, everything else null', async () => {
      const p = await makeProject();
      expect(p).toMatchObject({
        state: 'unknown',
        stateOrigin: 'admin',
        timezone: 'Asia/Dubai',
        code: null,
        type: null,
        districtId: null,
        latitude: null,
        longitude: null,
        boundary: null,
      });
    });

    it('writes one audit row with the new values, the project as target and the actor; the code is not redacted', async () => {
      const p = await makeProject({ code: 'AUD-1', state: 'in_bid', boundary: SQUARE });
      const rows = await q(
        `SELECT * FROM audit.log WHERE action = 'admin.project_changed' AND target_id = $1`,
        p.id,
      );
      expect(rows).toHaveLength(1);
      const row = rows[0] as {
        user_id: string;
        target_type: string;
        details: Record<string, unknown>;
      };
      expect(row.user_id).toBe(adminUserId);
      expect(row.target_type).toBe('project');
      expect(row.details).toMatchObject({
        change: 'created',
        projectId: p.id,
        before: null,
        after: {
          name: p.name,
          projectCode: 'AUD-1',
          state: 'in_bid',
          stateOrigin: 'admin',
          boundary: expect.stringMatching(/^Polygon, 5 positions, sha256 [0-9a-f]{64}$/),
        },
      });
    });

    it('the project shows in GET /v1/projects for the roles that see all projects, and not for a scoped user', async () => {
      const p = await makeProject({
        name: 'Visible site',
        latitude: 24.5,
        longitude: 54.4,
        state: 'active',
      });
      for (const user of ['admin', 'leadership']) {
        const page = (await call('GET', '/projects?limit=500', user)).json<{
          items: { id: string }[];
        }>();
        expect(
          page.items.map((i) => i.id),
          user,
        ).toContain(p.id);
        expect((await call('GET', `/projects/${p.id}`, user)).statusCode, user).toBe(200);
      }
      for (const user of ['project_manager', 'site_user', 'viewer']) {
        const page = (await call('GET', '/projects?limit=500', user)).json<{
          items: { id: string }[];
        }>();
        expect(
          page.items.map((i) => i.id),
          user,
        ).not.toContain(p.id);
        expect((await call('GET', `/projects/${p.id}`, user)).statusCode, user).toBe(404);
      }
      // A scoped user sees it once a grant names it.
      await q(
        `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, '00000000-0000-4000-8000-00000000a005')`,
        p.id,
      );
      await waitFor(
        async () => (await call('GET', `/projects/${p.id}`, 'viewer')).statusCode === 200,
      );
      await q(`DELETE FROM access.project_access WHERE project_id = $1`, p.id);
    });

    it('rejects a duplicate name (ignoring case and spacing) and a duplicate code (ignoring case) with 409', async () => {
      const p = await makeProject({ name: 'Dup Tower', code: 'DUP-1' });
      const before = [await projectCount(), await auditTotal()];
      for (const name of ['dup tower', '  DUP   TOWER ']) {
        expect((await call('POST', '/admin/projects', 'admin', { name })).statusCode, name).toBe(
          409,
        );
      }
      const dupCode = await call('POST', '/admin/projects', 'admin', {
        name: 'Other',
        code: 'dup-1',
      });
      expect(dupCode.statusCode).toBe(409);
      expect(dupCode.json()).toMatchObject({
        code: 'project_code_taken',
        detail: 'Another project already has this code.',
      });
      expect(
        (await call('POST', '/admin/projects', 'admin', { name: 'dup tower' })).json(),
      ).toMatchObject({ code: 'project_name_taken' });
      expect([await projectCount(), await auditTotal()]).toEqual(before);
      // Renaming into a duplicate, or taking a code, is a 409 too.
      const other = await makeProject({ name: 'Dup Other', code: 'DUP-2' });
      expect(
        (await call('PATCH', `/admin/projects/${other.id}`, 'admin', { name: 'dup TOWER' }))
          .statusCode,
      ).toBe(409);
      expect(
        (await call('PATCH', `/admin/projects/${other.id}`, 'admin', { code: 'DUP-1' })).statusCode,
      ).toBe(409);
      // Its own name and code are not a clash, and a rename that only changes case is allowed.
      const same = await call('PATCH', `/admin/projects/${p.id}`, 'admin', {
        name: 'DUP TOWER',
        code: 'DUP-1',
      });
      expect(same.statusCode, same.body).toBe(200);
      expect(same.json<AdminProject>().name).toBe('DUP TOWER');
    });

    it('a name with a no-break space is the same name; a rename always re-checks for a duplicate', async () => {
      await makeProject({ name: 'Space Tower' });
      const res = await call('POST', '/admin/projects', 'admin', { name: 'Space\u00a0Tower' });
      expect(res.statusCode).toBe(409);
      const other = await makeProject({ name: 'Space Other' });
      expect(
        (await call('PATCH', `/admin/projects/${other.id}`, 'admin', { name: 'SPACE\u3000tower' }))
          .statusCode,
      ).toBe(409);
    });

    it('PATCH changes only what was sent, audits only the changed fields, marks the state as admin-owned and can clear with null', async () => {
      const p = await makeProject({
        name: 'Edit me',
        code: 'EDT-1',
        type: 'commercial',
        clientName: 'Old client',
        latitude: 25,
        longitude: 55,
      });
      await q(`UPDATE core.project SET state_origin = 'source' WHERE id = $1`, p.id);
      const res = await call('PATCH', `/admin/projects/${p.id}`, 'admin', {
        state: 'active',
        clientName: 'New client',
        type: null,
        boundary: SQUARE,
      });
      expect(res.statusCode, res.body).toBe(200);
      const after = adminProjectSchema.parse(res.json());
      expect(after).toMatchObject({
        name: 'Edit me',
        code: 'EDT-1',
        state: 'active',
        stateOrigin: 'admin',
        type: null,
        clientName: 'New client',
        latitude: 25,
        boundary: SQUARE,
      });
      expect(Date.parse(after.updatedAt)).toBeGreaterThanOrEqual(Date.parse(p.updatedAt));
      const rows = await q(
        `SELECT details FROM audit.log WHERE action = 'admin.project_changed' AND target_id = $1 AND details->>'change' = 'updated'`,
        p.id,
      );
      expect(rows).toHaveLength(1);
      expect((rows[0] as { details: Record<string, unknown> }).details).toMatchObject({
        change: 'updated',
        before: {
          state: 'unknown',
          clientName: 'Old client',
          projectType: 'commercial',
          boundary: null,
        },
        after: {
          state: 'active',
          clientName: 'New client',
          projectType: null,
          boundary: expect.stringMatching(/^Polygon, 5 positions, sha256 [0-9a-f]{64}$/),
        },
      });
      const details = (rows[0] as { details: { before: object; after: object } }).details;
      expect(Object.keys(details.before).sort()).toEqual([
        'boundary',
        'clientName',
        'projectType',
        'state',
      ]);
    });

    it('sending the stored values again changes nothing and writes no audit row', async () => {
      const p = await makeProject({
        name: 'Same again',
        latitude: 25.1234567,
        longitude: 55.5,
        boundary: SQUARE,
      });
      const before = await auditTotal();
      const res = await call('PATCH', `/admin/projects/${p.id}`, 'admin', {
        name: 'Same again',
        latitude: 25.1234567,
        boundary: SQUARE,
        longitude: 55.5,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<AdminProject>().updatedAt).toBe(p.updatedAt);
      expect(await auditTotal()).toBe(before);
    });

    it('404 for an unknown id, on every route that takes one', async () => {
      for (const [method, url, body] of [
        ['GET', `/admin/projects/${NOBODY}`, undefined],
        ['PATCH', `/admin/projects/${NOBODY}`, { name: 'x' }],
        ['PATCH', `/admin/projects/${NOBODY}`, { retired: true }],
        ['GET', `/admin/projects/${NOBODY}/sources`, undefined],
        [
          'POST',
          `/admin/projects/${NOBODY}/sources`,
          { sourceSystem: 'datoms', externalId: 'unknown-project' },
        ],
        ['PATCH', `/admin/projects/${NOBODY}/sources/${NOBODY}`, { feedsFields: true }],
        ['POST', `/admin/projects/${NOBODY}/sources/${NOBODY}/unlink`, {}],
        ['POST', `/admin/projects/${NOBODY}/assets`, { assetIds: [NOBODY] }],
        ['POST', `/admin/projects/${NOBODY}/assets/remove`, { assetIds: [NOBODY] }],
      ] as const) {
        const res = await call(method, url, 'admin', body);
        expect(res.statusCode, `${method} ${url}`).toBe(404);
        expect(res.headers['content-type']).toContain('application/problem+json');
      }
    });

    it('the list pages by name, filters, and reports what each project is awaiting', async () => {
      const a = await makeProject({ name: 'Zeta list site', code: 'ZL-1', state: 'in_bid' });
      const b = await makeProject({ name: 'Zeta list other', code: 'ZL-2', state: 'finished' });
      const first = adminProjectPageSchema.parse(
        (await call('GET', '/admin/projects?q=zeta%20list&limit=1', 'admin')).json(),
      );
      expect(first.items.map((i) => i.id)).toEqual([b.id]);
      expect(first.nextCursor).not.toBeNull();
      const second = adminProjectPageSchema.parse(
        (
          await call(
            'GET',
            `/admin/projects?q=zeta%20list&limit=1&cursor=${first.nextCursor}`,
            'admin',
          )
        ).json(),
      );
      expect(second.items.map((i) => i.id)).toEqual([a.id]);
      expect(second.nextCursor).toBeNull();
      expect(
        adminProjectPageSchema
          .parse((await call('GET', '/admin/projects?q=ZL-2', 'admin')).json())
          .items.map((i) => i.id),
      ).toEqual([b.id]);
      expect(
        adminProjectPageSchema
          .parse((await call('GET', '/admin/projects?q=zeta&state=in_bid', 'admin')).json())
          .items.map((i) => i.id),
      ).toEqual([a.id]);
      // `%` and `_` typed by the admin are literals.
      expect(
        adminProjectPageSchema.parse((await call('GET', '/admin/projects?q=%25', 'admin')).json())
          .items,
      ).toEqual([]);
      const awaiting = adminProjectPageSchema.parse(
        (await call('GET', '/admin/projects?awaitingSource=true&limit=500', 'admin')).json(),
      );
      expect(awaiting.items.map((i) => i.id)).toContain(SAMPLE(10));
      expect(awaiting.items.map((i) => i.id)).not.toContain(SAMPLE(1));
      expect(awaiting.items.every((i) => i.awaitingSource && i.activeSourceCount === 0)).toBe(true);
      const linked = adminProjectPageSchema.parse(
        (await call('GET', '/admin/projects?awaitingSource=false&limit=500', 'admin')).json(),
      );
      expect(linked.items.map((i) => i.id)).toContain(SAMPLE(1));
      expect(linked.items.every((i) => !i.awaitingSource)).toBe(true);
    });

    it('the project states are the ones the database stores', () => {
      expect([...PROJECT_STATE_KEYS]).toEqual([...PROJECT_STATES]);
    });
  });

  describe('retire and restore (never a delete)', () => {
    it('retire sets retired_at, keeps the row and its links and assets, and hides it from GET /v1/projects', async () => {
      const p = await makeProject({ name: 'To retire', code: 'RET-1' });
      const assetId = await makeAsset({ projectId: p.id });
      await q(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, linked_by) VALUES ($1,'datoms','ret-link','admin',$2)`,
        p.id,
        adminUserId,
      );
      const counts = async () =>
        q(
          `SELECT (SELECT count(*) FROM core.project)::int AS p, (SELECT count(*) FROM core.project_source)::int AS s, (SELECT count(*) FROM core.asset)::int AS a`,
        );
      const before = await counts();
      const events: AccessChanged[] = [];
      const off = bus.subscribe((e) => void events.push(e));
      try {
        const res = await call('PATCH', `/admin/projects/${p.id}`, 'admin', { retired: true });
        expect(res.statusCode, res.body).toBe(200);
        const body = adminProjectSchema.parse(res.json());
        expect(body.retiredAt).not.toBeNull();
        expect(await counts()).toEqual(before);
        expect(events).toEqual([
          { action: 'admin.project_changed', userIds: [], projectIds: [p.id] },
        ]);
        expect((await q(`SELECT retired_at FROM core.project WHERE id = $1`, p.id))[0]).not.toEqual(
          { retired_at: null },
        );
        expect((await q(`SELECT project_id FROM core.asset WHERE id = $1`, assetId))[0]).toEqual({
          project_id: p.id,
        });
      } finally {
        off();
      }
      const list = (await call('GET', '/projects?limit=500', 'admin')).json<{
        items: { id: string }[];
      }>();
      expect(list.items.map((i) => i.id)).not.toContain(p.id);
      expect((await call('GET', `/projects/${p.id}`, 'admin')).statusCode).toBe(404);
      // The admin screens still reach it.
      expect((await call('GET', `/admin/projects/${p.id}`, 'admin')).statusCode).toBe(200);
      const all = (id: string, status: string) =>
        call('GET', `/admin/projects?status=${status}&limit=500`, 'admin').then((r) =>
          adminProjectPageSchema.parse(r.json()).items.some((i) => i.id === id),
        );
      expect(await all(p.id, 'active')).toBe(false);
      expect(await all(p.id, 'retired')).toBe(true);
      expect(await all(p.id, 'all')).toBe(true);
      const audit = await q(
        `SELECT details FROM audit.log WHERE target_id = $1 AND details->>'change' = 'retired'`,
        p.id,
      );
      expect(audit).toHaveLength(1);
      expect((audit[0] as { details: object }).details).toMatchObject({
        before: { retiredAt: null },
      });
    });

    it('a retired project cannot be edited or given links and assets; retiring twice is a no-op', async () => {
      const p = await makeProject({ name: 'Retired and locked' });
      const asset = await makeAsset();
      expect(
        (await call('PATCH', `/admin/projects/${p.id}`, 'admin', { retired: true })).statusCode,
      ).toBe(200);
      const total = await auditTotal();
      expect(
        (await call('PATCH', `/admin/projects/${p.id}`, 'admin', { retired: true })).statusCode,
      ).toBe(200);
      expect(await auditTotal()).toBe(total);
      expect(
        (await call('PATCH', `/admin/projects/${p.id}`, 'admin', { name: 'New name' })).statusCode,
      ).toBe(409);
      expect(
        (
          await call('POST', `/admin/projects/${p.id}/sources`, 'admin', {
            sourceSystem: 'datoms',
            externalId: 'retired-x',
          })
        ).statusCode,
      ).toBe(409);
      expect(
        (await call('POST', `/admin/projects/${p.id}/assets`, 'admin', { assetIds: [asset] }))
          .statusCode,
      ).toBe(409);
      expect(await auditTotal()).toBe(total);
    });

    it('restore clears retired_at; a name another active project took in the meantime is a 409', async () => {
      const p = await makeProject({ name: 'Come back' });
      await call('PATCH', `/admin/projects/${p.id}`, 'admin', { retired: true });
      const squatter = await makeProject({ name: 'Come back' }); // a retired project's name is free again
      expect(
        (await call('PATCH', `/admin/projects/${p.id}`, 'admin', { retired: false })).statusCode,
      ).toBe(409);
      await call('PATCH', `/admin/projects/${squatter.id}`, 'admin', { name: 'Come back later' });
      const res = await call('PATCH', `/admin/projects/${p.id}`, 'admin', { retired: false });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<AdminProject>().retiredAt).toBeNull();
      expect(await auditRows('unretired')).toHaveLength(1);
      // The audit row keeps the real time the project was retired.
      const retiredAt = (await auditRows('retired')).find(
        (r) => (r as { target_id: string }).target_id === p.id,
      ) as { details: { after: { retiredAt: string } } };
      expect((await auditRows('unretired')).at(-1)).toMatchObject({
        details: {
          before: { retiredAt: retiredAt.details.after.retiredAt },
          after: { retiredAt: null },
        },
      });
      expect((await call('GET', `/projects/${p.id}`, 'admin')).statusCode).toBe(200);
    });

    it('a project made from a source (an active created link) is not retired by an admin (409); after unlinking it can be', async () => {
      const before = await auditTotal();
      const res = await call('PATCH', `/admin/projects/${SAMPLE(9)}`, 'admin', { retired: true });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'project_has_created_link' });
      expect(await auditTotal()).toBe(before);
      expect((await q(`SELECT retired_at FROM core.project WHERE id = $1`, SAMPLE(9)))[0]).toEqual({
        retired_at: null,
      });
      const detail = adminProjectSchema.parse(
        (await call('GET', `/admin/projects/${SAMPLE(9)}`, 'admin')).json(),
      );
      const created = detail.sources.find((s) => s.linkMethod === 'created')!;
      expect(
        (
          await call('POST', `/admin/projects/${SAMPLE(9)}/sources/${created.id}/unlink`, 'admin', {
            reason: 'test',
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (await call('PATCH', `/admin/projects/${SAMPLE(9)}`, 'admin', { retired: true }))
          .statusCode,
      ).toBe(200);
      expect(
        (await call('PATCH', `/admin/projects/${SAMPLE(9)}`, 'admin', { retired: false }))
          .statusCode,
      ).toBe(200);
    });
  });

  describe('source links', () => {
    const link = (projectId: string, body: object, user = 'admin') =>
      call('POST', `/admin/projects/${projectId}/sources`, user, body);

    it('the sample seed: nine projects have a created link and sample 10 has none', async () => {
      const rows = await q(
        `SELECT p.id, count(s.id)::int AS links FROM core.project p LEFT JOIN core.project_source s ON s.project_id = p.id
          WHERE p.name LIKE 'Sample project %' GROUP BY p.id ORDER BY p.id`,
      );
      expect(rows).toHaveLength(10);
      expect(
        rows
          .filter((r) => (r as { links: number }).links === 0)
          .map((r) => (r as { id: string }).id),
      ).toEqual([SAMPLE(10)]);
    });

    it('links a source id, also before the source reports it, and audits it', async () => {
      const p = await makeProject({ name: 'Link target' });
      const res = await link(p.id, { sourceSystem: 'datoms', externalId: 'site-7' });
      expect(res.statusCode, res.body).toBe(201);
      const s = adminProjectSourceSchema.parse(res.json());
      expect(s).toMatchObject({
        projectId: p.id,
        sourceSystem: 'datoms',
        externalId: 'site-7',
        linkMethod: 'admin',
        feedsFields: false,
        linkedBy: adminUserId,
        firstSeenAt: null,
        lastSeenAt: null,
        retiredAt: null,
        unlinkedAt: null,
        active: true,
      });
      const detail = adminProjectSchema.parse(
        (await call('GET', `/admin/projects/${p.id}`, 'admin')).json(),
      );
      expect(detail.sources.map((x) => x.id)).toEqual([s.id]);
      expect(detail).toMatchObject({ activeSourceCount: 1, awaitingSource: false });
      const sources = adminProjectSourcesSchema.parse(
        (await call('GET', `/admin/projects/${p.id}/sources`, 'admin')).json(),
      );
      expect(sources.items).toEqual([s]);
      const rows = await q(
        `SELECT user_id, details FROM audit.log WHERE target_id = $1 AND details->>'change' = 'source_linked'`,
        p.id,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        user_id: adminUserId,
        details: {
          projectId: p.id,
          linkId: s.id,
          sourceSystem: 'datoms',
          externalId: 'site-7',
          before: null,
          after: { feedsFields: false, resolvedLinkTodo: false },
        },
      });
    });

    it('409 when the source id is already linked, to this or another project, and 422 for an unknown or disabled source system', async () => {
      const a = await makeProject({ name: 'Link A' });
      const b = await makeProject({ name: 'Link B' });
      expect((await link(a.id, { sourceSystem: 'datoms', externalId: 'dup-1' })).statusCode).toBe(
        201,
      );
      const before = await auditTotal();
      expect((await link(a.id, { sourceSystem: 'datoms', externalId: 'dup-1' })).statusCode).toBe(
        409,
      );
      const taken = await link(b.id, { sourceSystem: 'datoms', externalId: 'dup-1' });
      expect(taken.statusCode).toBe(409);
      expect(taken.json()).toMatchObject({ code: 'source_already_linked' });
      const unknown = await link(b.id, { sourceSystem: 'nosuch', externalId: 'dup-1' });
      expect(unknown.statusCode).toBe(422);
      expect(unknown.json()).toMatchObject({
        code: 'source_system_unavailable',
        detail: 'Unprocessable Entity.',
      });
      expect((await link(b.id, { sourceSystem: 'sample', externalId: 'dup-1' })).statusCode).toBe(
        422,
      ); // disabled
      expect(await auditTotal()).toBe(before);
      // The same id in another source system is a different identity.
      await q(`INSERT INTO core.source_system (code, name) VALUES ('hse', 'HSE test')`);
      expect((await link(b.id, { sourceSystem: 'hse', externalId: 'dup-1' })).statusCode).toBe(201);
    });

    it('P2-50c F3 (Q723): a source of models (bim, autodesk_forma) is 422 source_system_not_linkable; DATOMS is linked', async () => {
      const p = await makeProject({ name: 'Model sources' });
      // Both are enabled rows of core.source_system (0028, 0038): only the decision of Q723 refuses them.
      expect(
        await q(
          `SELECT code, enabled FROM core.source_system WHERE code IN ('bim', 'autodesk_forma') ORDER BY code`,
        ),
      ).toEqual([
        { code: 'autodesk_forma', enabled: true },
        { code: 'bim', enabled: true },
      ]);
      const before = await auditTotal();
      for (const sourceSystem of ['bim', 'autodesk_forma']) {
        const res = await link(p.id, { sourceSystem, externalId: 'model-src-1' });
        expect(res.statusCode, sourceSystem).toBe(422);
        expect(res.json()).toMatchObject({ code: 'source_system_not_linkable' });
      }
      expect(
        await q(`SELECT count(*)::int AS n FROM core.project_source WHERE project_id = $1`, p.id),
      ).toEqual([{ n: 0 }]);
      expect(await auditTotal()).toBe(before);
      expect(
        (await link(p.id, { sourceSystem: 'datoms', externalId: 'model-src-1' })).statusCode,
      ).toBe(201);
    });

    it("linking resolves the site's linking to-do item and unlinking reopens it; the link row is kept", async () => {
      const p = await makeProject({ name: 'Todo target' });
      await q(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, suggested_project_id) VALUES ('datoms','site','todo-site-1','{"name":"Reported"}',$1)`,
        p.id,
      );
      const res = await link(p.id, { sourceSystem: 'datoms', externalId: 'todo-site-1' });
      expect(res.statusCode, res.body).toBe(201);
      const s = res.json<AdminProjectSource>();
      expect(s.firstSeenAt).not.toBeNull(); // the source had reported it: the item says when
      const todo = async () =>
        (
          await q(
            `SELECT status, resolved_by, resolved_at FROM integration.link_todo WHERE external_id = 'todo-site-1'`,
          )
        )[0] as { status: string; resolved_by: string | null; resolved_at: Date | null };
      expect(await todo()).toMatchObject({ status: 'linked', resolved_by: adminUserId });
      expect((await todo()).resolved_at).not.toBeNull();
      expect(
        (
          (await q(`SELECT source_payload FROM core.project_source WHERE id = $1`, s.id))[0] as {
            source_payload: unknown;
          }
        ).source_payload,
      ).toEqual({ externalId: 'todo-site-1', name: 'Reported' });
      expect(
        ((await auditRows('source_linked')).at(-1) as { details: { after: object } }).details.after,
      ).toMatchObject({ resolvedLinkTodo: true });

      const rowsBefore = (
        (await q(`SELECT count(*)::int AS n FROM core.project_source`))[0] as { n: number }
      ).n;
      const un = await call('POST', `/admin/projects/${p.id}/sources/${s.id}/unlink`, 'admin', {
        reason: 'wrong site',
      });
      expect(un.statusCode, un.body).toBe(200);
      expect(adminProjectSourceSchema.parse(un.json())).toMatchObject({
        id: s.id,
        active: false,
        feedsFields: false,
        unlinkedBy: adminUserId,
        unlinkReason: 'wrong site',
      });
      expect(await todo()).toMatchObject({ status: 'open', resolved_by: null, resolved_at: null });
      expect(
        ((await q(`SELECT count(*)::int AS n FROM core.project_source`))[0] as { n: number }).n,
      ).toBe(rowsBefore);
      expect((await auditRows('source_unlinked')).at(-1)).toMatchObject({
        details: {
          linkId: s.id,
          after: { active: false, reason: 'wrong site', reopenedLinkTodo: true },
        },
      });
      const detail = adminProjectSchema.parse(
        (await call('GET', `/admin/projects/${p.id}`, 'admin')).json(),
      );
      expect(detail).toMatchObject({ activeSourceCount: 0, awaitingSource: true });
      expect(detail.sources).toHaveLength(1); // history stays
    });

    it('after an unlink the same id can be linked again, to the same or another project; the history keeps both rows', async () => {
      const a = await makeProject({ name: 'Relink A' });
      const b = await makeProject({ name: 'Relink B' });
      const first = (
        await link(a.id, { sourceSystem: 'datoms', externalId: 'relink-1' })
      ).json<AdminProjectSource>();
      expect(
        (await call('POST', `/admin/projects/${a.id}/sources/${first.id}/unlink`, 'admin', {}))
          .statusCode,
      ).toBe(200);
      expect(
        (await call('POST', `/admin/projects/${a.id}/sources/${first.id}/unlink`, 'admin', {}))
          .statusCode,
      ).toBe(409);
      const second = await link(b.id, { sourceSystem: 'datoms', externalId: 'relink-1' });
      expect(second.statusCode, second.body).toBe(201);
      expect(
        (
          (
            await q(
              `SELECT count(*)::int AS n FROM core.project_source WHERE external_id = 'relink-1'`,
            )
          )[0] as { n: number }
        ).n,
      ).toBe(2);
    });

    it('only one link of a project feeds its fields; switching it on and off is audited, and an unlinked link cannot be changed', async () => {
      const p = await makeProject({ name: 'Feeds' });
      const a = (
        await link(p.id, { sourceSystem: 'datoms', externalId: 'feed-a', feedsFields: true })
      ).json<AdminProjectSource>();
      expect(a.feedsFields).toBe(true);
      expect(
        (await link(p.id, { sourceSystem: 'datoms', externalId: 'feed-b', feedsFields: true }))
          .statusCode,
      ).toBe(409);
      const b = (
        await link(p.id, { sourceSystem: 'datoms', externalId: 'feed-b' })
      ).json<AdminProjectSource>();
      expect(
        (
          await call('PATCH', `/admin/projects/${p.id}/sources/${b.id}`, 'admin', {
            feedsFields: true,
          })
        ).statusCode,
      ).toBe(409);
      const off = await call('PATCH', `/admin/projects/${p.id}/sources/${a.id}`, 'admin', {
        feedsFields: false,
      });
      expect(off.statusCode, off.body).toBe(200);
      expect(off.json<AdminProjectSource>().feedsFields).toBe(false);
      const total = await auditTotal();
      expect(
        (
          await call('PATCH', `/admin/projects/${p.id}/sources/${a.id}`, 'admin', {
            feedsFields: false,
          })
        ).statusCode,
      ).toBe(200); // same value: no-op
      expect(await auditTotal()).toBe(total);
      expect(
        (
          await call('PATCH', `/admin/projects/${p.id}/sources/${b.id}`, 'admin', {
            feedsFields: true,
          })
        ).statusCode,
      ).toBe(200);
      expect((await auditRows('source_updated')).at(-1)).toMatchObject({
        details: { linkId: b.id, before: { feedsFields: false }, after: { feedsFields: true } },
      });
      await call('POST', `/admin/projects/${p.id}/sources/${b.id}/unlink`, 'admin', {});
      expect(
        (
          await call('PATCH', `/admin/projects/${p.id}/sources/${b.id}`, 'admin', {
            feedsFields: true,
          })
        ).statusCode,
      ).toBe(409);
    });

    it('404 for a link that belongs to another project', async () => {
      const a = await makeProject({ name: 'Own A' });
      const b = await makeProject({ name: 'Own B' });
      const s = (
        await link(a.id, { sourceSystem: 'datoms', externalId: 'own-1' })
      ).json<AdminProjectSource>();
      expect(
        (
          await call('PATCH', `/admin/projects/${b.id}/sources/${s.id}`, 'admin', {
            feedsFields: true,
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (await call('POST', `/admin/projects/${b.id}/sources/${s.id}/unlink`, 'admin', {}))
          .statusCode,
      ).toBe(404);
    });

    it('the API role may insert only admin links, and only the columns an admin link needs', async () => {
      const p = await makeProject({ name: 'Insert guard' });
      const api = new pg.Client({ connectionString: testDb.adminUrl });
      await api.connect();
      try {
        await api.query('SET ROLE nexus_api');
        const insert = (columns: string, values: string) =>
          api.query(
            `INSERT INTO core.project_source (project_id, source_system, external_id, ${columns}) VALUES ($1,'datoms',$2,${values})`,
            [p.id, `guard-${++seq}`],
          );
        await expect(insert('link_method', "'created'")).rejects.toMatchObject({ code: '42501' });
        await expect(insert('link_method', "'auto_name'")).rejects.toMatchObject({ code: '42501' });
        await expect(insert('link_method, source_name', "'admin','x'")).rejects.toMatchObject({
          code: '42501',
        });
        // Even 'admin' cannot be named: link_method is not a column the API may write; it defaults to 'admin'.
        await expect(
          insert('link_method, linked_by', `'admin','${adminUserId}'`),
        ).rejects.toMatchObject({ code: '42501' });
        await expect(insert('linked_by', `'${adminUserId}'`)).resolves.toBeDefined();
        expect(
          (
            await q(
              `SELECT link_method FROM core.project_source WHERE project_id = $1 AND external_id LIKE 'guard-%'`,
              p.id,
            )
          )[0],
        ).toEqual({ link_method: 'admin' });
        // Without linked_by the admin-link check fails: an API link always says who made it.
        await expect(insert('feeds_fields', 'false')).rejects.toMatchObject({ code: '23514' });
      } finally {
        await api.end();
      }
    });

    it('the API role can neither delete a link nor move it', async () => {
      const p = await makeProject({ name: 'Grants' });
      const s = (
        await link(p.id, { sourceSystem: 'datoms', externalId: 'grant-1' })
      ).json<AdminProjectSource>();
      const api = new pg.Client({ connectionString: testDb.adminUrl });
      await api.connect();
      try {
        await api.query('SET ROLE nexus_api');
        await expect(
          api.query(`DELETE FROM core.project_source WHERE id = $1`, [s.id]),
        ).rejects.toMatchObject({ code: '42501' });
        await expect(
          api.query(`UPDATE core.project_source SET project_id = $2 WHERE id = $1`, [
            s.id,
            SAMPLE(10),
          ]),
        ).rejects.toMatchObject({ code: '42501' });
        await expect(
          api.query(`UPDATE core.project_source SET external_id = 'other' WHERE id = $1`, [s.id]),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await api.end();
      }
    });
  });

  describe('assets', () => {
    const assign = (projectId: string, assetIds: string[], user = 'admin') =>
      call('POST', `/admin/projects/${projectId}/assets`, user, { assetIds });
    const remove = (projectId: string, assetIds: string[], user = 'admin') =>
      call('POST', `/admin/projects/${projectId}/assets/remove`, user, { assetIds });
    const projectOf = async (assetId: string) =>
      (
        (await q(`SELECT project_id FROM core.asset WHERE id = $1`, assetId))[0] as {
          project_id: string | null;
        }
      ).project_id;

    it('assigns unassigned assets, reports unchanged ones, resolves their linking to-do items and audits once', async () => {
      const p = await makeProject({ name: 'Asset target' });
      const [a1, a2, a3] = [
        await makeAsset(),
        await makeAsset(),
        await makeAsset({ kind: 'site_metric' }),
      ];
      await q(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload) SELECT 'datoms','asset', external_id, '{}' FROM core.asset WHERE id = $1`,
        a1,
      );
      const res = await assign(p.id, [a1, a2, a3]);
      expect(res.statusCode, res.body).toBe(200);
      const body = adminProjectAssetsResultSchema.parse(res.json());
      expect([...body.changed].sort()).toEqual([a1, a2, a3].sort());
      expect(body.unchanged).toEqual([]);
      expect(await projectOf(a1)).toBe(p.id);
      expect(
        (
          await q(
            `SELECT status, resolved_by FROM integration.link_todo WHERE entity_type = 'asset' AND status <> 'open'`,
          )
        )[0],
      ).toEqual({ status: 'linked', resolved_by: adminUserId });
      const rows = await q(
        `SELECT details FROM audit.log WHERE target_id = $1 AND details->>'change' = 'assets_assigned'`,
        p.id,
      );
      expect(rows).toHaveLength(1);
      expect((rows[0] as { details: Record<string, unknown> }).details).toMatchObject({
        projectId: p.id,
        assetIds: expect.arrayContaining([a1, a2, a3]),
        before: { fromProjectIds: [], withoutProject: 3 },
        after: { projectId: p.id, count: 3, resolvedLinkTodos: 1 },
      });
      const auditedBefore = (await auditRows('assets_assigned')).length;
      const again = adminProjectAssetsResultSchema.parse((await assign(p.id, [a1, a2])).json());
      expect(again.changed).toEqual([]);
      expect([...again.unchanged].sort()).toEqual([a1, a2].sort());
      expect(await auditRows('assets_assigned')).toHaveLength(auditedBefore); // nothing changed: nothing audited
      const detail = adminProjectSchema.parse(
        (await call('GET', `/admin/projects/${p.id}`, 'admin')).json(),
      );
      expect(detail.assetCount).toBe(3);
      // Equipment counts only physical assets (ADR 0009): the site metric is not equipment.
      const equipment = (await call('GET', `/projects/${p.id}`, 'admin')).json<{
        equipmentCount: number;
      }>();
      expect(equipment.equipmentCount).toBe(2);
    });

    it('assign and unassign signal both projects after commit, and nothing when nothing changed', async () => {
      const a = await makeProject({ name: 'Signal A' });
      const b = await makeProject({ name: 'Signal B' });
      const asset = await makeAsset({ projectId: a.id });
      const events: AccessChanged[] = [];
      const off = bus.subscribe((e) => void events.push(e));
      try {
        expect((await assign(b.id, [asset])).statusCode).toBe(200);
        expect(events).toEqual([
          { action: 'admin.project_changed', userIds: [], projectIds: [b.id, a.id] },
        ]);
        events.length = 0;
        expect((await assign(b.id, [asset])).statusCode).toBe(200); // unchanged
        expect(events).toEqual([]);
        expect((await remove(b.id, [asset])).statusCode).toBe(200);
        expect(events).toEqual([
          { action: 'admin.project_changed', userIds: [], projectIds: [b.id] },
        ]);
      } finally {
        off();
      }
    });

    it('moving an asset keeps its old placement in the audit row (before.placements)', async () => {
      const from = await makeProject({ name: 'Placement from' });
      const to = await makeProject({ name: 'Placement to' });
      const building = (
        (
          await q(
            `INSERT INTO core.building (project_id, name) VALUES ($1,'B') RETURNING id`,
            from.id,
          )
        )[0] as { id: string }
      ).id;
      const asset = await makeAsset({ projectId: from.id });
      await q(`UPDATE core.asset SET building_id = $2 WHERE id = $1`, asset, building);
      expect((await assign(to.id, [asset])).statusCode).toBe(200);
      expect((await auditRows('assets_assigned')).at(-1)).toMatchObject({
        details: {
          before: {
            placements: [{ assetId: asset, buildingId: building, levelId: null, zoneId: null }],
          },
        },
      });
      await q(`UPDATE core.asset SET building_id = NULL WHERE id = $1`, asset);
      expect((await remove(to.id, [asset])).statusCode).toBe(200);
      expect((await auditRows('assets_unassigned')).at(-1)).toMatchObject({
        details: { before: { placements: [] } },
      });
    });

    it('moving an asset from another project clears its building, level and zone and is audited with the old project', async () => {
      const from = await makeProject({ name: 'Asset from' });
      const to = await makeProject({ name: 'Asset to' });
      const building = (
        (
          await q(
            `INSERT INTO core.building (project_id, name) VALUES ($1,'B') RETURNING id`,
            from.id,
          )
        )[0] as { id: string }
      ).id;
      const zone = (
        (
          await q(`INSERT INTO core.zone (project_id, name) VALUES ($1,'Z') RETURNING id`, from.id)
        )[0] as { id: string }
      ).id;
      const asset = await makeAsset({ projectId: from.id });
      await q(
        `UPDATE core.asset SET building_id = $2, zone_id = $3 WHERE id = $1`,
        asset,
        building,
        zone,
      );
      expect((await assign(to.id, [asset])).statusCode).toBe(200);
      expect(
        (
          await q(
            `SELECT project_id, building_id, level_id, zone_id FROM core.asset WHERE id = $1`,
            asset,
          )
        )[0],
      ).toEqual({ project_id: to.id, building_id: null, level_id: null, zone_id: null });
      expect((await auditRows('assets_assigned')).at(-1)).toMatchObject({
        details: { before: { fromProjectIds: [from.id], withoutProject: 0 } },
      });
      // The building and zone themselves stay with their project.
      expect(
        (
          (await q(`SELECT count(*)::int AS n FROM core.building WHERE id = $1`, building))[0] as {
            n: number;
          }
        ).n,
      ).toBe(1);
    });

    it('is all or nothing: an unknown id is a 404 and a retired asset a 409, and nothing changes', async () => {
      const p = await makeProject({ name: 'Atomic' });
      const ok = await makeAsset();
      const gone = await makeAsset({ retired: true });
      const before = await auditTotal();
      expect((await assign(p.id, [ok, NOBODY])).statusCode).toBe(404);
      const retired = await assign(p.id, [ok, gone]);
      expect(retired.statusCode).toBe(409);
      expect(retired.json()).toMatchObject({ code: 'asset_retired' });
      expect(await projectOf(ok)).toBeNull();
      expect(await auditTotal()).toBe(before);
    });

    it('unassigns assets of the project (project becomes null, rows stay), reopens their to-do items and audits', async () => {
      const p = await makeProject({ name: 'Unassign' });
      const other = await makeProject({ name: 'Unassign other' });
      const mine = await makeAsset({ projectId: p.id });
      const theirs = await makeAsset({ projectId: other.id });
      await q(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, status, resolved_by, resolved_at) SELECT 'datoms','asset', external_id, '{}', 'linked', $2, now() FROM core.asset WHERE id = $1`,
        mine,
        adminUserId,
      );
      const assetRows = ((await q(`SELECT count(*)::int AS n FROM core.asset`))[0] as { n: number })
        .n;
      const res = await remove(p.id, [mine, theirs]);
      expect(res.statusCode, res.body).toBe(200);
      expect(adminProjectAssetsResultSchema.parse(res.json())).toEqual({
        changed: [mine],
        unchanged: [theirs],
      });
      expect(await projectOf(mine)).toBeNull();
      expect(await projectOf(theirs)).toBe(other.id);
      expect(((await q(`SELECT count(*)::int AS n FROM core.asset`))[0] as { n: number }).n).toBe(
        assetRows,
      );
      expect(
        (
          await q(
            `SELECT status, resolved_by FROM integration.link_todo WHERE entity_type = 'asset' AND external_id = (SELECT external_id FROM core.asset WHERE id = $1)`,
            mine,
          )
        )[0],
      ).toEqual({ status: 'open', resolved_by: null });
      expect((await auditRows('assets_unassigned')).at(-1)).toMatchObject({
        details: {
          projectId: p.id,
          assetIds: [mine],
          after: { projectId: null, reopenedLinkTodos: 1 },
        },
      });
      expect((await remove(p.id, [NOBODY])).statusCode).toBe(404);
    });

    describe('expectedProjects (the caller says where it believes the assets are)', () => {
      it('moves when every asset is where the caller believes, upper-case ids too', async () => {
        const from = await makeProject({ name: 'Expected from' });
        const to = await makeProject({ name: 'Expected to' });
        const moved = await makeAsset({ projectId: from.id });
        const loose = await makeAsset();
        const res = await assignFrom(to.id, [
          { assetId: moved.toUpperCase(), projectId: from.id.toUpperCase() },
          { assetId: loose, projectId: null },
        ]);
        expect(res.statusCode, res.body).toBe(200);
        expect([...adminProjectAssetsResultSchema.parse(res.json()).changed].sort()).toEqual(
          [moved, loose].sort(),
        );
        expect([await projectOf(moved), await projectOf(loose)]).toEqual([to.id, to.id]);
      });

      it('409 in each way an asset can be elsewhere, without naming the project it is in', async () => {
        const believed = await makeProject({ name: 'Expected believed' });
        const actual = await makeProject({ name: 'Expected actual' });
        const to = await makeProject({ name: 'Expected target' });
        const inActual = await makeAsset({ projectId: actual.id });
        const loose = await makeAsset();
        const before = await auditTotal();
        for (const [assetId, projectId] of [
          [inActual, believed.id], // another project
          [inActual, null], // believed to be in none
          [loose, believed.id], // taken out in the meantime
          [loose, to.id], // was in the target, and no longer is
        ] as const) {
          expectChanged(await assignFrom(to.id, [{ assetId, projectId }]), actual.id, actual.name);
        }
        expect(await projectOf(inActual)).toBe(actual.id);
        expect(await projectOf(loose)).toBeNull();
        expect(await auditTotal()).toBe(before);
      });

      it('one asset that is elsewhere changes none: no move, no period, no to-do, no audit row, no signal', async () => {
        const other = await makeProject({ name: 'Expected other' });
        const to = await makeProject({ name: 'Expected all or nothing' });
        const loose = await makeAsset();
        const elsewhere = await makeAsset({ projectId: other.id });
        await q(
          `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload) SELECT 'datoms','asset', external_id, '{}' FROM core.asset WHERE id = $1`,
          loose,
        );
        const before = await auditTotal();
        const signals: AccessChanged[] = [];
        const stop = bus.subscribe((e) => void signals.push(e));
        expectChanged(
          await assignFrom(to.id, [
            { assetId: loose, projectId: null },
            { assetId: elsewhere, projectId: null },
          ]),
          other.id,
        );
        stop();
        expect(await projectOf(loose)).toBeNull();
        expect(await projectOf(elsewhere)).toBe(other.id);
        expect(
          await q(`SELECT 1 FROM core.asset_project_period WHERE asset_id = $1`, loose),
        ).toEqual([]);
        expect(
          (
            await q(
              `SELECT status FROM integration.link_todo WHERE entity_type = 'asset' AND external_id = (SELECT external_id FROM core.asset WHERE id = $1)`,
              loose,
            )
          )[0],
        ).toEqual({ status: 'open' });
        expect(await auditTotal()).toBe(before);
        expect(signals).toEqual([]);
      });

      it('an asset already in the target is unchanged, whatever was believed', async () => {
        const other = await makeProject({ name: 'Expected stale' });
        const to = await makeProject({ name: 'Expected already' });
        const there = await makeAsset({ projectId: to.id });
        const before = await auditTotal();
        for (const projectId of [null, other.id, to.id]) {
          const res = await assignFrom(to.id, [{ assetId: there, projectId }]);
          expect(res.statusCode, res.body).toBe(200);
          expect(res.json()).toEqual({ changed: [], unchanged: [there] });
        }
        expect(await auditTotal()).toBe(before);
      });

      it('an asset without an expectation is not checked', async () => {
        const other = await makeProject({ name: 'Expected partly' });
        const to = await makeProject({ name: 'Expected partly to' });
        const [named, unnamed] = [await makeAsset(), await makeAsset({ projectId: other.id })];
        const res = await call('POST', `/admin/projects/${to.id}/assets`, 'admin', {
          assetIds: [named, unnamed],
          expectedProjects: [{ assetId: named, projectId: null }],
        });
        expect(res.statusCode, res.body).toBe(200);
        expect(await projectOf(unnamed)).toBe(to.id);
      });

      it('two admins at once: one moves the asset, the other is told it changed', async () => {
        for (let round = 0; round < 5; round += 1) {
          const from = await makeProject();
          const [x, y] = [await makeProject(), await makeProject()];
          const asset = await makeAsset({ projectId: from.id });
          const results = await Promise.all(
            [x, y].map((to) => assignFrom(to.id, [{ assetId: asset, projectId: from.id }])),
          );
          expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
          const lost = results[0]!.statusCode === 409 ? 0 : 1;
          expectChanged(results[lost]!, [x, y][1 - lost]!.id);
          expect(await projectOf(asset)).toBe([x, y][1 - lost]!.id);
        }
      });

      it('a move that commits while the call waits for the lock is seen', async () => {
        const [from, other, to] = [await makeProject(), await makeProject(), await makeProject()];
        const asset = await makeAsset({ projectId: from.id });
        await q('BEGIN');
        let answered = false;
        let pending: ReturnType<typeof assignFrom> | undefined;
        try {
          await q(`UPDATE core.asset SET project_id = $2 WHERE id = $1`, asset, other.id);
          pending = assignFrom(to.id, [{ assetId: asset, projectId: from.id }]);
          void pending.then(() => (answered = true));
          await waitFor(
            async () =>
              (
                await q(
                  `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
                )
              ).length > 0,
          );
          expect(answered).toBe(false);
        } finally {
          await q('COMMIT');
        }
        expectChanged(await pending!, other.id);
        expect(await projectOf(asset)).toBe(other.id);
      });
    });

    it('GET /admin/assets lists assets with and without a project, filters, and pages', async () => {
      const p = await makeProject({ name: 'Listing' });
      const inP = await makeAsset({ projectId: p.id });
      const loose = await makeAsset();
      const retired = await makeAsset({ retired: true });
      const list = async (query: string) =>
        adminAssetPageSchema.parse((await call('GET', `/admin/assets?${query}`, 'admin')).json());
      expect((await list(`projectId=${p.id}`)).items.map((a) => a.id)).toEqual([inP]);
      const unassigned = (await list('unassigned=true&limit=500')).items;
      expect(unassigned.map((a) => a.id)).toContain(loose);
      expect(unassigned.every((a) => a.projectId === null && a.projectName === null)).toBe(true);
      expect(unassigned.map((a) => a.id)).not.toContain(retired);
      expect(
        (await list('unassigned=true&includeRetired=true&limit=500')).items.map((a) => a.id),
      ).toContain(retired);
      expect(
        (await list('unassigned=false&limit=500')).items.every((a) => a.projectId !== null),
      ).toBe(true);
      expect((await list(`projectId=${p.id}`)).items[0]).toMatchObject({
        projectName: 'Listing',
        kind: 'physical',
        sourceSystem: 'datoms',
        retired: false,
      });
      const first = await list('unassigned=true&limit=1');
      expect(first.items).toHaveLength(1);
      expect(first.nextCursor).not.toBeNull();
      const second = await list(`unassigned=true&limit=1&cursor=${first.nextCursor}`);
      expect(second.items[0]!.id).not.toBe(first.items[0]!.id);
      expect((await list('q=Asset')).items.length).toBeGreaterThan(0);
    });

    it('GET /admin/assets?ids= reads exactly those assets, with the other filters and the paging', async () => {
      const p = await makeProject({ name: 'Read by id' });
      const inP = await makeAsset({ projectId: p.id });
      const loose = await makeAsset();
      const retired = await makeAsset({ projectId: p.id, retired: true });
      await makeAsset({ projectId: p.id });
      // A name no search finds by typing it, and one that cannot be cut at 100 characters.
      await q(`UPDATE core.asset SET name = $2 WHERE id = $1`, inP, 'Unit\u00a077');
      await q(
        `UPDATE core.asset SET name = $2 WHERE id = $1`,
        loose,
        `${'x'.repeat(99)}\u{1F3D7} end`,
      );
      const list = async (query: string) => {
        const res = await call('GET', `/admin/assets?${query}`, 'admin');
        expect(res.statusCode, res.body).toBe(200);
        return adminAssetPageSchema.parse(res.json());
      };
      const idsOf = async (query: string) => (await list(query)).items.map((a) => a.id);
      const all = `ids=${[loose, retired, inP, NOBODY].join(',')}`;
      expect((await list(all)).items).toMatchObject([
        { id: inP, name: 'Unit\u00a077', projectId: p.id, projectName: 'Read by id' },
        { id: loose, projectId: null, projectName: null },
      ]);
      expect((await idsOf(`${all}&includeRetired=true`)).sort()).toEqual(
        [inP, loose, retired].sort(),
      );
      expect(await idsOf(`${all}&projectId=${p.id}`)).toEqual([inP]);
      expect(await idsOf(`${all}&unassigned=true`)).toEqual([loose]);
      expect(await idsOf(`ids=${inP.toUpperCase()}`)).toEqual([inP]);
      const first = await list(`${all}&limit=1`);
      expect(first.items.map((a) => a.id)).toEqual([inP]);
      expect(await idsOf(`${all}&limit=1&cursor=${first.nextCursor}`)).toEqual([loose]);
      expect(await idsOf(`ids=${manyIds(99)},${inP}&limit=100`)).toEqual([inP]);
    });

    it('GET /admin/assets pages on from the longest asset name the worker stores, in a 3-byte script', async () => {
      const p = await makeProject({ name: 'Long asset names' });
      const ids = [await makeAsset({ projectId: p.id }), await makeAsset({ projectId: p.id })];
      // MAX_TEXT_CHARS = 512 in packages/datoms-client.
      await q(`UPDATE core.asset SET name = $2 WHERE id = ANY($1::uuid[])`, ids, 'अ'.repeat(512));
      const seen: string[] = [];
      let cursor = '';
      for (let page = 0; page < 2; page += 1) {
        const res = await call(
          'GET',
          `/admin/assets?projectId=${p.id}&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
          'admin',
        );
        expect(res.statusCode, res.body).toBe(200);
        const body = adminAssetPageSchema.parse(res.json());
        seen.push(...body.items.map((a) => a.id));
        cursor = body.nextCursor ?? '';
      }
      expect(seen).toEqual([...ids].sort());
      expect(cursor).toBe('');
    });
  });

  describe('asset project periods (history stays with its project)', () => {
    interface Period {
      project_id: string;
      valid_from: Date;
      valid_to: Date | null;
    }
    const periods = async (assetId: string): Promise<Period[]> =>
      (await q(
        `SELECT project_id, valid_from, valid_to FROM core.asset_project_period WHERE asset_id = $1 ORDER BY valid_from, valid_to NULLS LAST`,
        assetId,
      )) as Period[];
    /** `now` is the database's own clock: Node's can be a millisecond behind the period that just opened. */
    const at = async (assetId: string, ts: string): Promise<string | null> =>
      (
        (await q(`SELECT core.asset_project_at($1, $2::timestamptz) AS p`, assetId, ts))[0] as {
          p: string | null;
        }
      ).p;
    const move = (projectId: string, assetIds: string[]) =>
      call('POST', `/admin/projects/${projectId}/assets`, 'admin', { assetIds });

    it('assign A, then B: the periods are [A, t1) and [B, t1, open); the helper answers by time', async () => {
      const a = await makeProject({ name: 'Period A' });
      const b = await makeProject({ name: 'Period B' });
      const asset = await makeAsset();
      expect(await periods(asset)).toEqual([]); // no project, no period
      expect((await move(a.id, [asset])).statusCode).toBe(200);
      const [first] = await periods(asset);
      expect(first).toMatchObject({ project_id: a.id, valid_to: null });
      await new Promise((r) => setTimeout(r, 30));
      expect((await move(b.id, [asset])).statusCode).toBe(200);
      const rows = await periods(asset);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ project_id: a.id });
      expect(rows[1]).toMatchObject({ project_id: b.id, valid_to: null });
      const t0 = rows[0]!.valid_from;
      const t1 = rows[1]!.valid_from;
      expect(rows[0]!.valid_to).toEqual(t1); // closed at the moment of the move, no gap, no overlap
      expect(t1.getTime()).toBeGreaterThan(t0.getTime());
      const iso = (d: Date, ms = 0) => new Date(d.getTime() + ms).toISOString();
      expect(await at(asset, iso(t0, -1))).toBeNull();
      expect(await at(asset, iso(t0, 1))).toBe(a.id);
      expect(await at(asset, iso(t1, -1))).toBe(a.id);
      expect(await at(asset, iso(t1, 1))).toBe(b.id);
      // Exactly at the move the new period is in force (half-open: valid_to is excluded), to the microsecond.
      const edge = (
        await q(
          `SELECT core.asset_project_at($1, valid_from) AS p,
                  core.asset_project_at($1, valid_from - interval '1 microsecond') AS before
             FROM core.asset_project_period WHERE asset_id = $1 AND project_id = $2`,
          asset,
          b.id,
        )
      )[0];
      expect(edge).toEqual({ p: b.id, before: a.id });
      expect(await at(asset, 'now')).toBe(b.id);
      // The unassigned and unknown cases.
      expect(await at(NOBODY, 'now')).toBeNull();
    });

    it('unassign closes the open period and opens none; assigning again opens a new one', async () => {
      const a = await makeProject({ name: 'Period unassign' });
      const asset = await makeAsset({ projectId: a.id }); // inserted with a project: the trigger opens a period
      expect(await periods(asset)).toMatchObject([{ project_id: a.id, valid_to: null }]);
      expect(
        (
          await call('POST', `/admin/projects/${a.id}/assets/remove`, 'admin', {
            assetIds: [asset],
          })
        ).statusCode,
      ).toBe(200);
      const closed = await periods(asset);
      expect(closed).toHaveLength(1);
      expect(closed[0]!.valid_to).not.toBeNull();
      expect(await at(asset, 'now')).toBeNull();
      expect((await move(a.id, [asset])).statusCode).toBe(200);
      const again = await periods(asset);
      expect(again.map((r) => r.valid_to === null)).toEqual([false, true]);
    });

    it("concurrent moves never leave two open periods, and the open one is the asset's project", async () => {
      const projects = await Promise.all(
        [1, 2, 3, 4, 5, 6].map((i) => makeProject({ name: `Race period ${i}` })),
      );
      const asset = await makeAsset();
      const results = await Promise.all(projects.map((p) => move(p.id, [asset])));
      expect(results.map((r) => r.statusCode)).toEqual(results.map(() => 200));
      const open = (await periods(asset)).filter((r) => r.valid_to === null);
      expect(open).toHaveLength(1);
      expect(
        (
          (await q(`SELECT project_id FROM core.asset WHERE id = $1`, asset))[0] as {
            project_id: string;
          }
        ).project_id,
      ).toBe(open[0]!.project_id);
    });

    it('periods follow every writer: a plain SQL move and the migration backfill rule', async () => {
      const a = await makeProject({ name: 'Period sql A' });
      const b = await makeProject({ name: 'Period sql B' });
      const asset = await makeAsset({ projectId: a.id });
      await q(`UPDATE core.asset SET project_id = $2 WHERE id = $1`, asset, b.id);
      await q(`UPDATE core.asset SET name = 'renamed' WHERE id = $1`, asset); // no change of project: no period
      expect((await periods(asset)).map((r) => r.project_id)).toEqual([a.id, b.id]);
      // Every assigned asset has exactly one open period for its current project.
      const bad = await q(`
        SELECT a.id FROM core.asset a
         WHERE a.project_id IS NOT NULL
           AND (SELECT count(*) FROM core.asset_project_period p WHERE p.asset_id = a.id AND p.valid_to IS NULL AND p.project_id = a.project_id) <> 1`);
      expect(bad).toEqual([]);
    });

    it('the closed period keeps the placement the asset had', async () => {
      const a = await makeProject({ name: 'Placement period A' });
      const b = await makeProject({ name: 'Placement period B' });
      const building = (
        (
          await q(`INSERT INTO core.building (project_id, name) VALUES ($1,'B') RETURNING id`, a.id)
        )[0] as { id: string }
      ).id;
      const asset = await makeAsset({ projectId: a.id });
      await q(`UPDATE core.asset SET building_id = $2 WHERE id = $1`, asset, building);
      expect((await move(b.id, [asset])).statusCode).toBe(200);
      const rows = (await q(
        `SELECT project_id, building_id, level_id, zone_id FROM core.asset_project_period WHERE asset_id = $1 ORDER BY valid_from`,
        asset,
      )) as { project_id: string; building_id: string | null }[];
      expect(rows[0]).toMatchObject({
        project_id: a.id,
        building_id: building,
        level_id: null,
        zone_id: null,
      });
      expect(rows[1]).toMatchObject({ project_id: b.id, building_id: null }); // the open period has none yet
    });

    it('an asset first seen at t0 and first assigned at t1: the first project owns what came before', async () => {
      const a = await makeProject({ name: 'First project' });
      const asset = await makeAsset();
      const created = (
        (
          await q(
            `SELECT least(created_at, first_seen_at) AS t0 FROM core.asset WHERE id = $1`,
            asset,
          )
        )[0] as { t0: Date }
      ).t0;
      await new Promise((r) => setTimeout(r, 30));
      expect((await move(a.id, [asset])).statusCode).toBe(200);
      const [first] = await periods(asset);
      expect(first!.valid_from).toEqual(created); // not the time of the assignment
      expect(await at(asset, new Date(created.getTime() + 1).toISOString())).toBe(a.id);
      expect(await at(asset, new Date(created.getTime() - 5).toISOString())).toBeNull();
    });

    it('a clock that stepped back cannot make a re-assignment overlap the earlier period', async () => {
      const a = await makeProject({ name: 'Clock A' });
      const b = await makeProject({ name: 'Clock B' });
      const asset = await makeAsset();
      expect((await move(a.id, [asset])).statusCode).toBe(200);
      expect((await move(b.id, [asset])).statusCode).toBe(200);
      // Simulate a clock that was ahead: every period of the asset sits an hour in the future.
      // (The overlap trigger is paused for this one statement: a shift moves rows one at a time.)
      await q(
        `ALTER TABLE core.asset_project_period DISABLE TRIGGER asset_project_period_no_overlap`,
      );
      await q(
        `UPDATE core.asset_project_period SET valid_from = valid_from + interval '1 hour', valid_to = valid_to + interval '1 hour' WHERE asset_id = $1`,
        asset,
      );
      await q(
        `ALTER TABLE core.asset_project_period ENABLE TRIGGER asset_project_period_no_overlap`,
      );
      expect((await move(a.id, [asset])).statusCode).toBe(200);
      const rows = await periods(asset);
      expect(rows.map((r) => r.project_id)).toEqual([a.id, b.id, a.id]);
      expect(rows.filter((r) => r.valid_to === null)).toHaveLength(1);
      for (let i = 1; i < rows.length; i += 1) {
        expect(rows[i]!.valid_from.getTime()).toBeGreaterThanOrEqual(
          rows[i - 1]!.valid_to!.getTime(),
        );
      }
    });

    it('two periods of one asset cannot overlap', async () => {
      const a = await makeProject({ name: 'Period overlap' });
      const asset = await makeAsset({ projectId: a.id });
      await expect(
        admin.query(
          `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to) VALUES ($1,$2, now() - interval '1 hour', now() + interval '1 hour')`,
          [asset, a.id],
        ),
      ).rejects.toMatchObject({ code: '23P01' });
      await expect(
        admin.query(`INSERT INTO core.asset_project_period (asset_id, project_id) VALUES ($1,$2)`, [
          asset,
          a.id,
        ]),
      ).rejects.toMatchObject({ code: '23P01' }); // a second open period
    });

    it('no role can write a period: the API and the worker have SELECT only', async () => {
      const a = await makeProject({ name: 'Period grants' });
      const asset = await makeAsset({ projectId: a.id });
      const period = (
        (await q(`SELECT id FROM core.asset_project_period WHERE asset_id = $1`, asset))[0] as {
          id: string;
        }
      ).id;
      for (const role of ['nexus_api', 'nexus_worker']) {
        const c = new pg.Client({ connectionString: testDb.adminUrl });
        await c.connect();
        try {
          await c.query(`SET ROLE ${role}`);
          for (const statement of [
            `DELETE FROM core.asset_project_period WHERE id = '${period}'`,
            `UPDATE core.asset_project_period SET project_id = project_id WHERE id = '${period}'`,
            `UPDATE core.asset_project_period SET valid_to = now() WHERE id = '${period}'`,
            `INSERT INTO core.asset_project_period (asset_id, project_id) VALUES ('${asset}','${a.id}')`,
          ]) {
            await expect(c.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
              code: '42501',
            });
          }
          expect(
            (await c.query(`SELECT core.asset_project_at('${asset}', now()) AS p`)).rows[0],
          ).toEqual({ p: a.id });
        } finally {
          await c.end();
        }
      }
    });
  });

  describe('a failed audit write rolls the change back', () => {
    const failOnce = () =>
      vi
        .spyOn(app.get(AuditWriter), 'record')
        .mockRejectedValueOnce(new Error('partition missing'));

    it('create', async () => {
      const spy = failOnce();
      const before = await projectCount();
      const res = await call('POST', '/admin/projects', 'admin', { name: 'Rolled back' });
      expect(res.statusCode).toBe(500);
      expect(await projectCount()).toBe(before);
      spy.mockRestore();
    });

    it('update', async () => {
      const p = await makeProject({ name: 'Rollback update' });
      const spy = failOnce();
      expect(
        (
          await call('PATCH', `/admin/projects/${p.id}`, 'admin', {
            name: 'Changed',
            state: 'active',
          })
        ).statusCode,
      ).toBe(500);
      expect(
        (await q(`SELECT name, state, state_origin FROM core.project WHERE id = $1`, p.id))[0],
      ).toEqual({ name: 'Rollback update', state: 'unknown', state_origin: 'admin' });
      spy.mockRestore();
    });

    it('retire (and no live-connection signal is sent)', async () => {
      const p = await makeProject({ name: 'Rollback retire' });
      const events: AccessChanged[] = [];
      const off = bus.subscribe((e) => void events.push(e));
      const spy = failOnce();
      try {
        expect(
          (await call('PATCH', `/admin/projects/${p.id}`, 'admin', { retired: true })).statusCode,
        ).toBe(500);
        expect((await q(`SELECT retired_at FROM core.project WHERE id = $1`, p.id))[0]).toEqual({
          retired_at: null,
        });
        expect(events).toEqual([]);
      } finally {
        off();
        spy.mockRestore();
      }
    });

    it('link and unlink, including the to-do item', async () => {
      const p = await makeProject({ name: 'Rollback link' });
      await q(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload) VALUES ('datoms','site','rb-site','{}')`,
      );
      const spy = failOnce();
      expect(
        (
          await call('POST', `/admin/projects/${p.id}/sources`, 'admin', {
            sourceSystem: 'datoms',
            externalId: 'rb-site',
          })
        ).statusCode,
      ).toBe(500);
      expect(
        (
          (
            await q(
              `SELECT count(*)::int AS n FROM core.project_source WHERE external_id = 'rb-site'`,
            )
          )[0] as { n: number }
        ).n,
      ).toBe(0);
      expect(
        (await q(`SELECT status FROM integration.link_todo WHERE external_id = 'rb-site'`))[0],
      ).toEqual({ status: 'open' });
      spy.mockRestore();

      const s = (
        await call('POST', `/admin/projects/${p.id}/sources`, 'admin', {
          sourceSystem: 'datoms',
          externalId: 'rb-site',
        })
      ).json<AdminProjectSource>();
      const spy2 = failOnce();
      expect(
        (await call('POST', `/admin/projects/${p.id}/sources/${s.id}/unlink`, 'admin', {}))
          .statusCode,
      ).toBe(500);
      expect(
        (await q(`SELECT unlinked_at FROM core.project_source WHERE id = $1`, s.id))[0],
      ).toEqual({ unlinked_at: null });
      expect(
        (await q(`SELECT status FROM integration.link_todo WHERE external_id = 'rb-site'`))[0],
      ).toEqual({ status: 'linked' });
      spy2.mockRestore();
    });

    it('assign and unassign', async () => {
      const p = await makeProject({ name: 'Rollback assets' });
      const asset = await makeAsset();
      const spy = failOnce();
      expect(
        (await call('POST', `/admin/projects/${p.id}/assets`, 'admin', { assetIds: [asset] }))
          .statusCode,
      ).toBe(500);
      expect((await q(`SELECT project_id FROM core.asset WHERE id = $1`, asset))[0]).toEqual({
        project_id: null,
      });
      spy.mockRestore();
      await call('POST', `/admin/projects/${p.id}/assets`, 'admin', { assetIds: [asset] });
      const spy2 = failOnce();
      expect(
        (
          await call('POST', `/admin/projects/${p.id}/assets/remove`, 'admin', {
            assetIds: [asset],
          })
        ).statusCode,
      ).toBe(500);
      expect((await q(`SELECT project_id FROM core.asset WHERE id = $1`, asset))[0]).toEqual({
        project_id: p.id,
      });
      spy2.mockRestore();
    });
  });

  describe('concurrency', () => {
    it('two creates of the same name at once: one wins, the other is a 409', async () => {
      const results = await Promise.all(
        [1, 2, 3].map(() =>
          call('POST', '/admin/projects', 'admin', { name: 'Race name', code: 'RACE-1' }),
        ),
      );
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
      expect(
        (
          (await q(`SELECT count(*)::int AS n FROM core.project WHERE name = 'Race name'`))[0] as {
            n: number;
          }
        ).n,
      ).toBe(1);
    });

    it('two links of the same source id at once: one wins', async () => {
      const a = await makeProject({ name: 'Race link A' });
      const b = await makeProject({ name: 'Race link B' });
      const results = await Promise.all(
        [a, b].map((p) =>
          call('POST', `/admin/projects/${p.id}/sources`, 'admin', {
            sourceSystem: 'datoms',
            externalId: 'race-link',
          }),
        ),
      );
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    });
  });
});
