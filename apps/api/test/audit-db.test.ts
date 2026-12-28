import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { auditPageSchema, DEV_USERS, type AuditItem } from '@nexus/shared';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { AuditWriter } from '../src/common/audit/audit-writer.js';
import type { AuditContext } from '../src/common/audit/audit-context.js';
import type { AuditEvent } from '../src/common/audit/audit-events.js';
import { PostgresAccessDirectory } from '../src/common/auth/postgres-access-directory.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';

const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl';
const ACTOR = '00000000-0000-4000-8000-00000000d001';
const OTHER = '00000000-0000-4000-8000-00000000d002';
/** The server's request id: a random (version 4) UUID, Fastify `genReqId` in createHttpAdapter. */
const SERVER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** An `X-Correlation-Id` the API must not keep: spaces are outside `[\w-]` (clientCorrelationId). */
const UNSAFE_CLIENT_ID = 'unsafe id with spaces';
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
  const rec = (event: AuditEvent, context: AuditContext, executor: Database = apiDb) =>
    writer.record(event, context, executor);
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
      await rec(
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

    it('cannot backdate a row or choose its id: insert of at or id is 42501 (M1)', async () => {
      const code = async (statement: ReturnType<typeof sql>): Promise<unknown> => {
        try {
          await statement.execute(apiDb);
        } catch (error) {
          return (error as { code?: string }).code;
        }
        return 'no error';
      };
      expect(
        await code(
          sql`INSERT INTO audit.log (at, action) VALUES ('2020-01-01T00:00:00Z', 'backdated')`,
        ),
      ).toBe('42501');
      expect(
        await code(
          sql`INSERT INTO audit.log (id, action) OVERRIDING SYSTEM VALUE VALUES (1, 'chosen id')`,
        ),
      ).toBe('42501');
      // A plain insert of id fails earlier, on the identity column (428C9); either way it is rejected.
      expect(['428C9', '42501']).toContain(
        await code(sql`INSERT INTO audit.log (id, action) VALUES (2, 'chosen id plain')`),
      );
      expect(await code(sql`INSERT INTO audit.log (action) VALUES ('allowed')`)).toBe('no error');
      expect(await rows(`action IN ('backdated', 'chosen id', 'chosen id plain')`)).toHaveLength(0);
    });

    it('has the indexes the list query uses, on the parent and its partitions (M3)', async () => {
      for (const columns of [
        '(at DESC, id DESC)',
        '(action, at DESC)',
        '(target_type, target_id, at DESC)',
      ]) {
        const { rows: r } = await admin.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = 'audit' AND indexdef LIKE $1`,
          [`%${columns}`],
        );
        expect(r[0]!.n, columns).toBeGreaterThanOrEqual(2); // the parent and at least one monthly partition
      }
    });
  });

  describe('writer rules (L1, L2, M4, M5)', () => {
    const NEW_EVENTS: AuditEvent[] = [
      {
        action: 'access.user_role_changed',
        target: { type: 'app_user', id: ACTOR },
        details: { change: 'granted', userId: ACTOR, role: 'viewer' },
      },
      {
        action: 'access.user_active_changed',
        target: { type: 'app_user', id: ACTOR },
        details: { userId: ACTOR, before: { isActive: true }, after: { isActive: false } },
      },
      {
        action: 'admin.catalogue_changed',
        target: { type: 'status_map', id: 'sm-1' },
        details: {
          kind: 'status_map',
          change: 'updated',
          before: { display: 'A' },
          after: { display: 'B' },
        },
      },
      {
        action: 'admin.project_changed',
        target: { type: 'building', id: 'b-1' },
        details: { change: 'building_created', projectId: 'p-9', after: { name: 'Block A' } },
      },
    ];

    it('accepts the new access, catalogue and spatial events (L1)', async () => {
      for (const event of NEW_EVENTS) await rec(event, ctx());
      for (const event of NEW_EVENTS) {
        expect(
          await rows(
            `action = $1 AND target_type = $2 AND target_id = $3`,
            event.action,
            event.target.type,
            event.target.id,
          ),
        ).toHaveLength(1);
      }
    });

    it('refuses an action that is not in AUDIT_ACTIONS (L2)', async () => {
      const bogus = {
        action: 'made.up',
        target: { type: 't', id: 'i' },
        details: {},
      } as unknown as AuditEvent;
      await expect(rec(bogus, ctx())).rejects.toThrow(/Unknown audit action/);
      expect(await rows(`action = 'made.up'`)).toHaveLength(0);
    });

    it('recordStandalone is for sign-in only (L2)', async () => {
      expect(
        await writer.recordStandalone(
          {
            action: 'settings.changed',
            target: { type: 'setting', id: 'standalone' },
            details: { key: 'standalone' },
          },
          ctx(),
        ),
      ).toBe(false);
      expect(await rows(`target_id = 'standalone'`)).toHaveLength(0);
    });

    it('rolls the change back when the audit insert fails (L2)', async () => {
      const read = async () =>
        (
          await admin.query<{ value: string }>(
            `SELECT value FROM core.setting WHERE key = 'audit.sign_in_gap_minutes'`,
          )
        ).rows[0]!.value;
      const before = await read();
      await expect(
        apiDb.transaction().execute(async (trx) => {
          await trx
            .updateTable('core.setting')
            .set({ value: '1234' as never })
            .where('key', '=', 'audit.sign_in_gap_minutes')
            .execute();
          // A user id that is not a uuid: the audit insert fails, so the update above must not stay.
          await rec(
            {
              action: 'settings.changed',
              target: { type: 'setting', id: 'audit.sign_in_gap_minutes' },
              details: { key: 'audit.sign_in_gap_minutes' },
            },
            { actor: { userId: 'not-a-uuid' } },
            trx,
          );
        }),
      ).rejects.toThrow();
      expect(await read()).toBe(before);
    });

    it('stores text cut at an emoji and lone surrogates without failing (M4)', async () => {
      await rec(
        {
          action: 'settings.changed',
          target: { type: 'setting', id: `emoji-${'a'.repeat(499)}😀` },
          details: { key: 'emoji', after: { note: 'b'.repeat(499) + '😀', lone: '\ud800' } },
        },
        { ...ctx(), userAgent: 'u'.repeat(511) + '😀\udc00' },
      );
      const [row] = await rows(`target_id LIKE 'emoji-%'`);
      expect(row).toBeDefined();
      expect(row.user_agent.isWellFormed()).toBe(true);
      expect(JSON.stringify(row.details)).not.toMatch(/\\ud[89a-f]/i);
    });

    it('keeps the identifying fields and the actor when details are too big (M5)', async () => {
      const wide = Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`k${i}`, 'v'.repeat(450)]),
      );
      await rec(
        {
          action: 'admin.project_changed',
          target: { type: 'project', id: 'shrink' },
          details: { change: 'updated', projectId: 'p-1', before: wide, after: wide },
        },
        ctx(),
      );
      const [row] = await rows(`target_id = 'shrink'`);
      expect(row.details).toMatchObject({
        change: 'updated',
        projectId: 'p-1',
        truncated: true,
        actor: { oid: ACTOR },
      });
      expect(Buffer.byteLength(JSON.stringify(row.details))).toBeLessThanOrEqual(8192);
    });

    it('stores a long asset list as count, hash and the first ids (M5)', async () => {
      const ids = Array.from({ length: 300 }, (_, i) => `asset-${i}`);
      await rec(
        {
          action: 'admin.project_changed',
          target: { type: 'project', id: 'many-assets' },
          details: { change: 'assets_assigned', assetIds: ids },
        },
        ctx(),
      );
      const [row] = await rows(`target_id = 'many-assets'`);
      expect(row.details.assetIds).toMatchObject({ count: 300 });
      expect(row.details.assetIds.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(row.details.assetIds.first).toHaveLength(20);
    });

    it("stores the caller's own correlation id only as details.clientCorrelationId (M2)", async () => {
      await rec(
        {
          action: 'settings.changed',
          target: { type: 'setting', id: 'cid' },
          details: { key: 'cid' },
        },
        { ...ctx(), requestId: 'server-uuid', clientCorrelationId: 'client-123' },
      );
      const [row] = await rows(`target_id = 'cid'`);
      expect(row.correlation_id).toBe('server-uuid');
      expect(row.details.clientCorrelationId).toBe('client-123');
    });
  });

  describe('the writer', () => {
    it('stores who, when (UTC), what, target, before/after, ip, user agent and request id', async () => {
      await rec(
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
      await rec(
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
          await rec(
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
        await rec(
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
      await rec(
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
      await rec(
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
      await rec(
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
      await rec(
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
        await broken.recordStandalone(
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

    it('still audits the sign-in when the display name is cut inside an emoji (M4)', async () => {
      const directory = new PostgresAccessDirectory(apiDb);
      const oid = 'cccccccc-0000-4000-8000-000000000002';
      const { userId } = await directory.upsertUser({
        ...identity(oid),
        displayName: 'x'.repeat(199) + '😀' + '\ud800',
      });
      const [row] = await rows(`user_id = $1 AND action = 'auth.sign_in'`, userId);
      expect(row).toBeDefined();
      expect(row.details.actor.displayName).toBe('x'.repeat(199));
    });
  });

  describe('requests: correlation id and dev mode (M2, L4)', () => {
    it('gives the sign-in row and the error body of one request the same server-made id', async () => {
      const leadership = DEV_USERS.find((u) => u.key === 'leadership')!;
      const res = await app.inject({
        method: 'GET',
        url: '/v1/admin/audit',
        headers: {
          authorization: `Bearer ${tokens['leadership']}`,
          'x-correlation-id': 'client-abc',
        },
      });
      expect(res.statusCode).toBe(403);
      const cid = res.json<{ correlationId: string }>().correlationId;
      expect(cid).toMatch(SERVER_UUID);
      const { rows: users } = await admin.query<{ id: string }>(
        `SELECT id FROM access.app_user WHERE entra_oid = $1`,
        [leadership.oid],
      );
      const [row] = await rows(`user_id = $1 AND action = 'auth.sign_in'`, users[0]!.id);
      expect(row.correlation_id).toBe(cid);
      expect(row.details.clientCorrelationId).toBe('client-abc');
      expect(row.details.authMode).toBe('dev'); // L4: a local sign-in is marked
    });

    it('ignores an unsafe client correlation id', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/admin/audit',
        headers: { 'x-correlation-id': UNSAFE_CLIENT_ID },
      });
      expect(res.statusCode).toBe(401);
      // The answer carries the server's own request id (a random UUID) and nothing of the client's value. The check
      // is on the whole shape: a random UUID can contain any hex word ("bad"), so a substring check would be flaky.
      const cid = res.json<{ correlationId: string }>().correlationId;
      expect(cid).toMatch(SERVER_UUID);
      expect(cid).not.toBe(UNSAFE_CLIENT_ID);
      expect(res.body).not.toContain(UNSAFE_CLIENT_ID);
      expect(res.body).not.toContain('unsafe'); // no part of it either: "u", "n" and "s" are not hex digits
    });

    it('writes dev.token_issued when the dev route issues a token (L4)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/dev/token',
        payload: { user: 'viewer' },
      });
      expect(res.statusCode).toBe(200);
      const found = await rows(`action = 'dev.token_issued' AND target_id = 'viewer'`);
      expect(found.length).toBeGreaterThanOrEqual(1);
      expect(found.at(-1).details).toMatchObject({ authMode: 'dev', userKey: 'viewer' });
      expect(JSON.stringify(found.at(-1).details)).not.toContain(tokens['viewer']);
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
        // L3: an `at` that does not read back as the same instant (31 February), and an id too big for bigint.
        `?cursor=${Buffer.from('{"at":"2026-02-31T00:00:00.000000Z","id":"1","f":"2026-02-01T00:00:00.000Z"}').toString('base64url')}`,
        `?cursor=${Buffer.from('{"at":"2026-02-03T00:00:00.000000Z","id":"9999999999999999999","f":"2026-02-01T00:00:00.000Z"}').toString('base64url')}`,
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
