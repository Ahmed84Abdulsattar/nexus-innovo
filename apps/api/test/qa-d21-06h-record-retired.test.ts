import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  adminLinkTodoConfirmResultSchema,
  adminLinkTodoPageSchema,
  adminLinkTodoSchema,
  adminSourceSitePageSchema,
  DEV_USERS,
  projectDetailSchema,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { AccessChangeListener } from '../src/common/auth/access-change-listener.js';
import { DB } from '../src/common/db/database.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';

/**
 * QA of D21-06h: `recordRetired` (Q170) over a whole admin session. The payloads have exactly the keys
 * `SiteLinker.upsertSiteTodo` writes (apps/worker/src/linking/site-linker.ts) and the site record is really retired.
 */
const SITE_KEYS = {
  siteTypeId: '12',
  siteTypeName: 'Depot',
  latitude: 25.204849,
  longitude: 55.27,
};

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-06h recordRetired on PostgreSQL',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let apiDb: Database;
    let app: NestFastifyApplication;
    const tokens: Record<string, string> = {};

    const call = (method: 'GET' | 'POST', url: string, user = 'admin', body?: object) =>
      app.inject({
        method,
        url: `/v1${url}`,
        headers: { authorization: `Bearer ${tokens[user]}` },
        ...(body ? { payload: body } : {}),
      });
    const id = async (text: string, ...args: unknown[]) =>
      ((await admin.query(text, args)).rows[0] as { id: string }).id;
    const todo = (
      externalId: string,
      payload: unknown,
      o: { entityType?: string; suggested?: string; status?: string } = {},
    ) =>
      id(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, suggested_project_id, status)
       VALUES ('datoms', $1, $2, $3::jsonb, $4, $5) RETURNING id`,
        o.entityType ?? 'site',
        externalId,
        JSON.stringify(payload),
        o.suggested ?? null,
        o.status ?? 'open',
      );
    const list = async (query = '') => {
      const res = await call('GET', `/admin/link-todo${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return adminLinkTodoPageSchema.parse(res.json());
    };

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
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
      const until = Date.now() + 10_000;
      while (!app.get(AccessChangeListener).isListening) {
        if (Date.now() > until) throw new Error('the access listener did not start');
        await new Promise((r) => setTimeout(r, 40));
      }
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
    beforeEach(async () => {
      await admin.query('TRUNCATE integration.link_todo');
    });

    it('every reason a gone site can have carries it, whatever the status filter; always a boolean', async () => {
      // decideSite() gives these for a `recordRetired` site, plus project_has_equipment of retireProjects().
      const reasons = [
        'site_retired',
        'project_has_equipment',
        'name_match',
        'name_match_blocked',
        'ambiguous_name',
        'previously_unlinked',
        'project_retired',
        'no_site_name',
        'invalid_site_name',
        'site_not_linked',
      ];
      const statuses = ['open', 'linked', 'ignored'];
      for (const [i, reason] of reasons.entries()) {
        await todo(
          `gone-${i}`,
          {
            reason,
            siteExternalId: `gone-${i}`,
            name: reason === 'no_site_name' ? null : `Gone ${i}`,
            // A gone site is not in the list, so a type and position are there only if an earlier run stored them.
            ...(i % 2 ? SITE_KEYS : {}),
            recordRetired: true,
            ...(reason === 'ambiguous_name' ? { candidateProjectIds: [] } : {}),
          },
          { status: statuses[i % 3]! },
        );
      }
      // As written for every listed site: the key is absent, not false.
      await todo('here', {
        reason: 'site_not_linked',
        siteExternalId: 'here',
        name: 'X',
        ...SITE_KEYS,
      });
      const { items } = await list('?status=all&limit=50');
      expect(items).toHaveLength(reasons.length + 1);
      for (const item of items) {
        expect(item.recordRetired, `${item.reason}`).toBe(item.externalId !== 'here');
      }
      expect((await list('?status=linked')).items.every((i) => i.recordRetired === true)).toBe(
        true,
      );
    });

    it('asset, asset type and status items never say it, with the payloads the worker writes or a planted key', async () => {
      await todo(
        'a-1',
        {
          reason: 'site_not_linked',
          name: 'DG 1',
          sourceTypeName: 'DG Set',
          siteExternalId: 'gone-1',
          siteName: 'Old Yard',
          recordRetired: true,
        },
        { entityType: 'asset' },
      );
      await todo(
        'Gas Detector',
        { reason: 'unknown_asset_type', sourceTypeName: 'Gas Detector', recordRetired: true },
        { entityType: 'asset_type' },
      );
      await todo('Weird', { label: 'Weird', recordRetired: true }, { entityType: 'status_value' });
      const { items } = await list();
      expect(items.map((i) => i.entityType).sort()).toEqual([
        'asset',
        'asset_type',
        'status_value',
      ]);
      expect(items.map((i) => i.recordRetired)).toEqual([false, false, false]);
    });

    it('broken payloads between good ones: every page is served and nothing is lost', async () => {
      const broken: unknown[] = [null, 5, 'text', [], [true], { recordRetired: 'true' }, {}, true];
      const want = new Map<string, boolean>();
      for (const [i, payload] of broken.entries()) {
        want.set(await todo(`bad-${i}`, payload), false);
        want.set(
          await todo(`good-${i}`, { reason: 'site_retired', name: 'G', recordRetired: true }),
          true,
        );
      }
      const got = new Map<string, boolean | undefined>();
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof list>> = await list(
          `?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        );
        for (const item of page.items) got.set(item.id, item.recordRetired);
        cursor = page.nextCursor;
      } while (cursor);
      expect(got).toEqual(want);
    });

    it('confirming a site that is really gone: linked, shown as such, and the project page does not name it', async () => {
      const name = 'QA Gone Yard';
      const project = await id(
        `INSERT INTO core.project (name, name_changed_at) VALUES ($1, now() - interval '2 days') RETURNING id`,
        name,
      );
      await admin.query(
        `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at, retired_at)
       VALUES ('datoms', 'gone-yard', $1, now() - interval '9 days', now() - interval '2 days', now() - interval '1 day')`,
        [name],
      );
      const item = await todo(
        'gone-yard',
        { reason: 'name_match', siteExternalId: 'gone-yard', name, recordRetired: true },
        { suggested: project },
      );
      const res = await call('POST', `/admin/link-todo/${item}/confirm`);
      expect(res.statusCode, res.body).toBe(201);
      const { item: confirmed } = adminLinkTodoConfirmResultSchema.parse(res.json());
      expect(confirmed).toMatchObject({ id: item, status: 'linked', recordRetired: true });

      const sites = adminSourceSitePageSchema.parse(
        (await call('GET', '/admin/source-sites?status=all&q=gone-yard')).json(),
      ).items;
      expect(sites).toHaveLength(1);
      expect(sites[0]).toMatchObject({
        retiredAt: expect.stringMatching(/Z$/),
        link: { projectId: project, linkMethod: 'admin', retiredAt: null },
      });
      // docs/10: a link whose site record is retired is left out of sourceSites.
      const detail = projectDetailSchema.parse((await call('GET', `/projects/${project}`)).json());
      expect(detail.sourceSites).toEqual([]);
      // A reader who was never granted the project sees it too (ADR 0024), and nothing of the site or the item.
      const other = await call('GET', `/projects/${project}`, 'project_manager');
      expect(other.statusCode).toBe(200);
      expect(projectDetailSchema.parse(other.json()).sourceSites).toEqual([]);
    });

    it('dismissing it answers with the field too, and a non-admin gets 403 without it', async () => {
      const item = await todo('gone-2', { reason: 'site_retired', name: 'Y', recordRetired: true });
      for (const user of ['leadership', 'project_manager', 'site_user', 'viewer']) {
        const res = await call('POST', `/admin/link-todo/${item}/dismiss`, user, {});
        expect(res.statusCode).toBe(403);
        expect(res.body).not.toContain('recordRetired');
      }
      const res = await call('POST', `/admin/link-todo/${item}/dismiss`, 'admin', {});
      expect(res.statusCode, res.body).toBe(200);
      expect(adminLinkTodoSchema.parse(res.json())).toMatchObject({
        status: 'ignored',
        recordRetired: true,
      });
    });
  },
);
