import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  adminLinkTodoPageSchema,
  adminProjectPageSchema,
  adminProjectSchema,
  adminProjectSourcesSchema,
  adminSourceSitePageSchema,
  DEV_USERS,
  integrationHealthSchema,
  integrationRunPageSchema,
  projectDetailSchema,
  SOURCE_NAME_CURSOR_MAX,
  type AdminSourceSite,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { AccessChangeListener } from '../src/common/auth/access-change-listener.js';
import { DB } from '../src/common/db/database.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import {
  ADMIN_INTEGRATIONS_REPOSITORY,
  PostgresAdminIntegrationsRepository,
} from '../src/modules/admin-integrations/admin-integrations.repository.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

/**
 * D21-06g: the API side of DATOMS List Sites (docs/sprints/D21-06-sites.md section 3, docs/10). The rows the worker
 * writes (core.source_site, core.project_source, link to-do payloads, integration.api_call, sync_run details) are
 * seeded directly, as the plan allows. Seeded scope: project_manager sees samples 1 to 4, site_user 2 and 5,
 * viewer none; admin and leadership see all, and only admin holds the admin permissions.
 */
const SAMPLE = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const NON_ADMINS = ['leadership', 'project_manager', 'site_user', 'viewer'] as const;

describe.skipIf(testDatabaseAdminUrl === undefined)('D21-06g sites API on PostgreSQL', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let apiDb: Database;
  let app: NestFastifyApplication;
  const tokens: Record<string, string> = {};
  let seq = 0;

  const call = (method: 'GET' | 'PATCH', url: string, user?: string, body?: object) =>
    app.inject({
      method,
      url: `/v1${url}`,
      ...(user ? { headers: { authorization: `Bearer ${tokens[user]}` } } : {}),
      ...(body ? { payload: body } : {}),
    });
  const q = async <T = Record<string, unknown>>(text: string, ...args: unknown[]): Promise<T[]> =>
    (await admin.query(text, args)).rows as T[];
  const waitFor = async (check: () => Promise<boolean>, ms = 6000): Promise<void> => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('condition not met in time');
  };
  /** Grant a permission to project_manager (scoped to samples 1 to 4) and wait until the API sees it. */
  const grantPm = async (permission: string, probe: string, okStatus: number[]): Promise<void> => {
    await q(
      `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('project_manager', $1)`,
      permission,
    );
    await waitFor(async () =>
      okStatus.includes((await call('GET', probe, 'project_manager')).statusCode),
    );
  };
  const revokePm = async (permission: string, probe: string): Promise<void> => {
    await q(
      `DELETE FROM access.role_permission WHERE role_code = 'project_manager' AND permission_key = $1`,
      permission,
    );
    await waitFor(async () => {
      const res = await call('GET', probe, 'project_manager');
      return res.statusCode === 403 && !res.body.includes('all projects');
    });
  };

  /** A site record as the worker writes it (D21-06e). */
  const site = async (o: {
    externalId: string;
    name?: string | null;
    typeId?: string | null;
    typeName?: string | null;
    lat?: number | null;
    lng?: number | null;
    retired?: boolean;
    sourceSystem?: string;
  }): Promise<string> =>
    (
      await q<{ id: string }>(
        `INSERT INTO core.source_site (source_system, external_id, name, site_type_id, site_type_name, latitude,
                                       longitude, first_seen_at, last_seen_at, retired_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() - interval '2 days', now() - interval '1 hour', $8)
         RETURNING id`,
        o.sourceSystem ?? 'datoms',
        o.externalId,
        o.name ?? null,
        o.typeId ?? null,
        o.typeName ?? null,
        o.lat ?? null,
        o.lng ?? null,
        o.retired ? new Date() : null,
      )
    )[0]!.id;
  /** A worker link (`auto_name`: no user), optionally retired or unlinked. */
  const link = async (
    projectId: string,
    externalId: string,
    o: { retired?: boolean; unlinked?: boolean; sourceSystem?: string; sourceName?: string } = {},
  ): Promise<string> =>
    (
      await q<{ id: string }>(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, retired_at, unlinked_at,
                                          source_name)
         VALUES ($1, $2, $3, 'auto_name', $4, $5, $6) RETURNING id`,
        projectId,
        o.sourceSystem ?? 'datoms',
        externalId,
        o.retired ? new Date() : null,
        o.unlinked ? new Date() : null,
        o.sourceName ?? null,
      )
    )[0]!.id;
  const asset = async (
    siteId: string | null,
    o: { kind?: string; retired?: boolean; sourceSystem?: string } = {},
  ): Promise<void> => {
    seq += 1;
    await q(
      `INSERT INTO core.asset (kind, name, source_system, external_id, source_site_id, retired_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      o.kind ?? 'physical',
      `D21-06g asset ${seq}`,
      o.sourceSystem ?? 'datoms',
      `d21-06g-asset-${seq}`,
      siteId,
      o.retired ? new Date() : null,
    );
  };

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
    await usePerProjectAccess(testDb.adminUrl);
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    // The API's own database role, so the owner trigger of core.project runs its API branch (migration 0020).
    apiDb = createDatabase({
      url: testDb.adminUrl,
      applicationName: 'test',
      sessionRole: 'nexus_api',
      poolMax: 4,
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
    await waitFor(() => Promise.resolve(app.get(AccessChangeListener).isListening), 10_000);
    for (const u of DEV_USERS) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/dev/token',
        payload: { user: u.key },
      });
      tokens[u.key] = res.json<{ accessToken: string }>().accessToken;
    }
    app.get<PostgresAdminIntegrationsRepository>(ADMIN_INTEGRATIONS_REPOSITORY).ttlMs = 0;
  }, 120_000);
  afterAll(async () => {
    await app?.close();
    await apiDb?.destroy();
    await admin?.end();
    await testDb?.drop();
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('GET /admin/source-sites', () => {
    let alpha = '';
    let beta = '';
    let unnamed = '';
    let gamma = '';
    let unlinkedSite = '';

    beforeAll(async () => {
      // Alpha: everything reported, linked to sample 1. Beta: no type, no position, not linked, with assets.
      // An unnamed retired site whose link was retired with it (ADR 0012 section 5). Gamma: `%` and `_` in the name.
      // A site whose only link was unlinked by an admin (no link in force).
      alpha = await site({
        externalId: '4127',
        name: 'Alpha Plant',
        typeId: '12',
        typeName: 'Water Treatment Plant',
        lat: 18.520431,
        lng: 73.856743,
      });
      await link(SAMPLE(1), '4127');
      beta = await site({ externalId: '1270', name: 'Beta WOODS' });
      await asset('1270');
      await asset('1270');
      await asset('1270', { kind: 'site_metric' });
      await asset('1270', { retired: true });
      await asset('1270', { sourceSystem: 'sample' });
      unnamed = await site({ externalId: 'zz-9', retired: true, typeName: 'Depot' });
      await link(SAMPLE(6), 'zz-9', { retired: true });
      gamma = await site({ externalId: 'g-1', name: 'Gamma_100%' });
      unlinkedSite = await site({
        externalId: 'u-1',
        name: 'Unlinked yard',
        lat: 25.2,
        lng: 55.27,
      });
      await link(SAMPLE(7), 'u-1', { unlinked: true });
    });

    const list = async (query = '', user = 'admin') => {
      const res = await call('GET', `/admin/source-sites${query}`, user);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return adminSourceSitePageSchema.parse(res.json());
    };
    const ids = (items: AdminSourceSite[]) => items.map((i) => i.id);

    it('needs a token (401)', async () => {
      expect((await call('GET', '/admin/source-sites')).statusCode).toBe(401);
    });

    it.each(NON_ADMINS)('%s gets 403 (no admin.integrations)', async (user) => {
      const res = await call('GET', '/admin/source-sites', user);
      expect(res.statusCode).toBe(403);
      expect(res.headers['content-type']).toContain('application/problem+json');
      expect(res.body).not.toContain('Alpha');
    });

    // A role with admin.integrations but not every project (403 "Needs a role with all projects.") cannot be made in
    // the database once Q115 (migration 0022) refuses that grant: the controller check is tested with a fabricated
    // AccessContext in source-sites-guards.test.ts (D21-06g security review M2).

    it('lists the active sites by name (case as stored), then id, every field as stored', async () => {
      const page = await list();
      expect(ids(page.items)).toEqual([alpha, beta, gamma, unlinkedSite]);
      expect(page.nextCursor).toBeNull();
      const a = page.items[0]!;
      expect(a).toEqual({
        id: alpha,
        sourceSystem: 'datoms',
        externalId: '4127',
        name: 'Alpha Plant',
        siteTypeId: '12',
        siteTypeName: 'Water Treatment Plant',
        latitude: 18.520431,
        longitude: 73.856743,
        firstSeenAt: expect.stringMatching(/Z$/),
        lastSeenAt: expect.stringMatching(/Z$/),
        retiredAt: null,
        link: {
          projectId: SAMPLE(1),
          projectName: 'Sample project 01',
          linkMethod: 'auto_name',
          feedsFields: false,
          retiredAt: null,
        },
        assetCount: 0,
        retirable: false,
      });
    });

    it('missing type and position are null, never a default; assetCount counts physical, non-retired assets only', async () => {
      const b = (await list()).items.find((i) => i.id === beta)!;
      expect(b).toMatchObject({
        name: 'Beta WOODS',
        siteTypeId: null,
        siteTypeName: null,
        latitude: null,
        longitude: null,
        link: null,
        // 2 physical; the site metric, the retired asset and the other source's asset are not counted (ADR 0009).
        assetCount: 2,
      });
    });

    it('an unlinked link is no link in force', async () => {
      const u = (await list()).items.find((i) => i.id === unlinkedSite)!;
      expect(u.link).toBeNull();
      expect(u.latitude).toBe(25.2);
    });

    it('retired sites only with status=retired or all; the retired link still holds the identity', async () => {
      const retired = await list('?status=retired');
      expect(ids(retired.items)).toEqual([unnamed]);
      expect(retired.items[0]).toMatchObject({
        name: null,
        siteTypeName: 'Depot',
        retiredAt: expect.stringMatching(/Z$/),
        link: { projectId: SAMPLE(6), retiredAt: expect.stringMatching(/Z$/) },
      });
      // A site without a name sorts last.
      expect(ids((await list('?status=all')).items)).toEqual([
        alpha,
        beta,
        gamma,
        unlinkedSite,
        unnamed,
      ]);
    });

    it('filters linked=true|false', async () => {
      expect(ids((await list('?linked=true&status=all')).items)).toEqual([alpha, unnamed]);
      expect(ids((await list('?linked=false')).items)).toEqual([beta, gamma, unlinkedSite]);
    });

    it('q matches the name or the site id, case-insensitive, with % and _ literal', async () => {
      expect(ids((await list('?q=woods')).items)).toEqual([beta]);
      expect(ids((await list('?q=412')).items)).toEqual([alpha]);
      expect(ids((await list(`?q=${encodeURIComponent('_100%')}`)).items)).toEqual([gamma]);
      expect(ids((await list(`?q=${encodeURIComponent('%')}`)).items)).toEqual([gamma]);
      expect((await list(`?q=${encodeURIComponent('a_p')}`)).items).toEqual([]);
    });

    it('pages by cursor through every site, nameless ones included, and refuses a made-up cursor', async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof list>> = await list(
          `?status=all&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
        );
        seen.push(...ids(page.items));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual([alpha, beta, gamma, unlinkedSite, unnamed]);
      const bad = await call('GET', '/admin/source-sites?cursor=bm90LWEtY3Vyc29y', 'admin');
      expect(bad.statusCode).toBe(422);
    });

    it('pages on from the longest name the table holds (512 characters of 4 bytes)', async () => {
      const long = await site({ externalId: 'long-1', name: '\u{1F3D7}'.repeat(512) });
      try {
        const first = await list('?q=long-1&limit=1');
        expect(ids(first.items)).toEqual([long]);
        expect(first.nextCursor).toBeNull();
        // Where such a name sorts among the plain ones is the collation's business (glibc and Windows differ), so
        // walk from the start one site at a time: the page that ends with the long name hands out the long cursor.
        const seen: string[] = [];
        let afterLong: string | null = null;
        let cursor: string | null = null;
        do {
          const page: Awaited<ReturnType<typeof list>> = await list(
            `?status=all&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
          );
          expect(page.items).toHaveLength(1);
          seen.push(...ids(page.items));
          if (page.items[0]!.id === long) afterLong = page.nextCursor;
          cursor = page.nextCursor;
          expect(seen.length).toBeLessThanOrEqual(6);
        } while (cursor);
        // The cursor made from the long name went back in and the walk went on: no gap and no duplicate.
        expect(afterLong!.length).toBeGreaterThan(2048);
        expect(afterLong!.length).toBeLessThanOrEqual(SOURCE_NAME_CURSOR_MAX);
        expect(seen).toHaveLength(6);
        expect(seen).toContain(long);
        expect(seen.filter((id) => id !== long)).toEqual([
          alpha,
          beta,
          gamma,
          unlinkedSite,
          unnamed,
        ]);
        // A name of any kind sorts before the site without one.
        expect(seen.at(-1)).toBe(unnamed);
        // The same cursor with a larger page: everything after the long name, in the same order.
        const rest = await list(`?status=all&limit=5&cursor=${afterLong}`);
        expect(ids(rest.items)).toEqual(seen.slice(seen.indexOf(long) + 1));
        expect(rest.nextCursor).toBeNull();
      } finally {
        await q(`DELETE FROM core.source_site WHERE id = $1`, long);
      }
    });

    it('q with a backslash matches a literal backslash only (it is the LIKE escape character)', async () => {
      // No site has a backslash yet: an unescaped `\` would be a broken LIKE pattern or match everything.
      expect((await list('?q=%5C&status=all')).items).toEqual([]);
      const slash = await site({ externalId: 'bs-1', name: 'Yard\\North' });
      expect(ids((await list('?q=%5C&status=all')).items)).toEqual([slash]);
      expect(ids((await list(`?q=${encodeURIComponent('d\\n')}&status=all`)).items)).toEqual([
        slash,
      ]);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('GET /admin/link-todo: site type and position from the payload', () => {
    const todo = async (entityType: string, externalId: string, payload: object): Promise<string> =>
      (
        await q<{ id: string }>(
          `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload)
           VALUES ('datoms', $1, $2, $3::jsonb) RETURNING id`,
          entityType,
          externalId,
          JSON.stringify(payload),
        )
      )[0]!.id;

    it('returns siteTypeName, latitude and longitude as reported; null when absent; never half a position', async () => {
      await q('TRUNCATE integration.link_todo');
      const full = await todo('site', 'lt-1', {
        reason: 'site_not_linked',
        externalId: 'lt-1',
        name: 'Pune WTP',
        siteTypeId: '12',
        siteTypeName: 'Water Treatment Plant',
        latitude: 18.520431,
        longitude: 73.856743,
      });
      const bare = await todo('site', 'lt-2', { reason: 'site_not_linked', name: 'Older row' });
      const half = await todo('site', 'lt-3', { name: 'Half', latitude: 18.5, longitude: null });
      const outOfRange = await todo('site', 'lt-4', { name: 'Bad', latitude: 91, longitude: 10 });
      const notSite = await todo('asset', 'lt-5', {
        reason: 'no_site',
        siteTypeName: 'X',
        latitude: 1,
        longitude: 2,
      });
      const res = await call('GET', '/admin/link-todo?limit=50', 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const byId = new Map(adminLinkTodoPageSchema.parse(res.json()).items.map((i) => [i.id, i]));
      expect(byId.get(full)).toMatchObject({
        siteTypeName: 'Water Treatment Plant',
        latitude: 18.520431,
        longitude: 73.856743,
      });
      for (const id of [bare, half, outOfRange, notSite]) {
        expect(byId.get(id)).toMatchObject({ siteTypeName: null, latitude: null, longitude: null });
      }
      // Every item always carries the three keys (null, not absent).
      for (const raw of (res.json() as { items: Record<string, unknown>[] }).items) {
        expect(Object.keys(raw)).toEqual(
          expect.arrayContaining(['siteTypeName', 'latitude', 'longitude']),
        );
      }
    });

    it('recordRetired is true only for the JSON value true on a site; anything else is false and never fails the list (Q170)', async () => {
      await q('TRUNCATE integration.link_todo');
      const gone = await todo('site', 'rr-true', { reason: 'name_match', recordRetired: true });
      const others = [
        await todo('site', 'rr-false', { reason: 'name_match', recordRetired: false }),
        await todo('site', 'rr-missing', { reason: 'name_match' }),
        ...(await Promise.all(
          ['true', 1, null, {}, [true]].map((value, i) =>
            todo('site', `rr-malformed-${i}`, { reason: 'name_match', recordRetired: value }),
          ),
        )),
        // Payloads that are not an object at all.
        await todo('site', 'rr-array', [{ recordRetired: true }]),
        await todo('site', 'rr-text', 'recordRetired' as unknown as object),
        await todo('site', 'rr-null', null as unknown as object),
        // Another kind never carries it.
        await todo('asset', 'rr-asset', { reason: 'no_site', recordRetired: true }),
      ];
      const res = await call('GET', '/admin/link-todo?limit=50', 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const items = adminLinkTodoPageSchema.parse(res.json()).items;
      const flags = new Map(items.map((i) => [i.id, i.recordRetired]));
      expect(items).toHaveLength(others.length + 1);
      expect(flags.get(gone)).toBe(true);
      expect(others.map((id) => flags.get(id))).toEqual(others.map(() => false));
    });

    it('without access the answer is the same 401 or 403 as before, with nothing of the item in it (Q170)', async () => {
      await q('TRUNCATE integration.link_todo');
      await todo('site', 'rr-secret', { reason: 'name_match', recordRetired: true });
      expect((await call('GET', '/admin/link-todo')).statusCode).toBe(401);
      for (const user of NON_ADMINS) {
        const res = await call('GET', '/admin/link-todo', user);
        expect(res.statusCode).toBe(403);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(res.body).not.toMatch(/recordRetired|rr-secret/);
      }
    });

    it.each(NON_ADMINS)('%s gets 403', async (user) => {
      expect((await call('GET', '/admin/link-todo', user)).statusCode).toBe(403);
    });
    // The all-projects 403 for a role with admin.integrations: source-sites-guards.test.ts (M2).
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('GET /admin/projects/{id}/sources: the site record for comparison', () => {
    it('each link carries the site as last listed (null fields as stored), or null without a record', async () => {
      // Sample 2: its seeded `sample` link (no site record), a link to a listed site with type and position, and a
      // link to a retired site with no type or position.
      await site({
        externalId: 'cmp-1',
        name: 'Compare One',
        typeName: 'Tower',
        lat: 25.1,
        lng: 55.2,
      });
      await site({ externalId: 'cmp-2', name: 'Compare Two', retired: true });
      const l1 = await link(SAMPLE(2), 'cmp-1');
      const l2 = await link(SAMPLE(2), 'cmp-2', { retired: true });
      const res = await call('GET', `/admin/projects/${SAMPLE(2)}/sources`, 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const items = adminProjectSourcesSchema.parse(res.json()).items;
      const byId = new Map(items.map((i) => [i.id, i]));
      expect(byId.get(l1)!.sourceSite).toEqual({
        name: 'Compare One',
        siteTypeName: 'Tower',
        latitude: 25.1,
        longitude: 55.2,
        retiredAt: null,
      });
      expect(byId.get(l2)!.sourceSite).toEqual({
        name: 'Compare Two',
        siteTypeName: null,
        latitude: null,
        longitude: null,
        retiredAt: expect.stringMatching(/Z$/),
      });
      const seeded = items.find((i) => i.sourceSystem === 'sample')!;
      expect(seeded.sourceSite).toBeNull();
      // The project detail of the admin screen carries the same links.
      const detail = adminProjectSchema.parse(
        (await call('GET', `/admin/projects/${SAMPLE(2)}`, 'admin')).json(),
      );
      expect(detail.sources.find((s) => s.id === l1)!.sourceSite?.name).toBe('Compare One');
    });

    it.each(NON_ADMINS)('%s gets 403', async (user) => {
      expect((await call('GET', `/admin/projects/${SAMPLE(2)}/sources`, user)).statusCode).toBe(
        403,
      );
    });

    it('a scoped admin reads the sources of a project in scope, and gets 404 outside it', async () => {
      await grantPm('admin.projects.manage', '/admin/projects', [200]);
      try {
        const inScope = await call(
          'GET',
          `/admin/projects/${SAMPLE(2)}/sources`,
          'project_manager',
        );
        expect(inScope.statusCode).toBe(200);
        expect(inScope.body).toContain('Compare One');
        const out = await call('GET', `/admin/projects/${SAMPLE(5)}/sources`, 'project_manager');
        expect(out.statusCode).toBe(404);
        expect(out.headers['content-type']).toContain('application/problem+json');
      } finally {
        await revokePm('admin.projects.manage', '/admin/projects');
      }
    });

    it('an unlinked (history) link never shows the site as it is now, which may belong to another project (M1)', async () => {
      // Site m1-x: linked to sample 2, unlinked, relinked to sample 5 (outside the scoped admin's scope), then
      // renamed and moved by the source.
      await site({
        externalId: 'm1-x',
        name: 'Old name',
        typeName: 'Old type',
        lat: 24.1,
        lng: 54.1,
      });
      const history = await link(SAMPLE(2), 'm1-x', { unlinked: true });
      const current = await link(SAMPLE(5), 'm1-x');
      await q(
        `UPDATE core.source_site SET name = 'New owner name', site_type_name = 'New type', latitude = 23.987654,
                longitude = 53.123456 WHERE external_id = 'm1-x'`,
      );
      await grantPm('admin.projects.manage', '/admin/projects', [200]);
      try {
        const res = await call('GET', `/admin/projects/${SAMPLE(2)}/sources`, 'project_manager');
        expect(res.statusCode).toBe(200);
        const row = adminProjectSourcesSchema
          .parse(res.json())
          .items.find((i) => i.id === history)!;
        expect(row).toMatchObject({ active: false, sourceSite: null });
        for (const leak of ['New owner name', 'New type', '23.987654', '53.123456', 'Old name']) {
          expect(res.body).not.toContain(leak);
        }
      } finally {
        await revokePm('admin.projects.manage', '/admin/projects');
      }
      // The link in force (sample 5, read by an all-projects admin) has the record as it is now.
      const now = adminProjectSourcesSchema.parse(
        (await call('GET', `/admin/projects/${SAMPLE(5)}/sources`, 'admin')).json(),
      );
      expect(now.items.find((i) => i.id === current)!.sourceSite).toMatchObject({
        name: 'New owner name',
        latitude: 23.987654,
      });
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('admin projects: field owners', () => {
    let fed = '';
    beforeAll(async () => {
      // A project as the worker creates it from a site (owners `source`), seeded directly.
      fed = (
        await q<{ id: string }>(
          `INSERT INTO core.project (name, project_type, latitude, longitude, location_origin, type_origin)
           VALUES ('D21-06g fed project', 'Water Treatment Plant', 18.52, 73.85, 'source', 'source') RETURNING id`,
        )
      )[0]!.id;
    });

    it('the list and the detail show locationOrigin and typeOrigin as stored', async () => {
      const page = adminProjectPageSchema.parse(
        (await call('GET', '/admin/projects?q=D21-06g&limit=10', 'admin')).json(),
      );
      expect(page.items.find((p) => p.id === fed)).toMatchObject({
        locationOrigin: 'source',
        typeOrigin: 'source',
      });
      const seeded = adminProjectSchema.parse(
        (await call('GET', `/admin/projects/${SAMPLE(1)}`, 'admin')).json(),
      );
      expect(seeded).toMatchObject({ locationOrigin: 'admin', typeOrigin: 'admin' });
    });

    it('an admin edit of the position makes it admin-owned for good (type untouched), and the audit row says so', async () => {
      const res = await call('PATCH', `/admin/projects/${fed}`, 'admin', {
        latitude: 18.6,
        longitude: 73.9,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(adminProjectSchema.parse(res.json())).toMatchObject({
        latitude: 18.6,
        locationOrigin: 'admin',
        typeOrigin: 'source',
      });
      const audit = await q<{ details: { before: object; after: object } }>(
        `SELECT details FROM audit.log WHERE action = 'admin.project_changed' AND target_id = $1
           AND details->>'change' = 'updated' ORDER BY id DESC LIMIT 1`,
        fed,
      );
      expect(audit[0]!.details.before).toMatchObject({ locationOrigin: 'source' });
      expect(audit[0]!.details.after).toMatchObject({ locationOrigin: 'admin' });
      expect(audit[0]!.details.after).not.toHaveProperty('typeOrigin');

      const typed = await call('PATCH', `/admin/projects/${fed}`, 'admin', { type: 'Plant' });
      expect(adminProjectSchema.parse(typed.json())).toMatchObject({
        locationOrigin: 'admin',
        typeOrigin: 'admin',
      });
    });

    it.each(NON_ADMINS)('%s gets 403 on the list, the detail and a PATCH', async (user) => {
      expect((await call('GET', '/admin/projects', user)).statusCode).toBe(403);
      expect((await call('GET', `/admin/projects/${SAMPLE(1)}`, user)).statusCode).toBe(403);
      expect(
        (await call('PATCH', `/admin/projects/${SAMPLE(1)}`, user, { latitude: 1, longitude: 1 }))
          .statusCode,
      ).toBe(403);
    });

    it('a scoped admin sees owners in scope only; outside the scope the detail and PATCH are 404', async () => {
      await grantPm('admin.projects.manage', '/admin/projects', [200]);
      try {
        const page = adminProjectPageSchema.parse(
          (await call('GET', '/admin/projects?limit=500', 'project_manager')).json(),
        );
        expect(page.items.map((p) => p.id).sort()).toEqual([1, 2, 3, 4].map(SAMPLE).sort());
        expect(page.items.every((p) => p.locationOrigin === 'admin')).toBe(true);
        expect((await call('GET', `/admin/projects/${fed}`, 'project_manager')).statusCode).toBe(
          404,
        );
        const patch = await call('PATCH', `/admin/projects/${SAMPLE(5)}`, 'project_manager', {
          latitude: 1,
          longitude: 1,
        });
        expect(patch.statusCode).toBe(404);
        expect(
          (
            await q<{ location_origin: string }>(
              `SELECT location_origin FROM core.project WHERE id = $1`,
              SAMPLE(5),
            )
          )[0]!.location_origin,
        ).toBe('admin');
      } finally {
        await revokePm('admin.projects.manage', '/admin/projects');
      }
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('GET /projects/{id}: sourceSites', () => {
    // `core.source_system.name` as seeded (Q180): the API has no name of its own.
    const DATOMS_SOURCE = 'DATOMS IoT Platform';
    const SAMPLE_SOURCE = 'Sample data (local and dev only)';
    beforeAll(async () => {
      // Sample 3: two listed sites with active links (one without a type), plus an unlinked link, a retired link, a
      // link whose site record is retired, and a link with no site record. Sample 4: its own site, never on 3.
      await site({ externalId: 'ps-b', name: 'Zulu yard', typeName: 'Yard', lat: 25.3, lng: 55.4 });
      await site({ externalId: 'ps-a', name: 'Alpha tower', lat: 25.31, lng: 55.41 });
      await site({ externalId: 'ps-unl', name: 'Unlinked site' });
      await site({ externalId: 'ps-ret', name: 'Retired link site' });
      await site({ externalId: 'ps-rec', name: 'Retired record site', retired: true });
      await site({ externalId: 'ps-other', name: 'Other project site', typeName: 'Other' });
      await link(SAMPLE(3), 'ps-b');
      await link(SAMPLE(3), 'ps-a');
      await link(SAMPLE(3), 'ps-unl', { unlinked: true });
      await link(SAMPLE(3), 'ps-ret', { retired: true });
      await link(SAMPLE(3), 'ps-rec');
      await link(SAMPLE(3), 'ps-none');
      await link(SAMPLE(4), 'ps-other');
    });

    const detail = async (projectId: string, user = 'admin') => {
      const res = await call('GET', `/projects/${projectId}`, user);
      expect(res.statusCode, res.body).toBe(200);
      return res;
    };

    it('lists only the project own active, non-retired links, by name; name and type only', async () => {
      const res = await detail(SAMPLE(3));
      const body = projectDetailSchema.parse(res.json());
      // The seeded `sample` link has no record: its reported name, type null (Q120 b). `ps-none` has no name at all.
      expect(body.sourceSites).toEqual([
        { name: 'Alpha tower', siteTypeName: null, sourceName: DATOMS_SOURCE },
        { name: 'Sample project 03', siteTypeName: null, sourceName: SAMPLE_SOURCE },
        { name: 'Zulu yard', siteTypeName: 'Yard', sourceName: DATOMS_SOURCE },
      ]);
      // Never a source id, a position or a link method (ADR 0012 section 6): the key list is fixed.
      const raw = res.json() as { sourceSites: Record<string, unknown>[] };
      for (const s of raw.sourceSites)
        expect(Object.keys(s).sort()).toEqual(['name', 'siteTypeName', 'sourceName']);
      for (const leak of ['ps-a', 'ps-b', 'auto_name', 'Other project site']) {
        expect(res.body).not.toContain(leak);
      }
    });

    it('falls back to the name the asset list reported when the link has no site record (type null; Q120 b)', async () => {
      // Sample 8's seeded link (source `sample`) has no site record; its source_name is the project name.
      const body = projectDetailSchema.parse((await detail(SAMPLE(8))).json());
      expect(body.sourceSites).toEqual([
        { name: 'Sample project 08', siteTypeName: null, sourceName: SAMPLE_SOURCE },
      ]);
    });

    it('the record wins when present; a nameless record takes the reported name; no name at all = no entry', async () => {
      const p = (
        await q<{ id: string }>(
          `INSERT INTO core.project (name) VALUES ('D21-06g fallback project') RETURNING id`,
        )
      )[0]!.id;
      // A record with a name: its name and type, never the asset-reported one.
      await site({ externalId: 'fb-rec', name: 'Record name', typeName: 'Tower' });
      await link(p, 'fb-rec', { sourceName: 'Asset list name' });
      // A record without a name: the reported name, with the record's type.
      await site({ externalId: 'fb-noname', typeName: 'Depot' });
      await link(p, 'fb-noname', { sourceName: 'Reported only' });
      // No record: the reported name, type null.
      await link(p, 'fb-norec', { sourceName: 'Before records' });
      // Neither a record name nor a reported name (with and without a record): skipped, never invented.
      await site({ externalId: 'fb-empty', typeName: 'Yard' });
      await link(p, 'fb-empty');
      await link(p, 'fb-nothing');
      // A retired record is left out even when the link has a reported name.
      await site({ externalId: 'fb-retired', name: 'Retired record', retired: true });
      await link(p, 'fb-retired', { sourceName: 'Reported for retired' });
      const res = await detail(p);
      expect(projectDetailSchema.parse(res.json()).sourceSites).toEqual([
        { name: 'Before records', siteTypeName: null, sourceName: DATOMS_SOURCE },
        { name: 'Record name', siteTypeName: 'Tower', sourceName: DATOMS_SOURCE },
        { name: 'Reported only', siteTypeName: 'Depot', sourceName: DATOMS_SOURCE },
      ]);
      for (const leak of [
        'Asset list name',
        'Yard',
        'Retired record',
        'Reported for retired',
        // No source id, each one whole: the body has random UUIDs, and a UUID can contain "fb-".
        'fb-rec',
        'fb-noname',
        'fb-norec',
        'fb-empty',
        'fb-nothing',
        'fb-retired',
      ]) {
        expect(res.body).not.toContain(leak);
      }
      const raw = res.json() as { sourceSites: Record<string, unknown>[] };
      for (const s of raw.sourceSites)
        expect(Object.keys(s).sort()).toEqual(['name', 'siteTypeName', 'sourceName']);
    });

    it('sourceName is the stored name of the source, never its code, and follows a rename (Q180)', async () => {
      const before = await detail(SAMPLE(3));
      expect(before.body).not.toMatch(/"(datoms|sample)"/);
      await q(`UPDATE core.source_system SET name = 'Renamed source' WHERE code = 'datoms'`);
      try {
        const sites = projectDetailSchema.parse((await detail(SAMPLE(3))).json()).sourceSites!;
        expect(sites.map((x) => x.sourceName)).toEqual([
          'Renamed source',
          SAMPLE_SOURCE,
          'Renamed source',
        ]);
      } finally {
        await q(`UPDATE core.source_system SET name = $1 WHERE code = 'datoms'`, DATOMS_SOURCE);
      }
    });

    it('a name and a type of 512 characters, the most Nexus stores, are not cut', async () => {
      const p = (
        await q<{ id: string }>(
          `INSERT INTO core.project (name, project_type) VALUES ('D21-06h long type', $1) RETURNING id`,
          'P'.repeat(512),
        )
      )[0]!.id;
      await site({ externalId: 'ps-long', name: 'N'.repeat(512), typeName: 'T'.repeat(512) });
      await link(p, 'ps-long');
      const body = projectDetailSchema.parse((await detail(p)).json());
      expect(body.type).toBe('P'.repeat(512));
      expect(body.sourceSites).toEqual([
        { name: 'N'.repeat(512), siteTypeName: 'T'.repeat(512), sourceName: DATOMS_SOURCE },
      ]);
    });

    it('is empty when the project has no link', async () => {
      const p = (
        await q<{ id: string }>(
          `INSERT INTO core.project (name) VALUES ('D21-06g no link') RETURNING id`,
        )
      )[0]!.id;
      expect(projectDetailSchema.parse((await detail(p)).json()).sourceSites).toEqual([]);
    });

    it('every role in scope sees the same list; out of scope is 404 with nothing of it', async () => {
      // project_manager: samples 1 to 4; site_user: 2 and 5; viewer: none; leadership: all.
      for (const user of ['admin', 'leadership', 'project_manager']) {
        const body = projectDetailSchema.parse((await detail(SAMPLE(3), user)).json());
        expect(body.sourceSites!.map((s) => s.name)).toEqual([
          'Alpha tower',
          'Sample project 03',
          'Zulu yard',
        ]);
      }
      for (const user of ['site_user', 'viewer']) {
        const res = await call('GET', `/projects/${SAMPLE(3)}`, user);
        expect(res.statusCode).toBe(404);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(res.body).not.toContain('Zulu');
      }
      expect((await call('GET', `/projects/${SAMPLE(3)}`)).statusCode).toBe(401);
    });

    it('site_user sees the sites of a project in its scope (sample 2), and only that project own active links', async () => {
      // Sample 2: cmp-1 (record, active link), cmp-2 (retired link), m1-x (unlinked here, now linked to sample 5)
      // and its seeded `sample` link (no record: the reported name).
      const res = await detail(SAMPLE(2), 'site_user');
      expect(projectDetailSchema.parse(res.json()).sourceSites).toEqual([
        { name: 'Compare One', siteTypeName: 'Tower', sourceName: DATOMS_SOURCE },
        { name: 'Sample project 02', siteTypeName: null, sourceName: SAMPLE_SOURCE },
      ]);
      for (const leak of ['Compare Two', 'New owner name', 'cmp-1']) {
        expect(res.body).not.toContain(leak);
      }
    });

    it('a retired project is 404 (its sites are not shown)', async () => {
      const retired = (
        await q<{ id: string }>(
          `INSERT INTO core.project (name, retired_at) VALUES ('D21-06g retired', now()) RETURNING id`,
        )
      )[0]!.id;
      await site({ externalId: 'ps-gone', name: 'Gone site' });
      await link(retired, 'ps-gone');
      const res = await call('GET', `/projects/${retired}`, 'admin');
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain('Gone site');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('GET /admin/integrations/health and /runs: siteCalls and the site counts', () => {
    const sitesDetails = {
      state: 'read',
      listed: 5,
      total: 5,
      complete: true,
      inserted: 1,
      updated: 0,
      unchanged: 4,
      reappeared: 0,
      retired: 0,
      invalid: 0,
    };

    beforeAll(async () => {
      await q(
        `SELECT core.create_range_partitions('integration.api_call', 'day', current_date - 25, 24)`,
      );
      await q('DELETE FROM integration.api_call');
      // Rows shaped exactly as the worker's budget tracker writes them (apps/worker ApiCallLog.append): the logical
      // endpoint, the HTTP status, the credits and `rate_limit.mode`.
      const callRow = (ago: string, endpoint: string, mode: string, credits: number) =>
        q(
          `INSERT INTO integration.api_call (at, source_system, endpoint, http_status, duration_ms, credits, rate_limit,
                                             correlation_id)
           VALUES (now() - $1::interval, 'datoms', $2, 200, 120, $3, $4::jsonb, 'd21-06g')`,
          ago,
          endpoint,
          credits,
          JSON.stringify({ mode, page: 1 }),
        );
      await callRow('10 minutes', 'sites.list', 'sites', 0);
      await callRow('20 minutes', 'sites.list', 'sites', 0);
      await callRow('5 hours', 'sites.list', 'sites', 0);
      await callRow('10 days', 'sites.list', 'sites', 0);
      await callRow('15 minutes', 'assets.list', 'assets', 0);
      await callRow('16 minutes', 'telemetry.bulk', 'fleet', 22);
      await callRow('17 minutes', 'telemetry.bulk', 'fleet', 22);
      await q('DELETE FROM integration.sync_run');
      await q(
        `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status, details)
         VALUES ('datoms', 'catalogue_sync', now() - interval '5 minutes', now() - interval '4 minutes', 'ok', $1::jsonb)`,
        JSON.stringify({
          job: 'catalogue_sync',
          seen: 22,
          total: 22,
          complete: true,
          inserted: 0,
          updated: 0,
          unchanged: 22,
          reappeared: 0,
          missed: 0,
          retired: 0,
          linkTodos: 0,
          warnings: [],
          sites: sitesDetails,
          mode: 'fixtures',
        }),
      );
    });

    const healthOf = async (user: string) => {
      const res = await call('GET', '/admin/integrations/health', user);
      expect(res.statusCode, res.body).toBe(200);
      return integrationHealthSchema.parse(res.json());
    };

    it('siteCalls counts the sites.list rows the worker recorded, per window, and bulkCalls leaves them out', async () => {
      const w = Object.fromEntries(
        (await healthOf('admin')).budget!.windows.map((x) => [x.window, x]),
      );
      expect(w['1h']).toMatchObject({
        calls: 5,
        listCalls: 1,
        siteCalls: 2,
        bulkCalls: 2,
        credits: 44,
      });
      expect(w['24h']).toMatchObject({ calls: 6, listCalls: 1, siteCalls: 3, bulkCalls: 2 });
      expect(w['30d']).toMatchObject({ calls: 7, listCalls: 1, siteCalls: 4, bulkCalls: 2 });
      // The parts add up to the calls: a sites call is never counted as a bulk read.
      for (const x of Object.values(w)) {
        expect(x.listCalls + x.bulkCalls + (x.siteCalls ?? -1)).toBe(x.calls);
      }
    });

    it('an all-projects admin gets the catalogue run details.sites as stored (counts only)', async () => {
      const cat = (await healthOf('admin')).jobs.find((j) => j.job === 'catalogue_sync')!;
      expect(cat.lastRun?.detailsState).toBe('ok');
      expect(cat.lastRun?.details).toMatchObject({ sites: sitesDetails });
      const runs = integrationRunPageSchema.parse(
        (await call('GET', '/admin/integrations/runs?job=catalogue_sync', 'admin')).json(),
      );
      expect(runs.items[0]?.details).toMatchObject({ sites: sitesDetails });
    });

    it.each(NON_ADMINS)('%s gets 403 on health and runs', async (user) => {
      expect((await call('GET', '/admin/integrations/health', user)).statusCode).toBe(403);
      expect(
        (await call('GET', '/admin/integrations/runs?job=catalogue_sync', user)).statusCode,
      ).toBe(403);
    });

    // A role with admin.integrations but not every project: withoutSiteDetails and healthFor are tested on frozen
    // answers in source-sites-guards.test.ts (M2); Q115 makes such a role impossible in the database.
  });
});
