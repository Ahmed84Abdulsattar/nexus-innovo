import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { DEV_USERS, problemDetailsSchema } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { DB } from '../src/common/db/database.module.js';
import { adminWrite, BUSY_DETAIL, busyConflict } from '../src/common/db/admin-write.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';

describe('adminWrite maps busy-data errors to 409 (S4-03 follow-up)', () => {
  it.each([
    ['57014', /Other work was using the same data/],
    ['55P03', /Other work was using the same data/],
    ['40P01', /Other work was using the same data/],
  ])('%s gives a 409 with a clear detail', async (code, detail) => {
    const error = Object.assign(new Error('pg'), { code });
    const mapped = busyConflict(error);
    expect(mapped?.getStatus()).toBe(409);
    expect(String((mapped?.getResponse() as { message: string }).message)).toMatch(detail);
    await expect(adminWrite(Promise.reject(error))).rejects.toMatchObject({ status: 409 });
  });

  it('passes every other error through unchanged', async () => {
    for (const error of [
      Object.assign(new Error('unique'), { code: '23505' }),
      new Error('no code'),
      null,
    ]) {
      expect(busyConflict(error)).toBeNull();
      await expect(adminWrite(Promise.reject(error))).rejects.toBe(error);
    }
    expect(await adminWrite(Promise.resolve(7))).toBe(7);
  });

  it('gives one shared detail text for every busy code (L3)', () => {
    const texts = ['57014', '55P03', '40P01'].map((code) => {
      const mapped = busyConflict(Object.assign(new Error('pg'), { code }));
      return String((mapped?.getResponse() as { message: string }).message);
    });
    expect(new Set(texts)).toEqual(new Set([BUSY_DETAIL]));
  });

  it('does not treat an inherited object key as a busy code (L3)', () => {
    for (const code of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(busyConflict(Object.assign(new Error('pg'), { code })), code).toBeNull();
    }
  });
});

const IDENTITY_LOCK = 'nexus.admin_projects.identity';
const ADMIN_GUARD_LOCK = 'nexus.access.admin_guard';

