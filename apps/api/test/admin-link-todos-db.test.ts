import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  adminLinkTodoConfirmResultSchema,
  adminLinkTodoPageSchema,
  adminLinkTodoSchema,
  DEV_USERS,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { AccessChangeListener } from '../src/common/auth/access-change-listener.js';
import { DB } from '../src/common/db/database.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

const NOBODY = '99999999-0000-4000-8000-000000000001';
const NON_ADMINS = ['leadership', 'project_manager', 'site_user', 'viewer'] as const;

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'admin link-todo API on PostgreSQL (S3-02)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let apiDb: Database;
    let app: NestFastifyApplication;
    const tokens: Record<string, string> = {};
    let adminUserId = '';
    let seq = 0;

    const call = (method: 'GET' | 'POST', url: string, user?: string, body?: object) =>
      app.inject({
        method,
        url: `/v1${url}`,
        ...(user ? { headers: { authorization: `Bearer ${tokens[user]}` } } : {}),
        ...(body ? { payload: body } : {}),
      });
    const q = async (text: string, ...args: unknown[]) => (await admin.query(text, args)).rows;
    const waitFor = async (check: () => Promise<boolean>, ms = 4000): Promise<void> => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error('condition not met in time');
    };
    const auditCount = async (): Promise<number> =>
      (
        (await q(`SELECT count(*)::int AS n FROM audit.log WHERE action LIKE 'admin.%'`))[0] as {
          n: number;
        }
      ).n;
    const makeProject = async (name: string, retired = false): Promise<string> =>
      (
        (
          await q(
            `INSERT INTO core.project (name, retired_at) VALUES ($1, $2) RETURNING id`,
            name,
            retired ? new Date() : null,
          )
        )[0] as { id: string }
      ).id;
    /** A worker-style site to-do (suggested project optional). */
    const makeTodo = async (
      opts: {
        name?: string | null;
        suggested?: string | null;
        status?: string;
        entityType?: string;
        externalId?: string;
        reason?: string;
        extra?: object;
      } = {},
    ): Promise<{ id: string; externalId: string }> => {
      seq += 1;
      const externalId = opts.externalId ?? `site-${seq}`;
      const rows = await q(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, suggested_project_id, status)
         VALUES ('datoms', $1, $2, $3::jsonb, $4, $5) RETURNING id`,
        opts.entityType ?? 'site',
        externalId,
        JSON.stringify({
          reason: opts.reason ?? 'name_match',
          siteExternalId: externalId,
          name: opts.name === undefined ? null : opts.name,
          ...(opts.extra ?? {}),
        }),
        opts.suggested ?? null,
        opts.status ?? 'open',
      );
      return { id: (rows[0] as { id: string }).id, externalId };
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
      const moduleRef = await Test.createTestingModule({
        imports: [await createAppModule(config)],
      })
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
      adminUserId = ((await call('GET', '/me', 'admin')).json() as { id: string }).id;
    }, 120_000);
    afterAll(async () => {
      await app?.close();
      await admin?.end();
      await testDb?.drop();
    });

    describe('who may call it', () => {
      const routes: [string, string, object | undefined][] = [
        ['GET', '/admin/link-todo', undefined],
        ['POST', `/admin/link-todo/${NOBODY}/confirm`, undefined],
        ['POST', `/admin/link-todo/${NOBODY}/dismiss`, {}],
      ];
      it.each(routes)('%s %s needs a token (401)', async (method, url, body) => {
        expect((await call(method as 'GET', url, undefined, body)).statusCode).toBe(401);
      });
      it.each(NON_ADMINS.flatMap((u) => routes.map((r) => [u, ...r] as const)))(
        '%s gets 403 on %s %s and nothing changes',
        async (user, method, url, body) => {
          const before = await auditCount();
          const res = await call(method as 'GET', url, user, body);
          expect(res.statusCode).toBe(403);
          expect(res.headers['content-type']).toContain('application/problem+json');
          expect(await auditCount()).toBe(before);
        },
      );

      it('a role without every project cannot hold admin.integrations: the database refuses it, the API drops it (Q115)', async () => {
        const grant = `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('project_manager', 'admin.integrations')`;
        const refused = await admin.query(grant).then(
          () => undefined,
          (e: { code?: string; message?: string }) => e,
        );
        expect(refused?.code).toBe('23514');
        expect(refused?.message).toMatch(/^Q115: /);
        // With the trigger off (a superuser or the owner disabled it), the API's backstop still drops the key.
        await q(
          `ALTER TABLE access.role_permission DISABLE TRIGGER role_permission_admin_wide_chk`,
        );
        try {
          await q(grant);
          // admin.projects.manage (not admin-wide) shows when the access cache has picked the change up.
          await q(
            `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('project_manager', 'admin.projects.manage')`,
          );
          const permissions = async (): Promise<string[]> =>
            (await call('GET', '/me', 'project_manager')).json<{ permissions: string[] }>()
              .permissions;
          await waitFor(async () => (await permissions()).includes('admin.projects.manage'));
          expect(await permissions()).not.toContain('admin.integrations');
          expect((await call('GET', '/admin/link-todo', 'project_manager')).statusCode).toBe(403);
          const todo = await makeTodo({ name: 'Scoped' });
          for (const [url, body] of [
            [`/admin/link-todo/${todo.id}/confirm`, undefined],
            [`/admin/link-todo/${todo.id}/dismiss`, {}],
          ] as const) {
            expect((await call('POST', url, 'project_manager', body)).statusCode).toBe(403);
          }
          expect(
            (
              (await q(`SELECT status FROM integration.link_todo WHERE id = $1`, todo.id))[0] as {
                status: string;
              }
            ).status,
          ).toBe('open');
        } finally {
          await q(
            `DELETE FROM access.role_permission WHERE role_code = 'project_manager'
               AND permission_key IN ('admin.integrations', 'admin.projects.manage')`,
          );
          await q(
            `ALTER TABLE access.role_permission ENABLE ALWAYS TRIGGER role_permission_admin_wide_chk`,
          );
        }
      });
    });

    describe('GET /admin/link-todo', () => {
      it('lists open items oldest first, with filters and paging', async () => {
        await q('TRUNCATE integration.link_todo');
        const p = await makeProject('Listed project');
        const a = await makeTodo({ name: 'Alpha', suggested: p });
        const b = await makeTodo({ name: 'Beta', reason: 'site_not_linked' });
        const c = await makeTodo({ entityType: 'asset', reason: 'no_site', name: 'Crane 1' });
        const d = await makeTodo({ name: 'Gone', status: 'ignored' });

        const all = adminLinkTodoPageSchema.parse(
          (await call('GET', '/admin/link-todo', 'admin')).json(),
        );
        expect(all.items.map((i) => i.id)).toEqual([a.id, b.id, c.id]);
        expect(all.items[0]).toMatchObject({
          entityType: 'site',
          reason: 'name_match',
          name: 'Alpha',
          suggestedProjectId: p,
          suggestedProjectName: 'Listed project',
          status: 'open',
        });
        expect(all.items[1]).toMatchObject({
          suggestedProjectId: null,
          suggestedProjectName: null,
        });

        const filter = async (qs: string) =>
          adminLinkTodoPageSchema
            .parse((await call('GET', `/admin/link-todo?${qs}`, 'admin')).json())
            .items.map((i) => i.id);
        expect(await filter('status=ignored')).toEqual([d.id]);
        expect(await filter('status=all')).toEqual([a.id, b.id, c.id, d.id]);
        expect(await filter('entityType=asset')).toEqual([c.id]);
        expect(await filter('hasSuggestion=true')).toEqual([a.id]);
        expect(await filter('hasSuggestion=false')).toEqual([b.id, c.id]);
        expect(await filter('q=crane')).toEqual([c.id]);
        expect(await filter(`q=${b.externalId}`)).toEqual([b.id]);
        expect(await filter('sourceSystem=nope')).toEqual([]);

        const page1 = adminLinkTodoPageSchema.parse(
          (await call('GET', '/admin/link-todo?limit=2', 'admin')).json(),
        );
        expect(page1.items.map((i) => i.id)).toEqual([a.id, b.id]);
        expect(page1.nextCursor).not.toBeNull();
        const page2 = adminLinkTodoPageSchema.parse(
          (
            await call('GET', `/admin/link-todo?limit=2&cursor=${page1.nextCursor}`, 'admin')
          ).json(),
        );
        expect(page2.items.map((i) => i.id)).toEqual([c.id]);
        expect(page2.nextCursor).toBeNull();
        expect((await call('GET', '/admin/link-todo?cursor=garbage', 'admin')).statusCode).toBe(
          422,
        );
      });
    });

    describe('POST /admin/link-todo/{id}/confirm', () => {
      it('links the site to the suggested project as an admin link, resolves the item and audits both', async () => {
        const p = await makeProject('Confirm me');
        const todo = await makeTodo({ name: ' confirm  ME ', suggested: p });
        const auditBefore = await auditCount();
        const res = await call('POST', `/admin/link-todo/${todo.id}/confirm`, 'admin');
        expect(res.statusCode, res.body).toBe(201);
        const body = adminLinkTodoConfirmResultSchema.parse(res.json());
        expect(body.item).toMatchObject({ id: todo.id, status: 'linked', resolvedBy: adminUserId });
        expect(body.link).toMatchObject({
          projectId: p,
          sourceSystem: 'datoms',
          externalId: todo.externalId,
          linkMethod: 'admin',
          feedsFields: false,
          linkedBy: adminUserId,
          active: true,
        });
        const [row] = (await q(
          `SELECT link_method, feeds_fields, linked_by, source_payload->>'reason' AS reason
             FROM core.project_source WHERE project_id = $1`,
          p,
        )) as { link_method: string; feeds_fields: boolean; linked_by: string; reason: string }[];
        expect(row).toMatchObject({
          link_method: 'admin',
          feeds_fields: false,
          linked_by: adminUserId,
        });
        expect(row?.reason).toBeNull();

        expect(await auditCount()).toBe(auditBefore + 2);
        const linked = await q(
          `SELECT user_id, target_type, target_id, details FROM audit.log
            WHERE action = 'admin.project_changed' AND details->>'change' = 'source_linked' AND target_id = $1`,
          p,
        );
        expect(linked).toHaveLength(1);
        expect((linked[0] as { details: { after: object } }).details.after).toMatchObject({
          confirmedNameSuggestion: true,
          linkMethod: 'admin',
        });
        const resolved = await q(
          `SELECT user_id, details FROM audit.log WHERE action = 'admin.catalogue_changed' AND target_id = $1`,
          todo.id,
        );
        expect(resolved).toHaveLength(1);
        expect(resolved[0]).toMatchObject({ user_id: adminUserId });
        expect(
          (resolved[0] as { details: { kind: string; change: string } }).details,
        ).toMatchObject({ kind: 'link_todo', change: 'resolved' });

        // A second confirm: the item is not open any more.
        expect(
          (await call('POST', `/admin/link-todo/${todo.id}/confirm`, 'admin')).statusCode,
        ).toBe(409);
        expect(await auditCount()).toBe(auditBefore + 2);
      });

      it('a site the source no longer lists can still be confirmed, and the answer says so (Q170, Q124)', async () => {
        const project = await makeProject('Gone Site Project');
        const todo = await makeTodo({
          name: 'Gone Site Project',
          suggested: project,
          extra: { recordRetired: true },
        });
        const res = await call('POST', `/admin/link-todo/${todo.id}/confirm`, 'admin');
        expect(res.statusCode, res.body).toBe(201);
        const { item, link } = adminLinkTodoConfirmResultSchema.parse(res.json());
        expect(item).toMatchObject({ status: 'linked', recordRetired: true });
        expect(link).toMatchObject({ projectId: project, linkMethod: 'admin', retiredAt: null });
      });

      it('keeps only the site id and name of the to-do payload in source_payload (I1)', async () => {
        const p = await makeProject('Payload site');
        const todo = await makeTodo({
          name: 'Payload site',
          suggested: p,
          extra: { candidateProjectIds: [p], internal: 'x' },
        });
        expect(
          (await call('POST', `/admin/link-todo/${todo.id}/confirm`, 'admin')).statusCode,
        ).toBe(201);
        const [row] = (await q(
          `SELECT source_payload FROM core.project_source WHERE project_id = $1`,
          p,
        )) as { source_payload: unknown }[];
        expect(row?.source_payload).toEqual({ externalId: todo.externalId, name: 'Payload site' });
      });

      it('lists candidateProjects with their names next to candidateProjectIds, in the same order', async () => {
        const a = await makeProject('Same name');
        const b = await makeProject('Same name', true); // a retired candidate keeps its name
        const todo = await makeTodo({
          name: 'Same name',
          reason: 'ambiguous_name',
          extra: { candidateProjectIds: [b, NOBODY, a] },
        });
        const page = adminLinkTodoPageSchema.parse(
          (await call('GET', `/admin/link-todo?q=${todo.externalId}`, 'admin')).json(),
        );
        const item = page.items.find((i) => i.id === todo.id);
        expect(item?.candidateProjectIds).toEqual([b, NOBODY, a]);
        // An id that names no project is left out of candidateProjects.
        // `retired` tells the retired candidate apart (L6).
        expect(item?.candidateProjects).toEqual([
          { id: b, name: 'Same name', retired: true },
          { id: a, name: 'Same name', retired: false },
        ]);
        // The item returned by dismiss carries them too; an item without candidates has an empty list.
        const dismissed = await call('POST', `/admin/link-todo/${todo.id}/dismiss`, 'admin', {});
        expect(adminLinkTodoSchema.parse(dismissed.json()).candidateProjects).toHaveLength(2);
        const plain = await makeTodo({ name: 'No candidates' });
        const res = await call('POST', `/admin/link-todo/${plain.id}/dismiss`, 'admin', {});
        expect(adminLinkTodoSchema.parse(res.json()).candidateProjects).toEqual([]);
      });

      it('resolves suggestedProjectName through the same scoped read as the candidates (L6)', async () => {
        const p = await makeProject('Suggested by name');
        const todo = await makeTodo({
          name: 'Suggested by name',
          suggested: p,
          extra: { candidateProjectIds: [p] },
        });
        const item = adminLinkTodoPageSchema
          .parse((await call('GET', `/admin/link-todo?q=${todo.externalId}`, 'admin')).json())
          .items.find((i) => i.id === todo.id);
        expect(item).toMatchObject({
          suggestedProjectId: p,
          suggestedProjectName: 'Suggested by name',
          candidateProjects: [{ id: p, name: 'Suggested by name', retired: false }],
        });
        // The item returned by dismiss names the suggestion the same way.
        const dismissed = await call('POST', `/admin/link-todo/${todo.id}/dismiss`, 'admin', {});
        expect(adminLinkTodoSchema.parse(dismissed.json()).suggestedProjectName).toBe(
          'Suggested by name',
        );
      });

      it('a confirm and a dismiss wait for the worker lock (the advisory lock of match-or-create) (L1, L5)', async () => {
        const p = await makeProject('Locked site');
        const a = await makeTodo({ name: 'Locked site', suggested: p });
        const b = await makeTodo({ name: 'Locked dismiss' });
        const holder = new pg.Client({ connectionString: testDb.adminUrl });
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query(
            `SELECT pg_advisory_xact_lock(hashtextextended('nexus.admin_projects.identity', 0))`,
          );
          let done = 0;
          const confirming = call('POST', `/admin/link-todo/${a.id}/confirm`, 'admin').then((r) => {
            done++;
            return r;
          });
          const dismissing = call('POST', `/admin/link-todo/${b.id}/dismiss`, 'admin', {}).then(
            (r) => {
              done++;
              return r;
            },
          );
          await new Promise((r) => setTimeout(r, 700));
          expect(done).toBe(0);
          await holder.query('COMMIT');
          expect((await confirming).statusCode).toBe(201);
          expect((await dismissing).statusCode).toBe(200);
        } finally {
          await holder.end();
        }
      });

      it('404 for an unknown item; 422 for an item that is not a site', async () => {
        expect((await call('POST', `/admin/link-todo/${NOBODY}/confirm`, 'admin')).statusCode).toBe(
          404,
        );
        const asset = await makeTodo({ entityType: 'asset', reason: 'no_site' });
        const before = await auditCount();
        const res = await call('POST', `/admin/link-todo/${asset.id}/confirm`, 'admin');
        expect(res.statusCode).toBe(422);
        // The 422 detail stays the fixed text; the code says which case it is.
        expect(res.json()).toMatchObject({
          code: 'link_todo_not_site',
          detail: 'Unprocessable Entity.',
        });
        expect(await auditCount()).toBe(before);
      });

      it('409 without a suggestion or when the item is not open; nothing changes', async () => {
        const none = await makeTodo({ name: 'No suggestion', reason: 'site_not_linked' });
        const p = await makeProject('Already ignored target');
        const ignored = await makeTodo({
          name: 'Already ignored target',
          suggested: p,
          status: 'ignored',
        });
        const before = await auditCount();
        for (const [t, code] of [
          [none, 'link_todo_no_suggestion'],
          [ignored, 'link_todo_not_open'],
        ] as const) {
          const res = await call('POST', `/admin/link-todo/${t.id}/confirm`, 'admin');
          expect(res.statusCode).toBe(409);
          expect(res.json()).toMatchObject({ status: 409, title: 'Conflict', code });
        }
        expect(await auditCount()).toBe(before);
        expect(
          (
            await q(`SELECT count(*)::int AS n FROM core.project_source WHERE project_id = $1`, p)
          )[0],
        ).toMatchObject({ n: 0 });
      });

      it('409 when the suggestion is no longer the single usable exact-name match', async () => {
        const before = await auditCount();
        const confirm = async (id: string) => {
          const res = await call('POST', `/admin/link-todo/${id}/confirm`, 'admin');
          return `${res.statusCode} ${res.json<{ code?: string }>().code}`;
        };

        // The project was retired since.
        const retired = await makeProject('Retired later');
        const t1 = await makeTodo({ name: 'Retired later', suggested: retired });
        await q(`UPDATE core.project SET retired_at = now() WHERE id = $1`, retired);
        expect(await confirm(t1.id)).toBe('409 project_retired');

        // A second project of the same name appeared (the worker would call it ambiguous now).
        const first = await makeProject('Twin site');
        const t2 = await makeTodo({ name: 'Twin site', suggested: first });
        await makeProject('twin  SITE');
        expect(await confirm(t2.id)).toBe('409 link_todo_suggestion_stale');

        // The project was renamed.
        const renamed = await makeProject('Before rename');
        const t3 = await makeTodo({ name: 'Before rename', suggested: renamed });
        await q(`UPDATE core.project SET name = 'After rename' WHERE id = $1`, renamed);
        expect(await confirm(t3.id)).toBe('409 link_todo_suggestion_stale');

        // The project already has a link from this source (another DATOMS site).
        const blocked = await makeProject('Blocked site');
        await q(
          `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
           VALUES ($1, 'datoms', 'other-site', 'created')`,
          blocked,
        );
        const t4 = await makeTodo({ name: 'Blocked site', suggested: blocked });
        expect(await confirm(t4.id)).toBe('409 link_todo_suggestion_stale');

        // The site id was linked meanwhile (to another project).
        const target = await makeProject('Linked meanwhile');
        const other = await makeProject('Some other project');
        const t5 = await makeTodo({ name: 'Linked meanwhile', suggested: target });
        await q(
          `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
           VALUES ($1, 'datoms', $2, 'created')`,
          other,
          t5.externalId,
        );
        expect(await confirm(t5.id)).toBe('409 source_already_linked');

        expect(await auditCount()).toBe(before);
        const open = await q(
          `SELECT count(*)::int AS n FROM integration.link_todo WHERE id = ANY($1) AND status = 'open'`,
          [t1.id, t2.id, t3.id, t4.id, t5.id],
        );
        expect(open[0]).toMatchObject({ n: 5 });
      });
    });

    describe('POST /admin/link-todo/{id}/dismiss', () => {
      it('ignores an open item and audits it; a second dismiss is a no-op', async () => {
        const todo = await makeTodo({ name: 'Dismiss me', reason: 'site_not_linked' });
        const before = await auditCount();
        const res = await call('POST', `/admin/link-todo/${todo.id}/dismiss`, 'admin', {
          reason: 'test rig',
        });
        expect(res.statusCode, res.body).toBe(200);
        expect(adminLinkTodoSchema.parse(res.json())).toMatchObject({
          id: todo.id,
          status: 'ignored',
          resolvedBy: adminUserId,
        });
        expect(await auditCount()).toBe(before + 1);
        const [log] = (await q(
          `SELECT user_id, details FROM audit.log WHERE action = 'admin.catalogue_changed' AND target_id = $1`,
          todo.id,
        )) as {
          user_id: string;
          details: { kind: string; change: string; after: { reason: string } };
        }[];
        expect(log?.user_id).toBe(adminUserId);
        expect(log?.details).toMatchObject({ kind: 'link_todo', change: 'ignored' });
        expect(log?.details.after.reason).toBe('test rig');

        expect(
          (await call('POST', `/admin/link-todo/${todo.id}/dismiss`, 'admin', {})).statusCode,
        ).toBe(200);
        expect(await auditCount()).toBe(before + 1);
      });

      it('404 for an unknown item and 409 for a linked one', async () => {
        expect(
          (await call('POST', `/admin/link-todo/${NOBODY}/dismiss`, 'admin', {})).statusCode,
        ).toBe(404);
        const linked = await makeTodo({ name: 'Linked', status: 'linked' });
        const res = await call('POST', `/admin/link-todo/${linked.id}/dismiss`, 'admin', {});
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({
          code: 'link_todo_already_linked',
          detail: 'The item is already linked.',
        });
      });
    });

    it('a disabled source system is 422 source_system_unavailable on confirm', async () => {
      const p = await makeProject('Disabled source site');
      const todo = await makeTodo({ name: 'Disabled source site', suggested: p });
      await q(`UPDATE core.source_system SET enabled = false WHERE code = 'datoms'`);
      try {
        const res = await call('POST', `/admin/link-todo/${todo.id}/confirm`, 'admin');
        expect(res.statusCode).toBe(422);
        expect(res.json()).toMatchObject({ code: 'source_system_unavailable' });
      } finally {
        await q(`UPDATE core.source_system SET enabled = true WHERE code = 'datoms'`);
      }
    });
  },
);
