import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  adminSourceSitePageSchema,
  adminSourceSiteSchema,
  DEV_USERS,
  problemDetailsSchema,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { DB } from '../src/common/db/database.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';

/**
 * D21-06j: POST /v1/admin/source-sites/{id}/retire (Q123, docs/10, docs/07 section 6) and `retirable` in the list. The API
 * runs as nexus_api, so the grants and the trigger of migration 0023 are exercised. The worker's rows (site records, links,
 * catalogue runs) are seeded; what the next catalogue run makes of a retired site is tested in
 * apps/worker/test/d21-06f-site-linking-db.test.ts. A caller with the permission but not every project:
 * source-sites-guards.test.ts. Busy data: admin-busy-db.test.ts.
 */
const SAMPLE = '00000000-0000-4000-8000-00000000e001';
const NOBODY = '99999999-0000-4000-8000-000000000001';

describe.skipIf(testDatabaseAdminUrl === undefined)('retire a source site (D21-06j)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let apiDb: Database;
  let app: NestFastifyApplication;
  const tokens: Record<string, string> = {};
  let seq = 0;

  const q = async <T = Record<string, unknown>>(text: string, ...args: unknown[]): Promise<T[]> =>
    (await admin.query(text, args)).rows as T[];
  const retire = (id: string, body: object | undefined = {}, user: string | undefined = 'admin') =>
    app.inject({
      method: 'POST',
      url: `/v1/admin/source-sites/${id}/retire`,
      headers: user ? { authorization: `Bearer ${tokens[user]}` } : {},
      payload: body,
    });
  const list = async (query = '') =>
    adminSourceSitePageSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/admin/source-sites${query}`,
          headers: { authorization: `Bearer ${tokens['admin']}` },
        })
      ).json(),
    ).items;

  /** A site last listed `hoursAgo` hours ago, linked to sample project 1 when `linked`. */
  const site = async (
    hoursAgo: number,
    o: { linked?: boolean; retired?: boolean; todo?: string } = {},
  ): Promise<{ id: string; externalId: string }> => {
    const externalId = `rs-${(seq += 1)}`;
    const [row] = await q<{ id: string }>(
      `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at, retired_at)
       VALUES ('datoms', $1, $1, now() - interval '30 days', now() - make_interval(hours => $2::int),
               CASE WHEN $3 THEN now() - interval '1 hour' END) RETURNING id`,
      externalId,
      hoursAgo,
      o.retired === true,
    );
    if (o.linked) {
      await q(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         VALUES ($1, 'datoms', $2, 'auto_name')`,
        SAMPLE,
        externalId,
      );
    }
    if (o.todo) {
      await q(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, status)
         VALUES ('datoms', 'site', $1, '{"reason":"site_not_linked"}'::jsonb, $2)`,
        externalId,
        o.todo,
      );
    }
    return { id: row!.id, externalId };
  };
  /** A finished catalogue run that started `hoursAgo` hours ago. */
  const run = (hoursAgo: number, sites: object, status = 'partial', source = 'datoms') =>
    q(
      `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status, details)
       VALUES ($1, 'catalogue_sync', now() - make_interval(hours => $2::int), now(), $3, $4::jsonb)`,
      source,
      hoursAgo,
      status,
      JSON.stringify({ sites }),
    );
  const COMPLETE = { complete: true, listed: 3 };
  const stored = async (s: { id: string; externalId: string }) =>
    (
      await q<{ site: Date | null; link: Date | null; project: Date | null }>(
        `SELECT s.retired_at AS site, l.retired_at AS link, p.retired_at AS project
           FROM core.source_site s
           LEFT JOIN core.project_source l ON l.external_id = s.external_id
           LEFT JOIN core.project p ON p.id = l.project_id
          WHERE s.id = $1`,
        s.id,
      )
    )[0]!;
  const audits = (id: string) =>
    q<{ action: string; target_type: string; user_id: string; details: Record<string, unknown> }>(
      `SELECT action, target_type, user_id, details FROM audit.log WHERE target_id = $1`,
      id,
    );
  const expectRefused = async (s: { id: string; externalId: string }) => {
    const res = await retire(s.id);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(problemDetailsSchema.parse(res.json())).toMatchObject({ status: 409 });
    expect(res.json()).toMatchObject({ code: 'source_site_not_missing' });
    expect((await stored(s)).site).toBeNull();
    expect(await audits(s.id)).toEqual([]);
    expect((await list(`?q=${s.externalId}`))[0]!.retirable).toBe(false);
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
  beforeEach(async () => {
    await q(`TRUNCATE integration.sync_run`);
    await q(`UPDATE core.setting SET value = '2' WHERE key = 'catalogue.retire_after_misses'`);
    // Two complete site lists on record: a site last listed more than 2 hours ago is missing.
    await run(2, COMPLETE);
    await run(1, COMPLETE);
  });

  describe('who may call it', () => {
    it('needs a token (401)', async () => {
      const s = await site(5);
      const res = await app.inject({
        method: 'POST',
        url: `/v1/admin/source-sites/${s.id}/retire`,
        payload: {},
      });
      expect(res.statusCode).toBe(401);
    });

    it.each(['leadership', 'project_manager', 'site_user', 'viewer'])(
      '%s gets 403, for an unknown id too, and nothing changes',
      async (user) => {
        const s = await site(5);
        expect((await retire(s.id, {}, user)).statusCode).toBe(403);
        expect((await retire(NOBODY, {}, user)).statusCode).toBe(403);
        expect((await stored(s)).site).toBeNull();
      },
    );
  });

  describe('input', () => {
    it('404 for an unknown site, 422 for an id that is no uuid', async () => {
      expect((await retire(NOBODY)).statusCode).toBe(404);
      expect((await retire('4127')).statusCode).toBe(422);
    });

    it.each([
      ['an unknown field', { reason: 'x', force: true }],
      ['a reason that is too long', { reason: 'x'.repeat(501) }],
      ['a reason that is no text', { reason: 7 }],
      ['a list', []],
      ['a misspelt expected project', { expectedProject: null }],
      ['an expected project that is no uuid', { expectedProjectId: 'p-1' }],
    ])('422 for %s', async (_label, body) => {
      const s = await site(5);
      expect((await retire(s.id, body)).statusCode).toBe(422);
      expect((await stored(s)).site).toBeNull();
    });

    it('cleans the reason like the unlink reason', async () => {
      const s = await site(5);
      expect((await retire(s.id, { reason: '  replaced  ' })).statusCode).toBe(200);
      expect((await audits(s.id))[0]!.details['after']).toMatchObject({ reason: 'replaced' });
    });
  });

  describe('a missing site', () => {
    it('retires the record and its link, not the project; answers the list item; one audit row', async () => {
      const s = await site(5, { linked: true, todo: 'linked' });
      const other = await site(5, { linked: true });
      const before = (await list(`?q=${s.externalId}`))[0]!;
      expect(before).toMatchObject({ id: s.id, retiredAt: null, retirable: true });

      const res = await retire(s.id, { reason: 'DATOMS replaced the id' });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const item = adminSourceSiteSchema.parse(res.json());
      expect(item).toEqual({
        ...before,
        retirable: false,
        retiredAt: expect.any(String),
        link: { ...before.link, retiredAt: expect.any(String) },
      });
      expect(Math.abs(Date.parse(item.retiredAt!) - Date.now())).toBeLessThan(60_000);
      expect((await list(`?status=retired&q=${s.externalId}`))[0]).toEqual(item);

      expect(await stored(s)).toEqual({
        site: expect.any(Date),
        link: expect.any(Date),
        project: null,
      });
      // The to-do item is the next catalogue run's, as after the worker's own retirement.
      expect(
        await q(
          `SELECT status, payload FROM integration.link_todo WHERE external_id = $1`,
          s.externalId,
        ),
      ).toEqual([{ status: 'linked', payload: { reason: 'site_not_linked' } }]);
      expect((await stored(other)).site).toBeNull();
      expect((await stored(other)).link).toBeNull();

      const [me] = await q<{ user_id: string }>(
        `SELECT user_id FROM audit.log WHERE action = 'auth.sign_in' AND user_id IN
           (SELECT id FROM access.app_user WHERE entra_oid = $1) LIMIT 1`,
        DEV_USERS.find((u) => u.key === 'admin')!.oid,
      );
      const [link] = await q<{ id: string }>(
        `SELECT id FROM core.project_source WHERE external_id = $1`,
        s.externalId,
      );
      const rows = await audits(s.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: 'admin.catalogue_changed',
        target_type: 'source_site',
        user_id: me!.user_id,
        details: {
          kind: 'source_site',
          change: 'retired',
          projectId: SAMPLE,
          before: { retired: false, lastSeenAt: new Date(before.lastSeenAt).toISOString() },
          after: {
            retired: true,
            sourceSystem: 'datoms',
            externalId: s.externalId,
            retiredLinkId: link!.id,
            reason: 'DATOMS replaced the id',
          },
        },
      });
    });

    it('works for a site without a link: no project in the audit row', async () => {
      const s = await site(5);
      const res = await retire(s.id);
      expect(res.json()).toMatchObject({ link: null, retiredAt: expect.any(String) });
      const [row] = await audits(s.id);
      expect(row!.details).not.toHaveProperty('projectId');
      expect(row!.details['after']).toMatchObject({ retiredLinkId: null, reason: null });
    });

    it('an unlinked link stays as it is', async () => {
      const s = await site(5, { linked: true });
      await q(
        `UPDATE core.project_source SET unlinked_at = now() WHERE external_id = $1`,
        s.externalId,
      );
      expect((await retire(s.id)).statusCode).toBe(200);
      expect(await stored(s)).toMatchObject({ site: expect.any(Date), link: null });
    });

    it('two at once: both answer the retired site, one change and one audit row', async () => {
      const s = await site(5, { linked: true });
      const [a, b] = await Promise.all([retire(s.id), retire(s.id)]);
      expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
      expect(a.json()).toEqual(b.json());
      expect(await audits(s.id)).toHaveLength(1);
    });

    it('a site that is already retired is answered as it is: nothing is written or audited', async () => {
      const s = await site(5, { linked: true, retired: true });
      const before = await stored(s);
      const res = await retire(s.id);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: s.id, retirable: false });
      expect(await stored(s)).toEqual(before);
      expect(await audits(s.id)).toEqual([]);
    });
  });

  describe('the link the caller was shown: expectedProjectId (Q330)', () => {
    const OTHER = '00000000-0000-4000-8000-00000000e002';
    const links = (externalId: string) =>
      q(`SELECT * FROM core.project_source WHERE external_id = $1 ORDER BY id`, externalId);
    /** What the confirm shows: the link of the list item. */
    const shown = async (s: { externalId: string }) =>
      (await list(`?status=all&q=${s.externalId}`))[0]!.link?.projectId ?? null;
    const expectChanged = async (
      s: { id: string; externalId: string },
      expectedProjectId: string | null,
    ) => {
      const before = [await stored(s), await links(s.externalId)];
      const res = await retire(s.id, { reason: 'never stored', expectedProjectId });
      expect(res.statusCode, res.body).toBe(409);
      expect(problemDetailsSchema.safeParse(res.json()).success).toBe(true);
      const body = res.json<Record<string, unknown>>();
      expect(body).toMatchObject({ status: 409, code: 'source_site_project_changed' });
      expect([await stored(s), await links(s.externalId)]).toEqual(before);
      expect(before[0]).toMatchObject({ site: null });
      expect(await audits(s.id)).toEqual([]);
      return { ...body, correlationId: null, instance: null };
    };

    it('the project as shown, also in capitals, or null for a site without a link: retired', async () => {
      const linked = await site(5, { linked: true });
      const expected = (await shown(linked))!;
      expect(expected).toBe(SAMPLE);
      const res = await retire(linked.id, { expectedProjectId: expected.toUpperCase() });
      expect(res.statusCode, res.body).toBe(200);
      const loose = await site(5);
      expect(await shown(loose)).toBeNull();
      expect((await retire(loose.id, { expectedProjectId: null })).statusCode).toBe(200);
    });

    it('another project, or a link where none was shown: 409; the same for an unknown project', async () => {
      const s = await site(5, { linked: true });
      await expectChanged(s, null);
      expect(await expectChanged(s, OTHER)).toEqual(await expectChanged(s, NOBODY));
      await expectChanged(await site(5), SAMPLE);
    });

    it('a retired link still holds the site id: it counts, as in the list', async () => {
      const s = await site(5, { linked: true });
      await q(
        `UPDATE core.project_source SET retired_at = now() - interval '2 days' WHERE external_id = $1`,
        s.externalId,
      );
      expect(await shown(s)).toBe(SAMPLE);
      await expectChanged(s, null);
      await expectChanged(s, OTHER);
      expect((await retire(s.id, { expectedProjectId: SAMPLE })).statusCode).toBe(200);
    });

    it('an unlinked link does not count, as in the list', async () => {
      const s = await site(5, { linked: true });
      await q(
        `UPDATE core.project_source SET unlinked_at = now() WHERE external_id = $1`,
        s.externalId,
      );
      expect(await shown(s)).toBeNull();
      await expectChanged(s, SAMPLE);
      expect((await retire(s.id, { expectedProjectId: null })).statusCode).toBe(200);
    });

    it('a site that is already retired keeps its 200; one that is not missing keeps its own 409', async () => {
      const gone = await site(5, { linked: true, retired: true });
      expect((await retire(gone.id, { expectedProjectId: OTHER })).statusCode).toBe(200);
      expect(await audits(gone.id)).toEqual([]);
      const res = await retire((await site(0)).id, { expectedProjectId: OTHER });
      expect(res.json()).toMatchObject({ status: 409, code: 'source_site_not_missing' });
    });

    it('a link made while the call waits for the lock is seen', async () => {
      const s = await site(5);
      await q('BEGIN');
      let waiting: ReturnType<typeof retire>;
      try {
        await q(
          `SELECT pg_advisory_xact_lock(hashtextextended('nexus.admin_projects.identity', 0))`,
        );
        waiting = retire(s.id, { expectedProjectId: null });
        void waiting.then(() => {});
        await expect
          .poll(() => q(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`))
          .toHaveLength(1);
        await q(
          `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
           VALUES ($1, 'datoms', $2, 'auto_name')`,
          SAMPLE,
          s.externalId,
        );
      } finally {
        await q('COMMIT');
      }
      const res = await waiting;
      expect(res.json()).toMatchObject({ status: 409, code: 'source_site_project_changed' });
      expect(await stored(s)).toEqual({ site: null, link: null, project: null });
    });
  });

  describe('the filter status=missing (Q300)', () => {
    /** Every page of the list, `limit` at a time. */
    const pages = async (query: string, limit: number) => {
      const out: ReturnType<typeof adminSourceSitePageSchema.parse>[] = [];
      let cursor: string | null = null;
      do {
        const res = await app.inject({
          method: 'GET',
          url: `/v1/admin/source-sites?limit=${limit}${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          headers: { authorization: `Bearer ${tokens['admin']}` },
        });
        expect(res.statusCode, res.body).toBe(200);
        const page = adminSourceSitePageSchema.parse(res.json());
        out.push(page);
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    };
    const all = async (query: string, limit = 50) =>
      (await pages(query, limit)).flatMap((page) => page.items);

    beforeEach(async () => {
      await q(`TRUNCATE core.source_site CASCADE`);
    });
    /** Missing, listed and retired sites between each other in the name order; one missing site without a name. */
    const mixed = async () => {
      const missing: string[] = [];
      for (let n = 0; n < 4; n += 1) {
        missing.push((await site(5, { linked: n % 2 === 0 })).id);
        await site(0, { linked: n === 1 });
        await site(5, { retired: true });
      }
      const nameless = await site(9);
      await q(`UPDATE core.source_site SET name = NULL WHERE id = $1`, nameless.id);
      return [...missing, nameless.id];
    };

    it('gives exactly the items whose retirable is true, in the same order', async () => {
      const missing = await mixed();
      const items = await all('&status=all');
      expect(items).toHaveLength(13);
      const found = await all('&status=missing');
      expect(found).toEqual(items.filter((item) => item.retirable));
      expect(found.map((item) => item.id).sort()).toEqual([...missing].sort());
    });

    it.each([1, 2, 5])('pages of %i: full pages, nothing twice or left out', async (limit) => {
      await mixed();
      const got = await pages('&status=missing', limit);
      expect(got.map((page) => page.items.length)).toEqual(
        { 1: [1, 1, 1, 1, 1], 2: [2, 2, 1], 5: [5] }[limit],
      );
      expect(got.flatMap((page) => page.items)).toEqual(await all('&status=missing'));
    });

    it('combines with q and linked', async () => {
      const here = await site(5, { linked: true });
      await site(5);
      const listed = await site(0, { linked: true });
      const ids = async (query: string) => (await all(query)).map((item) => item.id);
      expect(await ids(`&status=missing&q=${here.externalId.toUpperCase()}`)).toEqual([here.id]);
      expect(await ids(`&status=missing&q=${listed.externalId}`)).toEqual([]);
      expect(await ids('&status=missing&linked=true')).toEqual([here.id]);
      expect(await ids('&status=missing&linked=false')).toHaveLength(1);
    });

    it('nothing while the rule knows no complete list, the newest is too old, or the setting is invalid', async () => {
      await mixed();
      await q(`UPDATE core.setting SET value = '0' WHERE key = 'catalogue.retire_after_misses'`);
      expect(await all('&status=missing')).toEqual([]);
      await q(`UPDATE core.setting SET value = '2' WHERE key = 'catalogue.retire_after_misses'`);
      expect(await all('&status=missing')).toHaveLength(5);
      await q(`TRUNCATE integration.sync_run`);
      expect(await all('&status=missing')).toEqual([]);
      // Two lists, but the newest is older than 24 hours.
      await run(30, COMPLETE);
      await run(26, COMPLETE);
      await q(`UPDATE core.source_site SET last_seen_at = now() - interval '9 days'`);
      expect(await all('&status=missing')).toEqual([]);
      expect(await all('&status=all')).toHaveLength(13);
    });

    it('a retired site leaves it', async () => {
      const s = await site(5);
      const other = await site(5);
      expect((await retire(s.id)).statusCode).toBe(200);
      expect((await all('&status=missing')).map((item) => item.id)).toEqual([other.id]);
      expect((await all('&status=retired')).map((item) => item.id)).toEqual([s.id]);
    });

    it('an unknown status is refused (422); a role without the permission gets 403', async () => {
      const get = (status: string, user: string) =>
        app.inject({
          method: 'GET',
          url: `/v1/admin/source-sites?status=${status}`,
          headers: { authorization: `Bearer ${tokens[user]}` },
        });
      expect((await get('gone', 'admin')).statusCode).toBe(422);
      expect((await get('missing', 'leadership')).statusCode).toBe(403);
    });
  });

  describe('not missing (409 source_site_not_missing), by the rule of the worker', () => {
    it('listed in the last complete list', async () => {
      await expectRefused(await site(0, { linked: true }));
    });

    it('missing from one list only (catalogue.retire_after_misses = 2); missing once the setting is 1', async () => {
      const s = await site(2);
      await q(
        `UPDATE core.source_site SET last_seen_at = now() - interval '90 minutes' WHERE id = $1`,
        s.id,
      );
      await expectRefused(s);
      await q(`UPDATE core.setting SET value = '1' WHERE key = 'catalogue.retire_after_misses'`);
      expect((await list(`?q=${s.externalId}`))[0]!.retirable).toBe(true);
      expect((await retire(s.id)).statusCode).toBe(200);
    });

    it("an incomplete, an empty, a failed and another source's run are no miss", async () => {
      await q(`TRUNCATE integration.sync_run`);
      await run(4, COMPLETE);
      await run(3, { complete: false, listed: 2 });
      await run(2, { complete: true, listed: 0 });
      await run(1, COMPLETE, 'failed');
      await run(1, COMPLETE, 'ok', 'sample');
      const s = await site(5);
      await expectRefused(s);
      await run(0, COMPLETE);
      expect((await retire(s.id)).statusCode).toBe(200);
    });

    it('only while the site list is read: the newest counted list is at most 24 hours old (L3)', async () => {
      const s = await site(100);
      const lists = async (...newestMinutesAgo: number[]) => {
        await q(`TRUNCATE integration.sync_run`);
        await run(50, COMPLETE);
        for (const minutes of newestMinutesAgo) {
          await run(0, COMPLETE);
          await q(
            `UPDATE integration.sync_run SET started_at = now() - make_interval(mins => $1::int)
              WHERE id = (SELECT max(id) FROM integration.sync_run)`,
            minutes,
          );
        }
      };
      await lists(24 * 60 + 2);
      // A run that could not read the list does not make the old ones count again.
      await run(0, { state: 'forbidden', complete: false, listed: 0 });
      await expectRefused(s);
      // A longer wait before a project retires does not allow an older list.
      await q(
        `INSERT INTO core.setting (key, value) VALUES ('catalogue.retire_project_after_hours', '720')`,
      );
      await expectRefused(s);
      await q(`DELETE FROM core.setting WHERE key = 'catalogue.retire_project_after_hours'`);

      await lists(24 * 60 - 2);
      expect((await list(`?q=${s.externalId}`))[0]!.retirable).toBe(true);
      expect((await retire(s.id)).statusCode).toBe(200);
    });

    it('no run on record, or an invalid setting: nothing is missing', async () => {
      const s = await site(5);
      await q(`UPDATE core.setting SET value = '0' WHERE key = 'catalogue.retire_after_misses'`);
      await expectRefused(s);
      await q(`UPDATE core.setting SET value = '2' WHERE key = 'catalogue.retire_after_misses'`);
      await q(`TRUNCATE integration.sync_run`);
      await expectRefused(s);
    });
  });
});
