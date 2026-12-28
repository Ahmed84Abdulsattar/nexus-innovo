import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase } from '@nexus/db';
import { seed } from '@nexus/db/admin';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  DEV_USERS,
  PROJECT_TYPE_FILTER_MAX,
  projectDetailSchema,
  projectPageSchema,
  projectSummarySchema,
  type ProjectItem,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import { PostgresProjectsRepository } from '../src/modules/projects/projects.repository.js';
import type { AccessContext } from '../src/common/auth/access-context.js';
import { setAccessMode } from './helpers/per-project-access.js';

const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const access = (allProjects: boolean, projectIds: string[] = []): AccessContext => ({
  userId: sample(0),
  roles: [],
  permissions: new Set(),
  allProjects,
  projectIds: new Set(projectIds),
});
const ALL = Array.from({ length: 10 }, (_, i) => sample(i + 1));
const NO_SUCH = '99999999-0000-4000-8000-000000000001';

describe.skipIf(testDatabaseAdminUrl === undefined)('projects API on PostgreSQL', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let app: NestFastifyApplication;
  const tokens: Record<string, string> = {};

  const get = (url: string, user?: string) =>
    app.inject({
      method: 'GET',
      url,
      ...(user ? { headers: { authorization: `Bearer ${tokens[user]}` } } : {}),
    });
  const list = async (query: string, user = 'admin') => {
    const res = await get(`/v1/projects${query}`, user);
    expect(res.statusCode, res.body).toBe(200);
    return projectPageSchema.parse(res.json());
  };
  const ids = (items: ProjectItem[]): string[] => items.map((i) => i.id);

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    const config = loadConfig({
      APP_ENV: 'local',
      AUTH_MODE: 'dev',
      DATABASE_URL: testDb.adminUrl,
    });
    const moduleRef = await Test.createTestingModule({ imports: [await createAppModule(config)] })
      .overrideProvider(APP_CONFIG)
      .useValue(config)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config));
    configureApp(app);
    await applySecurity(app, config);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    for (const u of DEV_USERS) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/dev/token',
        payload: { user: u.key },
      });
      tokens[u.key] = res.json<{ accessToken: string }>().accessToken;
    }
  }, 120_000);
  afterAll(async () => {
    await app?.close();
    await admin?.end();
    await testDb?.drop();
  });

  // Open visibility (ADR 0024): every signed-in user sees every project, whatever was granted in project_access
  // (the seed grants the project manager four projects, the site user two and the viewer none).
  describe('every demo role sees every project (ADR 0024)', () => {
    it.each(['admin', 'leadership', 'project_manager', 'site_user', 'viewer'])(
      '%s lists all the projects',
      async (user) => {
        const page = await list('?limit=500', user);
        expect([...ids(page.items)].sort()).toEqual([...ALL].sort());
        expect(page.nextCursor).toBeNull();
      },
    );

    it.each(['project_manager', 'site_user', 'viewer'])(
      'the summary of %s counts every project, as the admin one',
      async (user) => {
        const res = await get('/v1/projects/summary', user);
        expect(res.statusCode).toBe(200);
        const s = projectSummarySchema.parse(res.json());
        expect(s.total).toBe(10);
        expect(s.withoutDistrict).toBe(1);
        expect(s.withoutType).toBe(1);
        expect(s.byDistrict).toHaveLength(9);
        expect(s).toEqual(
          projectSummarySchema.parse((await get('/v1/projects/summary', 'admin')).json()),
        );
      },
    );
  });

  describe('summary totals', () => {
    it.each(['admin', 'project_manager', 'site_user'])(
      'add up for %s and match the list',
      async (user) => {
        const s = projectSummarySchema.parse((await get('/v1/projects/summary', user)).json());
        const all = await list('?limit=500', user);
        const sum = (rows: { count: number }[]): number => rows.reduce((t, r) => t + r.count, 0);
        expect(s.total).toBe(all.items.length);
        expect(sum(s.byState)).toBe(s.total);
        expect(sum(s.byDistrict) + s.withoutDistrict).toBe(s.total);
        expect(sum(s.byType) + s.withoutType).toBe(s.total);
        expect(s.byState.map((x) => x.state)).toEqual([...s.byState.map((x) => x.state)].sort());
      },
    );
  });

  describe('GET /v1/projects/:projectId', () => {
    it('returns an in-scope project exactly as stored, nulls kept as null', async () => {
      const res = await get(`/v1/projects/${sample(1)}`, 'project_manager');
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const p = projectDetailSchema.parse(res.json());
      expect(p).toMatchObject({
        id: sample(1),
        name: 'Sample project 01',
        code: 'SMP-01',
        state: 'active',
        type: 'residential',
        district: 'Abu Dhabi City',
        emirate: 'Abu Dhabi',
        latitude: 24.45,
        longitude: 54.38,
        equipmentCount: 0,
        timezone: 'Asia/Dubai',
        address: null,
        boundary: null,
        clientName: null,
      });
      const bare = projectDetailSchema.parse(
        (await get(`/v1/projects/${sample(10)}`, 'admin')).json(),
      );
      expect(bare).toMatchObject({ code: null, type: null, district: null, districtId: null });
    });

    it.each([
      ['project_manager', sample(5)],
      ['project_manager', sample(10)],
      ['site_user', sample(1)],
      ['viewer', sample(1)],
    ])('%s sees %s, a project it was never granted (ADR 0024)', async (user, id) => {
      const res = await get(`/v1/projects/${id}`, user);
      expect(res.statusCode).toBe(200);
      expect(projectDetailSchema.parse(res.json()).id).toBe(id);
    });

    it('answers a project that does not exist, and an id that is not a uuid, with the same 404', async () => {
      const a = await get(`/v1/projects/${NO_SUCH}`, 'admin');
      const b = await get('/v1/projects/not-a-uuid', 'admin');
      const c = await get(`/v1/projects/${NO_SUCH}`, 'viewer');
      expect([a.statusCode, b.statusCode, c.statusCode]).toEqual([404, 404, 404]);
      expect(String(c.headers['content-type'])).toContain('application/problem+json');
      const strip = (r: typeof a) => {
        const rest = r.json<Record<string, unknown>>();
        delete rest['correlationId'];
        return rest;
      };
      expect(strip(a)).toEqual(strip(c));
    });

    it('returns 401 without a token', async () => {
      expect((await get(`/v1/projects/${sample(1)}`)).statusCode).toBe(401);
      expect((await get('/v1/projects')).statusCode).toBe(401);
      expect((await get('/v1/projects/summary')).statusCode).toBe(401);
    });
  });

  describe('filters', () => {
    it('state', async () => {
      expect(ids((await list('?state=active')).items).sort()).toEqual(
        [1, 2, 3, 7].map(sample).sort(),
      );
      expect(ids((await list('?state=active', 'project_manager')).items).sort()).toEqual(
        [1, 2, 3, 7].map(sample).sort(),
      );
      expect(ids((await list('?state=in_bid', 'site_user')).items)).toEqual([sample(6)]);
    });

    it('type (exact, case-insensitive)', async () => {
      expect(ids((await list('?type=Commercial')).items).sort()).toEqual([2, 6].map(sample));
      expect((await list('?type=commerc')).items).toEqual([]);
    });

    it('type as long as a source site type (512 characters): found; one more is 422', async () => {
      // The worker copies a source site's type (up to 512 characters) to the project, and the summary lists it.
      const long = `Mixed use ${'x'.repeat(PROJECT_TYPE_FILTER_MAX - 10)}`;
      expect(long).toHaveLength(512);
      const before = await admin.query<{ project_type: string | null }>(
        'SELECT project_type FROM core.project WHERE id = $1',
        [sample(2)],
      );
      await admin.query('UPDATE core.project SET project_type = $2 WHERE id = $1', [
        sample(2),
        long,
      ]);
      try {
        const summary = projectSummarySchema.parse(
          (await get('/v1/projects/summary', 'admin')).json(),
        );
        expect(summary.byType.map((t) => t.type)).toContain(long);
        const page = await list(`?type=${encodeURIComponent(long)}`);
        expect(ids(page.items)).toEqual([sample(2)]);
        expect(page.items[0]?.type).toBe(long);
        expect(ids((await list(`?type=${encodeURIComponent(long.toUpperCase())}`)).items)).toEqual([
          sample(2),
        ]);
        const tooLong = await get(`/v1/projects?type=${encodeURIComponent(`${long}x`)}`, 'admin');
        expect(tooLong.statusCode).toBe(422);
      } finally {
        await admin.query('UPDATE core.project SET project_type = $2 WHERE id = $1', [
          sample(2),
          before.rows[0]?.project_type ?? null,
        ]);
      }
    });

    it('district (an id from the summary)', async () => {
      const summary = projectSummarySchema.parse(
        (await get('/v1/projects/summary', 'admin')).json(),
      );
      const dubai = summary.byDistrict.find((d) => d.district === 'Dubai');
      expect(dubai?.count).toBe(1);
      expect(ids((await list(`?district=${dubai?.districtId}`)).items)).toEqual([sample(2)]);
      expect((await list(`?district=${dubai?.districtId}`, 'site_user')).items).toHaveLength(1);
      expect(ids((await list(`?district=${dubai?.districtId}`, 'viewer')).items)).toEqual([
        sample(2),
      ]);
    });

    it('combined filters narrow the result', async () => {
      const page = await list('?state=active&type=infrastructure');
      expect(ids(page.items).sort()).toEqual([3, 7].map(sample));
      expect(ids((await list('?state=active&type=infrastructure&q=07')).items)).toEqual([
        sample(7),
      ]);
    });

    it('rejects a malformed filter with 422', async () => {
      expect((await get('/v1/projects?district=nope', 'admin')).statusCode).toBe(422);
      expect((await get('/v1/projects?sort=code', 'admin')).statusCode).toBe(422);
      expect((await get('/v1/projects?limit=0', 'admin')).statusCode).toBe(422);
      expect((await get('/v1/projects?limit=501', 'admin')).statusCode).toBe(422);
    });
  });

  describe('search q (name and code)', () => {
    it('matches name, any case, anywhere in the text', async () => {
      expect((await list('?q=SAMPLE%20PROJECT%2004')).items.map((i) => i.id)).toEqual([sample(4)]);
      expect((await list('?q=ject 1')).items.map((i) => i.id)).toEqual([sample(10)]);
    });

    it('matches code', async () => {
      expect((await list('?q=smp-05')).items.map((i) => i.id)).toEqual([sample(5)]);
    });

    it('treats % _ and \\ as literal text', async () => {
      expect((await list('?q=%25')).items).toEqual([]);
      expect((await list('?q=_')).items).toEqual([]);
      expect((await list('?q=%5C')).items).toEqual([]);
      expect((await list('?q=Sample_project')).items).toEqual([]);
    });

    it('searches every project for every role (ADR 0024)', async () => {
      expect((await list('?q=sample&limit=500', 'site_user')).items).toHaveLength(10);
      expect(ids((await list('?q=Sample%20project%2010', 'project_manager')).items)).toEqual([
        sample(10),
      ]);
      expect((await list('?q=sample&limit=500', 'viewer')).items).toHaveLength(10);
    });
  });

  describe('sort and paging', () => {
    it('sorts by name, both ways', async () => {
      expect(ids((await list('?sort=name')).items)).toEqual(ALL);
      expect(ids((await list('?sort=-name')).items)).toEqual([...ALL].reverse());
    });

    it.each(['name', '-name', 'state', '-state', 'updatedAt', '-updatedAt'])(
      'walks every project exactly once with limit 3, sort=%s',
      async (sort) => {
        // Make updated_at differ for some rows and tie for others.
        await admin.query(
          `UPDATE core.project SET updated_at = now() - interval '1 hour' WHERE id IN ($1, $2)`,
          [sample(3), sample(4)],
        );
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const page = await list(
            `?limit=3&sort=${sort}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          );
          expect(page.items.length).toBeLessThanOrEqual(3);
          seen.push(...ids(page.items));
          cursor = page.nextCursor;
          pages++;
        } while (cursor && pages < 10);
        expect(pages).toBe(4);
        expect([...seen].sort()).toEqual(ALL);
        expect(new Set(seen).size).toBe(10);
      },
    );

    it('returns no nextCursor on the last page and honours limit', async () => {
      expect((await list('?limit=10')).nextCursor).toBeNull();
      const first = await list('?limit=9');
      expect(first.items).toHaveLength(9);
      expect(first.nextCursor).not.toBeNull();
    });

    it('sorts by state with name as the tiebreak order of the cursor (state then id)', async () => {
      const page = await list('?sort=state&limit=500');
      const states = page.items.map((i) => i.state);
      expect(states).toEqual([...states].sort());
    });

    it('refuses a cursor that is garbage, or belongs to another sort, with 422', async () => {
      const first = await list('?limit=2&sort=name');
      expect((await get('/v1/projects?cursor=garbage', 'admin')).statusCode).toBe(422);
      const other = await get(
        `/v1/projects?sort=-name&cursor=${encodeURIComponent(first.nextCursor as string)}`,
        'admin',
      );
      expect(other.statusCode).toBe(422);
    });

    it('refuses a tampered cursor with 422, never 500', async () => {
      const forge = (sort: string, v: string, i = sample(1)): string =>
        encodeURIComponent(Buffer.from(JSON.stringify({ s: sort, v, i })).toString('base64url'));
      const cases: [string, string][] = [
        ['updatedAt', 'not a timestamp'],
        ['updatedAt', '2026-13-45T00:00:00.000000Z'],
        ['updatedAt', '2026-01-01T00:00:00.000Z'],
        ['-updatedAt', 'x\u0000y'],
        ['name', 'a\u0000b'],
        ['state', 'x'.repeat(501)],
      ];
      for (const [sort, v] of cases) {
        const res = await get(`/v1/projects?sort=${sort}&cursor=${forge(sort, v)}`, 'admin');
        expect(res.statusCode, `${sort} ${v}`).toBe(422);
      }
      const badId = await get(`/v1/projects?cursor=${forge('name', 'a', 'nope')}`, 'admin');
      expect(badId.statusCode).toBe(422);
      expect((await get('/v1/projects?q=%00', 'admin')).statusCode).toBe(422);
    });

    it('a genuine updatedAt cursor round-trips with microsecond precision', async () => {
      await admin.query(
        `UPDATE core.project SET updated_at = '2026-01-01 10:00:00.123456+00' WHERE id = $1`,
        [sample(1)],
      );
      const first = await list('?sort=updatedAt&limit=1');
      expect(first.items).toHaveLength(1);
      const second = await list(
        `?sort=updatedAt&limit=1&cursor=${encodeURIComponent(first.nextCursor as string)}`,
      );
      expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    });

    it('a cursor of one user continues the same list for another (ADR 0024: both see every project)', async () => {
      const first = await list('?limit=1&sort=name', 'admin');
      const res = await list(
        `?sort=name&limit=500&cursor=${encodeURIComponent(first.nextCursor as string)}`,
        'site_user',
      );
      expect(ids(res.items)).toEqual(ALL.slice(1));
    });
  });

  describe('data as stored', () => {
    it('counts physical, not retired equipment only; site metrics and retired assets are left out', async () => {
      await admin.query(
        `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, retired_at) VALUES
           ($1,'physical','a','sample','t-1', NULL),
           ($1,'physical','b','sample','t-2', NULL),
           ($1,'site_metric','site total','sample','t-3', NULL),
           ($1,'physical','gone','sample','t-4', now())`,
        [sample(2)],
      );
      const p = await list('?q=project 02');
      expect(p.items[0]?.equipmentCount).toBe(2);
      const d = projectDetailSchema.parse(
        (await get(`/v1/projects/${sample(2)}`, 'site_user')).json(),
      );
      expect(d.equipmentCount).toBe(2);
    });

    it('never shows a retired project, in the list, the detail or the summary', async () => {
      await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [sample(9)]);
      try {
        expect(ids((await list('?limit=500')).items)).not.toContain(sample(9));
        expect((await get(`/v1/projects/${sample(9)}`, 'admin')).statusCode).toBe(404);
        const s = projectSummarySchema.parse((await get('/v1/projects/summary', 'admin')).json());
        expect(s.total).toBe(9);
      } finally {
        await admin.query(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, [sample(9)]);
      }
    });

    it('does not select any source column (ADR 0012)', async () => {
      // `sourceSites` (D21-06g), its `sourceName` (Q180) and `liveSources` (P2-03: the names of the sources that
      // are reporting now) are the only keys with the word: only names and types, never an id or a position (the
      // scope and key tests of the source sites are in source-sites-db.test.ts).
      const body = (await get(`/v1/projects/${sample(1)}`, 'admin')).body
        .replace('"sourceSites":', '')
        .replace('"liveSources":', '')
        .replaceAll('"sourceName":', '');
      for (const word of ['source', 'externalId', 'external_id', 'payload', 'seen']) {
        expect(body.toLowerCase()).not.toContain(word.toLowerCase());
      }
    });
  });

  describe('the repository as the nexus_api role', () => {
    it('can read everything it needs with its own grants', async () => {
      const db = createDatabase({
        url: testDb.adminUrl,
        applicationName: 'test',
        sessionRole: 'nexus_api',
        poolMax: 2,
      });
      try {
        const repo = new PostgresProjectsRepository(db);
        const page = await repo.list(access(true), {}, 'name', 50, null);
        expect(page.items).toHaveLength(10);
        expect((await repo.summary(access(true))).total).toBe(10);
        expect((await repo.find(access(true), sample(1)))?.name).toBe('Sample project 01');
        // With no project ids and no all-projects flag nothing is returned, never "no filter".
        const nobody = access(false);
        expect((await repo.list(nobody, {}, 'name', 50, null)).items).toEqual([]);
        expect(await repo.find(nobody, sample(1))).toBeNull();
      } finally {
        await db.destroy();
      }
    });
  });

  describe('the sample seed (db/seeds/dev-sample-projects.sql)', () => {
    const counts = async () =>
      (
        await admin.query<{ p: number; d: number; a: number; s: number }>(
          `SELECT (SELECT count(*) FROM core.project WHERE id::text LIKE '00000000-0000-4000-8000-00000000e0%')::int AS p,
                  (SELECT count(*) FROM core.district)::int AS d,
                  (SELECT count(*) FROM access.project_access)::int AS a,
                  (SELECT count(*) FROM core.source_system WHERE code = 'sample')::int AS s`,
        )
      ).rows[0];

    it('mirrors the web mock: ten projects with the same names, codes, states, types, districts and locations', async () => {
      const r = await admin.query<{
        name: string;
        code: string | null;
        state: string;
        type: string | null;
        district: string | null;
        emirate: string | null;
        latitude: string;
        longitude: string;
      }>(
        `SELECT p.name, p.code, p.state, p.project_type AS type, d.name AS district, d.emirate,
                p.latitude, p.longitude
           FROM core.project p LEFT JOIN core.district d ON d.id = p.district_id
          WHERE p.name LIKE 'Sample project %' ORDER BY p.name`,
      );
      // The web mock keeps its rows in a JSON file that this test reads, so the two cannot drift.
      const { readFileSync } = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      const mock = (
        JSON.parse(
          readFileSync(
            fileURLToPath(new URL('../../web/src/test/sampleProjects.data.json', import.meta.url)),
            'utf8',
          ),
        ) as {
          name: string;
          code: string | null;
          state: string;
          type: string | null;
          district: string | null;
          emirate: string | null;
          latitude: number;
          longitude: number;
        }[]
      ).map(({ name, code, state, type, district, emirate, latitude, longitude }) => ({
        name,
        code,
        state,
        type,
        district,
        emirate,
        latitude,
        longitude,
      }));
      expect(mock).toHaveLength(10);
      expect(
        r.rows.map((x) => ({
          name: x.name,
          code: x.code,
          state: x.state,
          type: x.type,
          district: x.district,
          emirate: x.emirate,
          latitude: Number(x.latitude),
          longitude: Number(x.longitude),
        })),
      ).toEqual(mock);
    });

    it('is idempotent and does not overwrite an edited row', async () => {
      const before = await counts();
      expect(before).toEqual({ p: 10, d: 9, a: 6, s: 1 });
      await admin.query(`UPDATE core.project SET name = 'Edited by an admin' WHERE id = $1`, [
        sample(1),
      ]);
      const result = await seed({ url: testDb.adminUrl, appEnv: 'local' });
      expect(result.ran).toContain('dev-sample-projects.sql');
      expect(await counts()).toEqual(before);
      const r = await admin.query<{ name: string }>(`SELECT name FROM core.project WHERE id = $1`, [
        sample(1),
      ]);
      expect(r.rows[0]?.name).toBe('Edited by an admin');
    });

    it('is skipped for APP_ENV=prod, and the file itself refuses a prod, unset or spoofed marker', async () => {
      const { readFileSync } = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      const sql = readFileSync(
        fileURLToPath(new URL('../../../db/seeds/dev-sample-projects.sql', import.meta.url)),
        'utf8',
      );
      const mark = (v: string | null): Promise<unknown> =>
        admin.query(
          v === null
            ? 'DELETE FROM public.nexus_environment'
            : `INSERT INTO public.nexus_environment (environment) VALUES ('${v}')
               ON CONFLICT (only_row) DO UPDATE SET environment = EXCLUDED.environment`,
        );
      try {
        await mark('prod');
        const result = await seed({ url: testDb.adminUrl, appEnv: 'prod' });
        expect(result.skipped).toContain('dev-sample-projects.sql');
        for (const env of ['prod', null]) {
          await mark(env);
          const c = new pg.Client({ connectionString: testDb.adminUrl });
          await c.connect();
          try {
            // a session-level SET cannot fake the stored marker
            await c.query(`SET nexus.environment = 'dev'`);
            await expect(c.query(sql)).rejects.toThrow(/for APP_ENV=local or dev only/);
          } finally {
            await c.end();
          }
        }
      } finally {
        await mark('local');
      }
    });
  });

  // The scope mechanism on PostgreSQL, with the roles limited to their projects again by data (ADR 0024 "How to
  // reverse"): the seed grants the project manager four projects, the site user two and the viewer none.
  describe('per-project access (the way back, ADR 0024)', () => {
    const LIMITED = ['project_manager', 'site_user', 'viewer'];
    const getAs = (url: string, user: string) => get(url, user);
    beforeAll(() => setAccessMode(admin, 'per-project', getAs, LIMITED), 60_000);
    afterAll(() => setAccessMode(admin, 'open', getAs, LIMITED), 60_000);

    it.each([
      ['admin', ALL],
      ['leadership', ALL],
      ['project_manager', ALL.slice(0, 4)],
      ['site_user', [sample(2), sample(5)]],
      ['viewer', []],
    ])('%s lists exactly their projects', async (user, expected) => {
      const page = await list('?limit=500', user);
      expect([...ids(page.items)].sort()).toEqual([...expected].sort());
      expect(page.nextCursor).toBeNull();
    });

    it('summary counts only the projects in scope (byState, byDistrict)', async () => {
      const res = await get('/v1/projects/summary', 'project_manager');
      expect(res.statusCode).toBe(200);
      const s = projectSummarySchema.parse(res.json());
      expect(s.total).toBe(4);
      expect(s.byState).toEqual([
        { state: 'active', count: 3 },
        { state: 'central_store', count: 1 },
      ]);
      expect(s.byDistrict.reduce((n, d) => n + d.count, 0) + s.withoutDistrict).toBe(4);
      expect(s.withoutDistrict).toBe(0);
      const all = projectSummarySchema.parse((await get('/v1/projects/summary', 'admin')).json());
      expect(all.total).toBe(10);
      expect(all.byDistrict).toHaveLength(9);
      const none = projectSummarySchema.parse((await get('/v1/projects/summary', 'viewer')).json());
      expect(none).toEqual({
        total: 0,
        byState: [],
        byDistrict: [],
        withoutDistrict: 0,
        byType: [],
        withoutType: 0,
      });
    });

    it.each([
      ['project_manager', sample(10)],
      ['site_user', sample(1)],
      ['viewer', sample(1)],
    ])('%s gets 404, not 403, for %s (out of scope), and never the project', async (user, id) => {
      const res = await get(`/v1/projects/${id}`, user);
      expect(res.statusCode).toBe(404);
      expect(String(res.headers['content-type'])).toContain('application/problem+json');
      expect(res.body).not.toContain('Sample project');
      expect((await get(`/v1/projects/${NO_SUCH}`, user)).statusCode).toBe(404);
    });

    it('?state, ?district and ?q stay inside the scope', async () => {
      expect(ids((await list('?state=active', 'project_manager')).items).sort()).toEqual(
        [1, 2, 3].map(sample).sort(),
      );
      expect((await list('?state=in_bid', 'site_user')).items).toEqual([]);
      const summary = projectSummarySchema.parse(
        (await get('/v1/projects/summary', 'admin')).json(),
      );
      const dubai = summary.byDistrict.find((d) => d.district === 'Dubai');
      expect(ids((await list(`?district=${dubai?.districtId}`, 'site_user')).items)).toEqual([
        sample(2),
      ]);
      expect((await list(`?district=${dubai?.districtId}`, 'viewer')).items).toEqual([]);
      expect((await list('?q=sample&limit=500', 'site_user')).items).toHaveLength(2);
      expect((await list('?q=Sample%20project%2010', 'project_manager')).items).toEqual([]);
      expect((await list('?q=sample', 'viewer')).items).toEqual([]);
    });

    it('a cursor never widens the scope', async () => {
      // A cursor copied from an admin page and used by a site user still returns only that user's projects.
      const first = await list('?limit=1&sort=name', 'admin');
      const res = await list(
        `?sort=name&limit=500&cursor=${encodeURIComponent(first.nextCursor as string)}`,
        'site_user',
      );
      expect(ids(res.items)).toEqual([sample(2), sample(5)]);
    });
  });
});