/**
 * Real busy data: another session holds the lock an admin write needs. With a short statement_timeout the write
 * fails with 57014, with a short lock_timeout with 55P03; both are 409 with a problem body, nothing is written and
 * nothing is audited.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'admin writes on busy data answer 409, not 500 (PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let holder: pg.Client;
    const apps: { app: NestFastifyApplication; db: Database }[] = [];
    const tokens = new Map<NestFastifyApplication, Record<string, string>>();
    let project = '';
    let todo = '';
    let site = '';
    let viewerId = '';

    const q = async (text: string, ...args: unknown[]) => (await admin.query(text, args)).rows;
    const auditCount = async (): Promise<number> =>
      ((await q(`SELECT count(*)::int AS n FROM audit.log`))[0] as { n: number }).n;

    /** The app with its own pool; `options` are the startup options of every connection. */
    async function makeApp(options: string): Promise<NestFastifyApplication> {
      const url = new URL(testDb.adminUrl);
      url.searchParams.set('options', options);
      const db = createDatabase({ url: url.toString(), applicationName: 'busy-test', poolMax: 4 });
      const config = loadConfig({
        APP_ENV: 'local',
        AUTH_MODE: 'dev',
        DATABASE_URL: testDb.adminUrl,
      });
      const moduleRef = await Test.createTestingModule({
        imports: [await createAppModule(config)],
      })
        .overrideProvider(APP_CONFIG)
        .useValue(config)
        .overrideProvider(DB)
        .useValue(db)
        .compile();
      const app = moduleRef.createNestApplication<NestFastifyApplication>(
        createHttpAdapter(config),
      );
      configureApp(app);
      await applySecurity(app, config);
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      apps.push({ app, db });
      return app;
    }

    let slow: NestFastifyApplication; // statement_timeout 800 ms: a wait ends in 57014
    let noWait: NestFastifyApplication; // lock_timeout 200 ms: a wait ends in 55P03

    const call = (
      app: NestFastifyApplication,
      method: 'POST' | 'PATCH' | 'DELETE',
      url: string,
      body?: object,
    ) =>
      app.inject({
        method,
        url: `/v1${url}`,
        headers: { authorization: `Bearer ${tokens.get(app)?.['admin']}` },
        ...(body ? { payload: body } : {}),
      });

    /** Runs `work` while the holder session keeps `lock` (an SQL statement taking it) in an open transaction. */
    async function whileHeld<T>(lock: string, args: unknown[], work: () => Promise<T>): Promise<T> {
      await holder.query('BEGIN');
      try {
        await holder.query(lock, args);
        return await work();
      } finally {
        await holder.query('ROLLBACK');
      }
    }
    const advisory = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

    function expectBusy(
      res: Awaited<ReturnType<NestFastifyApplication['inject']>>,
      detail: RegExp,
    ): void {
      expect(res.statusCode, res.body).toBe(409);
      expect(res.headers['content-type']).toContain('application/problem+json');
      const body = problemDetailsSchema.parse(res.json());
      expect(body).toMatchObject({ status: 409, title: 'Conflict' });
      expect(res.json()).toMatchObject({ code: 'data_busy' });
      expect(body.detail).toMatch(detail);
      expect(body.detail).toMatch(/Nothing was changed\. Try again\./);
    }

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      holder = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await holder.connect();
      slow = await makeApp('-c statement_timeout=800');
      noWait = await makeApp('-c lock_timeout=200 -c statement_timeout=5000');
      // Each app signs its own dev tokens. Sign every user in once (upserts app_user) and remember the viewer.
      for (const app of [slow, noWait]) {
        const mine: Record<string, string> = {};
        for (const u of DEV_USERS) {
          const res = await app.inject({
            method: 'POST',
            url: '/v1/dev/token',
            payload: { user: u.key },
          });
          mine[u.key] = res.json<{ accessToken: string }>().accessToken;
          const me = await app.inject({
            method: 'GET',
            url: '/v1/me',
            headers: { authorization: `Bearer ${mine[u.key]}` },
          });
          if (u.key === 'viewer') viewerId = me.json<{ id: string }>().id;
        }
        tokens.set(app, mine);
      }
      project = (
        (await q(`INSERT INTO core.project (name) VALUES ('Busy project') RETURNING id`))[0] as {
          id: string;
        }
      ).id;
      todo = (
        (
          await q(
            `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, status)
             VALUES ('datoms', 'site', 'busy-site', '{"reason":"site_not_linked","name":"Busy site"}'::jsonb, 'open')
             RETURNING id`,
          )
        )[0] as { id: string }
      ).id;
      site = (
        (
          await q(
            `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at)
             VALUES ('datoms', 'busy-record', now(), now()) RETURNING id`,
          )
        )[0] as { id: string }
      ).id;
    }, 180_000);
    afterAll(async () => {
      for (const { app, db } of apps) {
        await app.close();
        await db.destroy();
      }
      await holder?.end();
      await admin?.end();
      await testDb?.drop();
    });

    for (const [label, pick, detail] of [
      ['statement timeout (57014)', () => slow, /Other work was using the same data/],
      ['lock not available (55P03)', () => noWait, /Other work was using the same data/],
    ] as const) {
      describe(label, () => {
        it('POST and PATCH /admin/projects', async () => {
          const before = await auditCount();
          await whileHeld(advisory, [IDENTITY_LOCK], async () => {
            expectBusy(
              await call(pick(), 'POST', '/admin/projects', { name: 'Never made' }),
              detail,
            );
            expectBusy(
              await call(pick(), 'PATCH', `/admin/projects/${project}`, { name: 'Renamed' }),
              detail,
            );
          });
          expect(await q(`SELECT 1 FROM core.project WHERE name = 'Never made'`)).toEqual([]);
          expect(await q(`SELECT name FROM core.project WHERE id = $1`, project)).toEqual([
            { name: 'Busy project' },
          ]);
          expect(await auditCount()).toBe(before);
        });

        it('POST /admin/projects/{id}/assets/remove (the project row is locked)', async () => {
          const before = await auditCount();
          await whileHeld(
            'SELECT 1 FROM core.project WHERE id = $1 FOR UPDATE',
            [project],
            async () => {
              expectBusy(
                await call(pick(), 'POST', `/admin/projects/${project}/assets/remove`, {
                  assetIds: ['99999999-0000-4000-8000-000000000001'],
                }),
                detail,
              );
            },
          );
          expect(await auditCount()).toBe(before);
        });

        it('link-todo confirm and dismiss', async () => {
          const before = await auditCount();
          await whileHeld(advisory, [IDENTITY_LOCK], async () => {
            expectBusy(await call(pick(), 'POST', `/admin/link-todo/${todo}/confirm`), detail);
            expectBusy(await call(pick(), 'POST', `/admin/link-todo/${todo}/dismiss`, {}), detail);
          });
          expect(await q(`SELECT status FROM integration.link_todo WHERE id = $1`, todo)).toEqual([
            { status: 'open' },
          ]);
          expect(await auditCount()).toBe(before);
        });

        it('retire a source site (the identity lock, then the record itself)', async () => {
          const before = await auditCount();
          const url = `/admin/source-sites/${site}/retire`;
          await whileHeld(advisory, [IDENTITY_LOCK], async () => {
            expectBusy(await call(pick(), 'POST', url, {}), detail);
          });
          await whileHeld(
            'SELECT 1 FROM core.source_site WHERE id = $1 FOR UPDATE',
            [site],
            async () => {
              expectBusy(await call(pick(), 'POST', url, {}), detail);
            },
          );
          expect(await q(`SELECT retired_at FROM core.source_site WHERE id = $1`, site)).toEqual([
            { retired_at: null },
          ]);
          expect(await auditCount()).toBe(before);
        });

        it('users and roles (the admin guard lock is held)', async () => {
          const before = await auditCount();
          await whileHeld(advisory, [ADMIN_GUARD_LOCK], async () => {
            expectBusy(
              await call(pick(), 'PATCH', `/admin/users/${viewerId}`, { isActive: false }),
              detail,
            );
          });
          expect(await q(`SELECT is_active FROM access.app_user WHERE id = $1`, viewerId)).toEqual([
            { is_active: true },
          ]);
          expect(await auditCount()).toBe(before);
        });
      });
    }

    it('the same calls work once the lock is free', async () => {
      const res = await call(noWait, 'POST', `/admin/link-todo/${todo}/dismiss`, {});
      expect(res.statusCode, res.body).toBe(200);
    });
  },
);
