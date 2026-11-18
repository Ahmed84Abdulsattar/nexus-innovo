import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { auditPageSchema, DEV_USERS, type AuditItem } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { AuditWriter } from '../src/common/audit/audit-writer.js';
import type { AuditContext } from '../src/common/audit/audit-context.js';
import { PostgresAccessDirectory } from '../src/common/auth/postgres-access-directory.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';

const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl';
const ACTOR = '00000000-0000-4000-8000-00000000d001';
const OTHER = '00000000-0000-4000-8000-00000000d002';
const ctx = (userId: string | null = ACTOR): AuditContext => ({
  actor: userId ? { userId, oid: userId, displayName: 'Demo Admin' } : null,
  ip: '10.9.8.7',
  userAgent: 'vitest',
  requestId: 'req-1',
});

describe.skipIf(testDatabaseAdminUrl === undefined)('audit log on PostgreSQL', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let apiDb: Database; // connects as the nexus_api role, exactly like the API
  let writer: AuditWriter;
  let app: NestFastifyApplication;
  const tokens: Record<string, string> = {};

  const get = (url: string, user?: string) =>
    app.inject({
      method: 'GET',
      url,
      ...(user ? { headers: { authorization: `Bearer ${tokens[user]}` } } : {}),
    });
  const list = async (
    query: string,
  ): Promise<{ items: AuditItem[]; nextCursor: string | null }> => {
    const res = await get(`/v1/admin/audit${query}`, 'admin');
    expect(res.statusCode, res.body).toBe(200);
    return auditPageSchema.parse(res.json());
  };
  const rows = async (where: string, ...args: unknown[]) =>
    (await admin.query(`SELECT * FROM audit.log WHERE ${where} ORDER BY id`, args)).rows;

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
    writer = new AuditWriter(apiDb);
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
    await apiDb?.destroy();
    await admin?.end();
    await testDb?.drop();
  });

  describe('insert-only for the API role', () => {
    it('lets nexus_api insert and select, but not update, delete or truncate', async () => {
      await writer.record(
        { action: 'settings.changed', target: { type: 'setting', id: 'x' }, details: { key: 'x' } },
        ctx(),
      );
      const [row] = await rows(`target_id = 'x'`);
      expect(row).toBeDefined();
      await expect(
        apiDb
          .updateTable('audit.log')
          .set({ action: 'tampered' })
          .where('id', '=', row.id)
          .execute(),
      ).rejects.toThrow(/permission denied/);
      await expect(
        apiDb.deleteFrom('audit.log').where('id', '=', row.id).execute(),
      ).rejects.toThrow(/permission denied/);
      await expect(
        apiDb.deleteFrom('audit.log').where('action', '=', 'settings.changed').execute(),
      ).rejects.toThrow(/permission denied/);
      expect((await rows(`id = $1`, row.id))[0].action).toBe('settings.changed');
    });
  });

  describe('the writer', () => {
    it('stores who, when (UTC), what, target, before/after, ip, user agent and request id', async () => {
      await writer.record(
        {
          action: 'admin.project_changed',
          target: { type: 'project', id: 'p-1' },
          details: { change: 'updated', before: { name: 'Old' }, after: { name: 'New' } },
        },
        ctx(),
      );
      const [row] = await rows(`target_id = 'p-1'`);
      expect(row.user_id).toBe(ACTOR);
      expect(row.action).toBe('admin.project_changed');
      expect(row.target_type).toBe('project');
      expect(row.ip).toBe('10.9.8.7');
      expect(row.user_agent).toBe('vitest');
      expect(row.correlation_id).toBe('req-1');
      expect(Math.abs(Date.now() - row.at.getTime())).toBeLessThan(60_000);
      expect(row.details).toEqual({
        change: 'updated',
        before: { name: 'Old' },
        after: { name: 'New' },
        actor: { oid: ACTOR, displayName: 'Demo Admin' },
      });
    });

    it('stores a system row without a user', async () => {
      await writer.record(
        {
          action: 'settings.changed',
          target: { type: 'setting', id: 'sys' },
          details: { key: 'sys' },
        },
        ctx(null),
      );
      const [row] = await rows(`target_id = 'sys'`);
      expect(row.user_id).toBeNull();
      expect(row.details).toEqual({ key: 'sys' });
    });

    it('rolls the audit row back with the change when the transaction fails, keeps it on commit', async () => {
      await expect(
        apiDb.transaction().execute(async (trx) => {
          await writer.record(
            {
              action: 'settings.changed',
              target: { type: 'setting', id: 'rolled' },
              details: { key: 'rolled' },
            },
            ctx(),
            trx,
          );
          throw new Error('the change failed');
        }),
      ).rejects.toThrow('the change failed');
      expect(await rows(`target_id = 'rolled'`)).toHaveLength(0);
      await apiDb.transaction().execute(async (trx) => {
        await writer.record(
          {
            action: 'settings.changed',
            target: { type: 'setting', id: 'kept' },
            details: { key: 'kept' },
          },
          ctx(),
          trx,
        );
      });
      expect(await rows(`target_id = 'kept'`)).toHaveLength(1);
    });

    it('never stores a token or secret, in details, target or user agent', async () => {
      await writer.record(
        {
          action: 'settings.changed',
          target: { type: 'setting', id: `t-${JWT}` },
          details: {
            key: 'datoms.api_token',
            before: { value: 'old-secret' },
            after: { value: 'new-secret', note: `Bearer ${JWT}` },
          },
        },
        { ...ctx(), userAgent: `agent ${JWT}` },
      );
      await writer.record(
        {
          action: 'admin.project_changed',
          target: { type: 'project', id: 'secrets' },
          details: {
            change: 'updated',
            after: { name: 'n', password: 'pw1', url: 'postgres://u:pw2@h/db', note: JWT },
          },
        },
        ctx(),
      );
      const stored = JSON.stringify(
        (
          await admin.query(
            `SELECT * FROM audit.log WHERE action IN ('settings.changed','admin.project_changed')`,
          )
        ).rows,
      );
      for (const secret of [JWT, 'old-secret', 'new-secret', 'pw1', 'pw2']) {
        expect(stored).not.toContain(secret);
      }
    });

    it('bounds the size of details', async () => {
      await writer.record(
        {
          action: 'admin.project_changed',
          target: { type: 'project', id: 'big' },
          details: {
            change: 'assets_assigned',
            assetIds: Array.from({ length: 100000 }, (_, i) => `asset-${i}`),
            after: Object.fromEntries(
              Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'.repeat(450)]),
            ),
          },
        },
        ctx(),
      );
      const [row] = await rows(`target_id = 'big'`);
      expect(JSON.stringify(row.details).length).toBeLessThan(8192);
    });

    it('routes a row of the current month to that month partition', async () => {
      await writer.record(
        {
          action: 'settings.changed',
          target: { type: 'setting', id: 'part' },
          details: { key: 'part' },
        },
        ctx(),
      );
      const { rows: r } = await admin.query<{ part: string; ok: boolean }>(
        `SELECT tableoid::regclass::text AS part,
                (at >= date_trunc('month', now()) AND at < date_trunc('month', now()) + interval '1 month') AS ok
           FROM audit.log WHERE target_id = 'part'`,
      );
      expect(r[0]?.part).toMatch(/^audit\.log_p\d{6}$/);
      expect(r[0]?.part).not.toContain('default');
      const month = (await admin.query<{ m: string }>(`SELECT to_char(now(), 'YYYYMM') AS m`))
        .rows[0]!.m;
      expect(r[0]?.part).toContain(month);
      expect(r[0]?.ok).toBe(true);
    });

    it('counts and logs a best-effort failure without throwing', async () => {
      const broken = new AuditWriter(
        createDatabase({
          url: 'postgres://nobody@127.0.0.1:1/none',
          applicationName: 'x',
          poolMax: 1,
        }),
      );
      expect(
        await broken.recordBestEffort(
          {
            action: 'auth.sign_in',
            target: { type: 'app_user', id: 'u' },
            details: { groupCount: 0 },
          },
          ctx(),
        ),
      ).toBe(false);
      expect(broken.writeFailures).toBe(1);
    });
  });

  describe('sign-in rows (audit.sign_in_gap_minutes)', () => {
    const TENANT = '11111111-2222-4333-8444-555555555555';
    const identity = (oid: string) => ({
      oid,
      tenantId: TENANT,
      displayName: 'Gap User',
      groupIds: ['a', 'b'].map(() => '00000000-0000-4000-8000-00000000a001'),
      request: { ip: '203.0.113.5', userAgent: 'ua', correlationId: 'cid-1' },
    });
    it('writes one row per idle gap, with actor, ip, user agent and request id', async () => {
      const directory = new PostgresAccessDirectory(apiDb);
      const oid = 'cccccccc-0000-4000-8000-000000000001';
      const { userId } = await directory.upsertUser(identity(oid));
      const signIns = () => rows(`user_id = $1 AND action = 'auth.sign_in'`, userId);
      expect(await signIns()).toHaveLength(1);
      await directory.upsertUser(identity(oid)); // seen a moment ago
      expect(await signIns()).toHaveLength(1);
      await admin.query(
        `UPDATE access.app_user SET last_seen_at = now() - interval '2 hours' WHERE id = $1`,
        [userId],
      );
      await directory.upsertUser(identity(oid)); // idle for longer than 60 minutes
      expect(await signIns()).toHaveLength(2);
      await admin.query(
        `UPDATE core.setting SET value = '300' WHERE key = 'audit.sign_in_gap_minutes'`,
      );
      const fresh = new PostgresAccessDirectory(apiDb); // the setting is cached for 60 s
      await admin.query(
        `UPDATE access.app_user SET last_seen_at = now() - interval '2 hours' WHERE id = $1`,
        [userId],
      );
      await fresh.upsertUser(identity(oid)); // 2 h is inside a 300 minute gap
      expect(await signIns()).toHaveLength(2);
      const [row] = await signIns();
      expect(row.target_type).toBe('app_user');
      expect(row.ip).toBe('203.0.113.5');
      expect(row.user_agent).toBe('ua');
      expect(row.correlation_id).toBe('cid-1');
      expect(row.details).toMatchObject({ groupCount: 2, actor: { oid, displayName: 'Gap User' } });
    });
  });

  describe('GET /v1/admin/audit', () => {
    const base = Date.now();
    const at = (minutesAgo: number): string => new Date(base - minutesAgo * 60_000).toISOString();

    beforeAll(async () => {
      await get('/v1/admin/audit', 'admin'); // the admin's own first request writes a sign-in row; do it first
      await admin.query(`DELETE FROM audit.log`);
      // Partitions exist from the current month on; the 30-day-old row needs the earlier ones.
      await admin.query(
        `SELECT core.create_range_partitions('audit.log', 'month', (current_date - interval '2 months')::date, 3)`,
      );
      const insert = (
        when: string,
        user: string | null,
        action: string,
        tt: string | null,
        tid: string | null,
      ) =>
        admin.query(
          `INSERT INTO audit.log (at, user_id, action, target_type, target_id, details, ip, user_agent, correlation_id)
           VALUES ($1, $2, $3, $4, $5, '{"n":1}', '10.0.0.1', 'ua', 'rid')`,
          [when, user, action, tt, tid],
        );
      await insert(at(10), ACTOR, 'auth.sign_in', 'app_user', ACTOR);
      await insert(at(20), OTHER, 'auth.sign_in', 'app_user', OTHER);
      await insert(at(30), ACTOR, 'export.explorer_csv', 'asset', 'a-1');
      await insert(at(40), ACTOR, 'settings.changed', 'setting', 'poll.interval');
      await insert(at(50), null, 'maintenance.partition_dropped', 'partition', 'p');
      await insert(at(60 * 24 * 30), ACTOR, 'settings.changed', 'setting', 'old'); // 30 days ago
      // Five rows with the same timestamp, to prove the tie-break by id.
      for (let i = 0; i < 5; i++)
        await insert(at(5), ACTOR, 'access.group_role_changed', 'group', `g-${i}`);
    });

    it('returns rows newest first, with the actor name from app_user and the stored fields', async () => {
      const page = await list('?limit=500');
      expect(page.items).toHaveLength(10); // 30 days ago is outside the default 7 days
      const times = page.items.map((i) => Date.parse(i.at));
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      const signIn = page.items.find(
        (i) => i.action === 'auth.sign_in' && i.actor?.userId === ACTOR,
      )!;
      expect(signIn).toMatchObject({
        targetType: 'app_user',
        targetId: ACTOR,
        ip: '10.0.0.1',
        userAgent: 'ua',
        requestId: 'rid',
        details: { n: 1 },
      });
      expect(
        page.items.find((i) => i.action === 'maintenance.partition_dropped')?.actor,
      ).toBeNull();
    });

    it('filters by time range', async () => {
      expect(
        (await list(`?from=${encodeURIComponent(at(45))}&to=${encodeURIComponent(at(15))}`)).items
          .map((i) => i.action)
          .sort(),
      ).toEqual(['auth.sign_in', 'export.explorer_csv', 'settings.changed']);
      const wide = await list(`?from=${encodeURIComponent(at(60 * 24 * 40))}&limit=500`);
      expect(wide.items).toHaveLength(11);
    });

    it('filters by actor, action (exact and prefix) and target', async () => {
      expect((await list(`?actor=${OTHER}`)).items).toHaveLength(1);
      expect((await list(`?actor=${ACTOR}&action=auth.sign_in`)).items).toHaveLength(1);
      expect((await list('?action=auth.sign_in')).items).toHaveLength(2);
      expect((await list('?action=access.*&limit=500')).items).toHaveLength(5);
      expect((await list('?action=export.*')).items.map((i) => i.action)).toEqual([
        'export.explorer_csv',
      ]);
      expect((await list('?action=%25')).items).toHaveLength(0); // a literal %, not a wildcard
      expect((await list('?targetType=setting&targetId=poll.interval')).items).toHaveLength(1);
      expect((await list('?targetType=nothing')).items).toHaveLength(0);
    });

    it('pages with a keyset cursor, including rows with the same timestamp, without gaps or repeats', async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: { items: AuditItem[]; nextCursor: string | null } = await list(
          `?limit=3${cursor ? `&cursor=${cursor}` : ''}`,
        );
        seen.push(...page.items.map((i) => i.id));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor && pages < 10);
      expect(pages).toBe(4);
      expect(seen).toHaveLength(10);
      expect(new Set(seen).size).toBe(10);
      const all = (await list('?limit=500')).items.map((i) => i.id);
      expect(seen).toEqual(all);
    });

    it('answers 422 for a bad cursor, bad range, bad filters, over-long range', async () => {
      for (const q of [
        '?cursor=not-a-cursor',
        `?cursor=${Buffer.from('{"at":"x","id":"1","f":"y"}').toString('base64url')}`,
        `?from=${encodeURIComponent(at(0))}&to=${encodeURIComponent(at(10))}`,
        `?from=${encodeURIComponent(at(60 * 24 * 500))}`,
        '?actor=not-a-uuid',
        '?limit=0',
        '?limit=501',
        '?from=yesterday',
        `?action=${encodeURIComponent('a\u0000b')}`,
      ]) {
        const res = await get(`/v1/admin/audit${q}`, 'admin');
        expect(res.statusCode, q).toBe(422);
      }
    });

    it('is 401 without a token and 403 for every role without audit.read', async () => {
      expect((await get('/v1/admin/audit')).statusCode).toBe(401);
      for (const user of DEV_USERS.map((u) => u.key).filter((k) => k !== 'admin')) {
        const res = await get('/v1/admin/audit', user);
        expect(res.statusCode, user).toBe(403);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(res.body).not.toContain('auth.sign_in'); // no row leaks
      }
    });

    it('sends no-store', async () => {
      expect((await get('/v1/admin/audit', 'admin')).headers['cache-control']).toBe('no-store');
    });
  });
});
