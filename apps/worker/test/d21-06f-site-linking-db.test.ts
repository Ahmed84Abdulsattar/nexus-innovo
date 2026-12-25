import {
  runCatalogueSync,
  type SourceAsset,
  type SourceSite,
  type SourceSiteCatalogue,
} from '@nexus/connectors-core';
import { createDatabase, loadSiteRetireBaseline, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  DEFAULT_LINKING_SETTINGS,
  syncRunDetailsSchema,
  type CatalogueWarning,
  type LinkingSettings,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';
import { IDENTITY_LOCK_NAME } from '../src/linking/site-linker.js';

/**
 * D21-06f on PostgreSQL, writing as the nexus_worker role (grants and the 0020 owner trigger are tested too): every
 * listed site goes through the linking rules, created projects get type and position, source-owned fields are fed on
 * change, links and projects retire per ADR 0012 section 5, and Q102 (a retired site record keeps its link retired).
 * Admin writes run as nexus_api. In-memory connectors only; DATOMS_LIVE is never set.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'D21-06f site linking on PostgreSQL',
  { timeout: 120_000 },
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let adminPool: pg.Pool;
    let db: Database;
    let repo: KyselyCatalogueRepository;
    let clock = 0;

    const CREATE: Partial<LinkingSettings> = { createProjectsForNewSites: true };
    const PLANT = { siteTypeId: '12', siteTypeName: 'Plant', latitude: 25.1, longitude: 55.2 };

    const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
      (await admin.query<T>(text, values)).rows;

    const site = (id: string, over: Partial<SourceSite> = {}): SourceSite => ({
      externalId: id,
      name: `Site ${id}`,
      ...over,
    });
    const complete = (...sites: (string | SourceSite)[]): SourceSiteCatalogue => ({
      sites: sites.map((s) => (typeof s === 'string' ? site(s) : s)),
      total: sites.length,
      complete: true,
      invalidRows: 0,
      capped: false,
    });
    const incomplete = (...sites: (string | SourceSite)[]): SourceSiteCatalogue => ({
      ...complete(...sites),
      total: sites.length + 1,
      complete: false,
    });
    const forbidden = (): Error =>
      Object.assign(new Error('HTTP 403'), { kind: 'auth', authScope: 'endpoint', status: 403 });
    const asset = (id: string, siteId?: string, siteName = `Site ${siteId}`): SourceAsset => ({
      externalId: id,
      name: `Asset ${id}`,
      sourceTypeName: 'DG Set',
      // The client always gives both: the site the linking uses and the one stored on the asset.
      ...(siteId
        ? {
            sourceSite: { externalId: siteId, name: siteName },
            reportedSite: { externalId: siteId, name: siteName },
          }
        : {}),
    });

    /** One sync, an hour after the last. `sites` undefined: a connector without a site list. */
    async function sync(
      sites: SourceSiteCatalogue | Error | undefined,
      opts: {
        assets?: SourceAsset[];
        linking?: Partial<LinkingSettings>;
        repo?: KyselyCatalogueRepository;
      } = {},
    ) {
      const warnings: CatalogueWarning[] = [];
      const assets = opts.assets ?? [asset('f-a1')];
      clock += 60 * 60_000;
      let tick = 0;
      const { details } = await runCatalogueSync({
        connector: {
          sourceSystem: 'datoms',
          listAssets: () => Promise.resolve({ assets, total: assets.length, complete: true }),
          ...(sites === undefined
            ? {}
            : {
                listSites: () =>
                  sites instanceof Error ? Promise.reject(sites) : Promise.resolve(sites),
              }),
        },
        repo: opts.repo ?? repo,
        settings: {
          ...(await loadCatalogueSettings(db)).retire,
          linking: { ...DEFAULT_LINKING_SETTINGS, ...opts.linking },
        },
        onWarning: (w) => warnings.push(w),
        now: () => new Date(clock + 1_000 * tick++),
      });
      expect(syncRunDetailsSchema.parse(details)).toEqual(details);
      return { details, linking: details.linking!, warnings };
    }

    interface ProjectRow {
      id: string;
      name: string;
      type: string | null;
      lat: number | null;
      lng: number | null;
      lo: string;
      ty: string;
      retired: boolean;
      updated_at: Date;
    }
    const PROJECT = `SELECT p.id, p.name, p.project_type AS type, p.latitude::float8 AS lat, p.longitude::float8 AS lng,
                            p.location_origin AS lo, p.type_origin AS ty, p.retired_at IS NOT NULL AS retired, p.updated_at
                       FROM core.project p`;
    const projectOf = async (siteId: string): Promise<ProjectRow> =>
      (
        await q<ProjectRow>(
          `${PROJECT} JOIN core.project_source s ON s.project_id = p.id
            WHERE s.external_id = $1 ORDER BY s.linked_at LIMIT 1`,
          [siteId],
        )
      )[0]!;
    const retiredProjects = async () =>
      (await q(`SELECT 1 FROM core.project WHERE retired_at IS NOT NULL`)).length;
    const makeProject = async (name: string) =>
      (
        await q<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [name])
      )[0]!.id;
    const linksOf = (siteId: string) =>
      q<{
        project_id: string;
        link_method: string;
        feeds_fields: boolean;
        retired: boolean;
        unlinked: boolean;
        source_payload: Record<string, unknown> | null;
      }>(
        `SELECT project_id, link_method, feeds_fields, retired_at IS NOT NULL AS retired,
                unlinked_at IS NOT NULL AS unlinked, source_payload
           FROM core.project_source WHERE external_id = $1 ORDER BY linked_at, unlinked_at NULLS LAST`,
        [siteId],
      );
    const todosOf = (siteId: string) =>
      q<{
        status: string;
        payload: Record<string, unknown>;
        suggested_project_id: string | null;
        resolved_at: Date | null;
      }>(
        `SELECT status, payload, suggested_project_id, resolved_at FROM integration.link_todo
          WHERE entity_type = 'site' AND external_id = $1`,
        [siteId],
      );
    const recordRetired = async (siteId: string) =>
      (
        await q<{ retired: boolean }>(
          `SELECT retired_at IS NOT NULL AS retired FROM core.source_site WHERE external_id = $1`,
          [siteId],
        )
      )[0]?.retired;

    const adminUserId = async (): Promise<string> =>
      (
        await q<{ id: string }>(
          `INSERT INTO access.app_user (entra_oid, tenant_id, email, display_name)
           VALUES (gen_random_uuid(), gen_random_uuid(), 'd21-06f@example.test', 'D21-06f admin') RETURNING id`,
        )
      )[0]!.id;

    /** A transaction as nexus_api (what the admin API does). */
    async function asApi<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE nexus_api');
        const out = await fn(c);
        await c.query('COMMIT');
        return out;
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        c.release();
      }
    }
    const lockIdentity = (c: pg.PoolClient) =>
      c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [IDENTITY_LOCK_NAME]);
    const lockProject = (c: pg.PoolClient, id: string) =>
      c.query('SELECT 1 FROM core.project WHERE id = $1 FOR UPDATE', [id]);
    /** `POST /admin/projects/{id}/sources`: the identity lock, the project row, the link. */
    async function adminLink(c: pg.PoolClient, projectId: string, siteId: string, by: string) {
      await lockIdentity(c);
      await lockProject(c, projectId);
      await c.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, linked_by)
         VALUES ($1, 'datoms', $2, $3)`,
        [projectId, siteId, by],
      );
    }
    /** `POST .../sources/{linkId}/unlink`: the project row, the link; the site's `linked` to-do opens again. */
    async function adminUnlink(c: pg.PoolClient, projectId: string, siteId: string, by: string) {
      await lockProject(c, projectId);
      await c.query(
        `UPDATE core.project_source SET unlinked_at = now(), unlinked_by = $3, feeds_fields = false
          WHERE project_id = $1 AND external_id = $2 AND unlinked_at IS NULL`,
        [projectId, siteId, by],
      );
      await c.query(
        `UPDATE integration.link_todo SET status = 'open', resolved_by = NULL, resolved_at = NULL
          WHERE entity_type = 'site' AND external_id = $1 AND status = 'linked'`,
        [siteId],
      );
    }

    /** Returns once a worker backend waits for a lock. */
    async function workerWaits(): Promise<void> {
      for (let i = 0; i < 120; i++) {
        const rows = await q(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
             AND application_name = 'd21-06f-worker' AND wait_event_type = 'Lock'`,
        );
        if (rows.length > 0) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('the worker never waited for a lock');
    }

    /** Projects the worker itself creates from these sites (first run: the to-do; second run: the project). */
    async function createFrom(...sites: (string | SourceSite)[]) {
      await sync(complete(...sites), { linking: CREATE });
      return sync(complete(...sites), { linking: CREATE });
    }
    const setCap = (n: number) =>
      admin.query(
        `UPDATE core.setting SET value = $1::jsonb WHERE key = 'catalogue.retire_max_sites_per_run'`,
        [JSON.stringify(n)],
      );
    /** The record was retired this long ago (only a record that is retired). */
    const age = (pattern: string, interval: string) =>
      admin.query(
        `UPDATE core.source_site SET retired_at = now() - $2::interval
          WHERE external_id LIKE $1 AND retired_at IS NOT NULL`,
        [pattern, interval],
      );
    /** Record and link retired a day ago, the project not yet: it is due. */
    async function retireRecordAndLink(pattern: string) {
      for (const table of ['core.source_site', 'core.project_source']) {
        await admin.query(
          `UPDATE ${table} SET retired_at = now() - interval '25 hours' WHERE external_id LIKE $1`,
          [pattern],
        );
      }
    }
    /** A trigger that fails every write of these projects with `errcode`. */
    async function withFailingProject<T>(id: string, errcode: string, fn: () => Promise<T>) {
      await admin.query(
        `CREATE FUNCTION public.d21_06f_fail() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = '${errcode}'; END $$;
         CREATE TRIGGER d21_06f_fail BEFORE UPDATE ON core.project FOR EACH ROW
           WHEN (OLD.id = '${id}'::uuid) EXECUTE FUNCTION public.d21_06f_fail()`,
      );
      try {
        return await fn();
      } finally {
        await admin.query(
          `DROP TRIGGER d21_06f_fail ON core.project; DROP FUNCTION public.d21_06f_fail()`,
        );
      }
    }
    const lastRun = async () =>
      (
        await q<{ status: string; items_written: number; details: unknown }>(
          `SELECT status, items_written::int, details FROM integration.sync_run ORDER BY id DESC LIMIT 1`,
        )
      )[0]!;

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      adminPool = new pg.Pool({ connectionString: testDb.adminUrl, max: 4 });
      // DROP DATABASE ... WITH (FORCE) ends every session of the test database. An idle client of this pool that is
      // still closing then gets 57P01, and a pool without an 'error' listener throws it as an uncaught error. The
      // listener logs, so any other error of an idle client is still seen.
      adminPool.on('error', (error) => {
        console.warn(`adminPool: idle client error: ${error.message}`);
      });
      db = createDatabase({
        url: testDb.adminUrl,
        applicationName: 'd21-06f-worker',
        sessionRole: 'nexus_worker',
        poolMax: 4,
      });
      repo = new KyselyCatalogueRepository(db);
    });
    afterAll(async () => {
      await db?.destroy();
      await adminPool?.end();
      await admin?.end();
      await testDb?.drop();
    });
    beforeEach(async () => {
      // The runs lie in the past: whatever is measured on the database's clock must not use the run's clock.
      clock = Date.now() - 48 * 60 * 60_000;
      await admin.query(
        `TRUNCATE core.source_site, core.asset, core.asset_project_period, core.project_source,
                  integration.sync_run, integration.link_todo, integration.cursor RESTART IDENTITY CASCADE`,
      );
      await admin.query(`DELETE FROM core.project`);
      await admin.query(`DELETE FROM access.app_user WHERE email = 'd21-06f@example.test'`);
      await setCap(1);
    });

    // ---- Steps 1 and 2: every site goes to the linker ----

    it('a listed site with no assets gets one to-do with its type and position; a re-run writes nothing', async () => {
      const walk = complete(site('S1', PLANT), 'S2');
      const { linking } = await sync(walk);
      expect(linking).toMatchObject({ sites: 2, unmatched: 2, created: 0 });
      expect(await todosOf('S1')).toMatchObject([
        {
          status: 'open',
          payload: { reason: 'site_not_linked', siteExternalId: 'S1', name: 'Site S1', ...PLANT },
        },
      ]);
      // What the source does not record is null, never a guess.
      expect((await todosOf('S2'))[0]!.payload).toMatchObject({
        siteTypeId: null,
        siteTypeName: null,
        latitude: null,
        longitude: null,
      });
      const versions = `SELECT xmin::text, id FROM integration.link_todo WHERE entity_type = 'site' ORDER BY id`;
      const before = await q(versions);
      await sync(walk);
      // A walk that does not list S1 (incomplete) leaves the stored type and position alone.
      await sync(incomplete('S2'), { assets: [asset('f-a1', 'S1')] });
      expect((await todosOf('S1'))[0]!.payload).toMatchObject(PLANT);
      expect(await q(versions)).toEqual(before);
    });

    it('a listed site with no assets is suggested for the project of its name', async () => {
      const projectId = await makeProject('site  s1');
      const { linking } = await sync(complete('S1'));
      expect(linking).toMatchObject({ suggested: 1 });
      expect(await todosOf('S1')).toMatchObject([
        { suggested_project_id: projectId, payload: { reason: 'name_match' } },
      ]);
    });

    it('the site list name wins over the asset name, also in a run whose site list failed', async () => {
      const assets = [asset('f-a1', 'S1', 'Asset-side name')];
      await sync(complete('S1'), { assets });
      expect((await todosOf('S1'))[0]!.payload['name']).toBe('Site S1');
      const { details } = await sync(new Error('503'), { assets });
      expect(details.sites?.state).toBe('failed');
      expect((await todosOf('S1'))[0]!.payload['name']).toBe('Site S1');
    });

    // ---- Step 3: created projects ----

    it('a created project gets type and position, owned by the source; missing ones stay null', async () => {
      const { linking } = await createFrom(site('S1', PLANT), 'S2');
      expect(linking).toMatchObject({ created: 2, fieldsFed: 0 });
      expect(await projectOf('S1')).toMatchObject({
        name: 'Site S1',
        type: 'Plant',
        lat: 25.1,
        lng: 55.2,
        lo: 'source',
        ty: 'source',
      });
      expect(await projectOf('S2')).toMatchObject({ type: null, lat: null, lng: null });
      const [link] = await linksOf('S1');
      expect(link).toMatchObject({ link_method: 'created', feeds_fields: true });
      expect(link!.source_payload).toEqual({ externalId: 'S1', name: 'Site S1', ...PLANT });
      expect((await todosOf('S1'))[0]!.status).toBe('linked');
    });

    // ---- Step 4: feeding ----

    it('feeds a source-owned position and type on change only; null never clears', async () => {
      await createFrom('S1');
      // The source starts to report them.
      expect((await sync(complete(site('S1', PLANT)))).linking.fieldsFed).toBe(1);
      const first = await projectOf('S1');
      expect(first).toMatchObject({ type: 'Plant', lat: 25.1, lng: 55.2 });
      expect((await linksOf('S1'))[0]!.source_payload).toMatchObject(PLANT);
      // The same answer, or more decimals than the column keeps: the project row is not touched.
      expect((await sync(complete(site('S1', PLANT)))).linking.fieldsFed).toBe(0);
      const fine = { ...PLANT, latitude: 25.1000000004 };
      expect((await sync(complete(site('S1', fine)))).linking.fieldsFed).toBe(0);
      expect((await projectOf('S1')).updated_at).toEqual(first.updated_at);
      // It stops reporting them: the project keeps what it has.
      expect((await sync(complete('S1'))).linking.fieldsFed).toBe(0);
      expect(await projectOf('S1')).toMatchObject({ type: 'Plant', lat: 25.1, lng: 55.2 });
      // Only the type changes.
      const typed = site('S1', { siteTypeId: '9', siteTypeName: 'Depot' });
      expect((await sync(complete(typed))).linking.fieldsFed).toBe(1);
      expect(await projectOf('S1')).toMatchObject({ type: 'Depot', lat: 25.1, lng: 55.2 });
    });

    it('an admin-owned field is never changed again; the other one still follows the source', async () => {
      await createFrom(site('S1', PLANT));
      const { id } = await projectOf('S1');
      await asApi((c) =>
        c.query(`UPDATE core.project SET latitude = 24, longitude = 54 WHERE id = $1`, [id]),
      );
      const moved = { ...PLANT, siteTypeName: 'Depot', latitude: 26 };
      const { linking, warnings } = await sync(complete(site('S1', moved)));
      expect(linking.fieldsFed).toBe(1);
      expect(warnings).toEqual([]);
      expect(await projectOf('S1')).toMatchObject({
        type: 'Depot',
        ty: 'source',
        lat: 24,
        lng: 54,
        lo: 'admin',
      });
    });

    it('a link that does not feed fields, or an unlinked one, changes nothing', async () => {
      const by = await adminUserId();
      await createFrom(site('S1', PLANT), site('S2', PLANT));
      const one = await projectOf('S1');
      const two = await projectOf('S2');
      await asApi((c) =>
        c.query(`UPDATE core.project_source SET feeds_fields = false WHERE project_id = $1`, [
          one.id,
        ]),
      );
      await asApi((c) => adminUnlink(c, two.id, 'S2', by));
      const moved = { ...PLANT, latitude: 26 };
      const { linking } = await sync(complete(site('S1', moved), site('S2', moved)));
      expect(linking.fieldsFed).toBe(0);
      expect((await q(`${PROJECT} WHERE p.latitude = 25.1`)).length).toBe(2);
    });

    it('concurrency: an admin edit in flight wins over the feed', async () => {
      await createFrom(site('S1', PLANT));
      const { id } = await projectOf('S1');
      const { running } = await asApi(async (c) => {
        await c.query(
          `UPDATE core.project SET latitude = 24, longitude = 54, project_type = 'Mine' WHERE id = $1`,
          [id],
        );
        const run = sync(complete(site('S1', { ...PLANT, siteTypeName: 'Depot', latitude: 26 })));
        await workerWaits();
        return { running: run };
      });
      const { linking, warnings } = await running;
      expect(linking.fieldsFed).toBe(0);
      expect(warnings).toEqual([]);
      expect(await projectOf('S1')).toMatchObject({ type: 'Mine', lat: 24, lng: 54, lo: 'admin' });
    });

    it('concurrency: an admin unlink in flight wins over the feed', async () => {
      const by = await adminUserId();
      await createFrom(site('S1', PLANT));
      const { id } = await projectOf('S1');
      const { running } = await asApi(async (c) => {
        await lockProject(c, id);
        const run = sync(complete(site('S1', { ...PLANT, latitude: 26 })));
        await workerWaits(); // for the project row: the feed has found its candidate
        await adminUnlink(c, id, 'S1', by);
        return { running: run };
      });
      const { linking, warnings } = await running;
      expect(linking.fieldsFed).toBe(0);
      expect(warnings).toEqual([]);
      expect((await projectOf('S1')).lat).toBe(25.1);
    });

    it('a refusal of the owner trigger is a counted warning; the run and the other projects go on', async () => {
      await createFrom(site('S1', PLANT), site('S2', PLANT));
      const { id } = await projectOf('S1');
      const moved = { ...PLANT, latitude: 26 };
      const { linking, warnings } = await withFailingProject(id, '42501', () =>
        sync(complete(site('S1', moved), site('S2', moved))),
      );
      expect(linking.fieldsFed).toBe(1);
      expect(warnings).toEqual([{ code: 'project_write_refused', count: 1 }]);
      expect((await projectOf('S1')).lat).toBe(25.1);
      expect((await projectOf('S2')).lat).toBe(26);
    });

    // ---- Step 5: project retirement (ADR 0012 section 5) ----

    it('a site gone from 2 complete walks: record and link retire in that run, the project 24 hours later', async () => {
      await createFrom('S1', 'K');
      const { id } = await projectOf('S1');
      expect((await sync(complete('K'))).linking.projectsRetired).toBe(0); // miss 1
      expect(await retiredProjects()).toBe(0);
      const { details, linking } = await sync(complete('K')); // miss 2
      expect(details.sites?.retired).toBe(1);
      expect(linking).toMatchObject({ projectsRetired: 0, linksRetired: 0 });
      expect(await recordRetired('S1')).toBe(true);
      expect(await linksOf('S1')).toMatchObject([{ retired: true, unlinked: false }]);
      expect(await retiredProjects()).toBe(0);
      // I3: stamped with the database's clock (the run's clock is two days behind).
      for (const table of ['core.source_site', 'core.project_source']) {
        const recent = `retired_at > now() - interval '5 minutes'`;
        expect((await q(`SELECT 1 FROM ${table} WHERE ${recent}`)).length).toBe(1);
      }
      // Ahmed, 2026-12-15: at least 24 hours.
      await age('S1', '23 hours 59 minutes');
      const early = await sync(complete('K'));
      expect(early.linking).toMatchObject({ projectsRetired: 0, retiredProjectIds: [] });
      expect(early.warnings).toEqual([]);
      expect(await retiredProjects()).toBe(0);
      await age('S1', '24 hours');
      const due = await sync(complete('K'));
      expect(due.linking).toMatchObject({ projectsRetired: 1, retiredProjectIds: [id] });
      expect(due.warnings).toEqual([{ code: 'projects_retired', count: 1 }]);
      expect((await projectOf('S1')).retired).toBe(true);
      expect((await projectOf('K')).retired).toBe(false);
      const again = await sync(complete('K'));
      expect(again.linking).toMatchObject({ projectsRetired: 0, linksRetired: 0 });
      expect((await q(`SELECT 1 FROM core.project`)).length).toBe(2);
    });

    it('a site back within 24 hours: the project was never hidden; gone again, the 24 hours start again', async () => {
      await createFrom('S1', 'K');
      await sync(complete('K'));
      await sync(complete('K'));
      await age('S1', '23 hours');
      const { details, linking, warnings } = await sync(complete('S1', 'K'));
      expect(details.sites?.reappeared).toBe(1);
      expect(linking).toMatchObject({ reappeared: 1, projectsRetired: 0 });
      expect(warnings).toEqual([]);
      expect(await recordRetired('S1')).toBe(false);
      expect(await linksOf('S1')).toMatchObject([{ retired: false, unlinked: false }]);
      expect(await retiredProjects()).toBe(0);
      // The 23 hours of the first absence do not count.
      await sync(complete('K'));
      expect((await sync(complete('K'))).details.sites?.retired).toBe(1);
      await age('S1', '2 hours');
      expect((await sync(complete('K'))).linking.projectsRetired).toBe(0);
      expect(await retiredProjects()).toBe(0);
      await age('S1', '24 hours');
      expect((await sync(complete('K'))).linking.projectsRetired).toBe(1);
    });

    it('catalogue.retire_project_after_hours: a longer wait applies, an unreadable value waits longest', async () => {
      const set = (value: unknown) =>
        admin.query(
          `INSERT INTO core.setting (key, value) VALUES ('catalogue.retire_project_after_hours', $1::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [JSON.stringify(value)],
        );
      await createFrom('S1', 'K');
      await retireRecordAndLink('S1');
      try {
        for (const value of [48, 1, 'soon']) {
          await set(value);
          expect((await sync(complete('K'))).linking.projectsRetired).toBe(0);
        }
        await set(48);
        await age('S1', '48 hours');
        expect((await sync(complete('K'))).linking.projectsRetired).toBe(1);
      } finally {
        await admin.query(
          `DELETE FROM core.setting WHERE key = 'catalogue.retire_project_after_hours'`,
        );
      }
    });

    it.each([
      ['over_cap', ['K']],
      ['no_overlap', ['NEW']],
      ['empty_walk', []],
    ])(
      'a run whose site retirement is blocked (%s) retires no link and no project',
      async (reason, walk) => {
        await createFrom('S1', 'S2', 'S3', 'S4', 'K');
        if (reason === 'no_overlap') await setCap(5); // `over_cap` is checked first
        await sync(complete(...walk)); // miss 1
        await retireRecordAndLink('S1'); // a due project
        await admin.query(
          `UPDATE core.source_site SET retired_at = now() WHERE external_id = 'S4'`,
        ); // an active link
        const { linking, warnings } = await sync(complete(...walk));
        expect(warnings.map((w) => ('reason' in w ? w.reason : w.code))).toEqual([reason]);
        expect(linking).toMatchObject({ linksRetired: 0, projectsRetired: 0 });
        expect(await retiredProjects()).toBe(0);
        expect((await linksOf('S4'))[0]!.retired).toBe(false);
        // Nothing is blocked any more: both follow.
        const next = await sync(complete('S2', 'S3', 'K'));
        expect(next.linking).toMatchObject({ linksRetired: 1, projectsRetired: 1 });
      },
    );

    it('a run that fails after retiring a project keeps the trail; the next run goes on', async () => {
      await createFrom('S1', 'S2', 'K');
      await retireRecordAndLink('S1');
      const { id } = await projectOf('S1');
      const failing = Object.assign(Object.create(repo) as KyselyCatalogueRepository, {
        loadRetireBaseline: () => Promise.reject(new Error('connection lost')),
      });
      await expect(sync(complete(site('S2', PLANT), 'K'), { repo: failing })).rejects.toThrow(
        'connection lost',
      );
      const run = await lastRun();
      expect(run.status).toBe('failed');
      const details = syncRunDetailsSchema.parse(run.details);
      expect(details).toEqual(run.details);
      expect(details).toMatchObject({
        complete: false,
        warnings: [{ code: 'projects_retired', count: 1 }],
        linking: { byIdentity: 2, fieldsFed: 1, projectsRetired: 1, retiredProjectIds: [id] },
      });
      // One site record changed, one project fed, one retired.
      expect(run.items_written).toBe(3);
      expect((await projectOf('S1')).retired).toBe(true);
      const { linking, warnings } = await sync(complete(site('S2', PLANT), 'K'));
      expect(linking).toMatchObject({ fieldsFed: 0, projectsRetired: 0 });
      expect(warnings).toEqual([]);
      expect((await lastRun()).status).toBe('ok');
    });

    it('a step that fails half way: the failed run records what was committed, and nothing else', async () => {
      await createFrom('S1', 'S2', 'K');
      await setCap(5);
      await retireRecordAndLink('S%');
      await age('S2', '30 hours'); // S2 goes first
      const one = await projectOf('S1');
      const two = await projectOf('S2');
      await withFailingProject(one.id, 'XX000', () =>
        expect(sync(complete('K'))).rejects.toThrow('refused'),
      );
      expect((await lastRun()).details).toMatchObject({
        linking: { projectsRetired: 1, retiredProjectIds: [two.id] },
      });
      expect((await sync(complete('K'))).linking.retiredProjectIds).toEqual([one.id]);

      // Creation goes 25 sites per transaction: the second one fails and is rolled back.
      const many = Array.from({ length: 30 }, (_, i) => `M${i + 10}`);
      await sync(complete(...many, 'K'));
      await admin.query(
        `CREATE FUNCTION public.d21_06f_link() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'no link'; END $$;
         CREATE TRIGGER d21_06f_link BEFORE INSERT ON core.project_source FOR EACH ROW
           WHEN (NEW.external_id = 'M39') EXECUTE FUNCTION public.d21_06f_link()`,
      );
      try {
        const linking = { ...CREATE, maxProjectsCreatedPerRun: 50 };
        await expect(sync(complete(...many, 'K'), { linking })).rejects.toThrow('no link');
      } finally {
        await admin.query(
          `DROP TRIGGER d21_06f_link ON core.project_source; DROP FUNCTION public.d21_06f_link()`,
        );
      }
      const made = await q(`SELECT 1 FROM core.project_source WHERE external_id LIKE 'M%'`);
      const { details } = await lastRun();
      const { linking } = details as { linking: { created: number; links: unknown[] } };
      expect(made.length).toBe(25);
      expect(linking.created).toBe(made.length);
      expect(linking.links).toHaveLength(made.length);
    });

    it('a project another session holds is counted as busy; the others are written, the next run retries', async () => {
      await createFrom(site('S1', PLANT), site('S2', PLANT), site('S3', PLANT));
      const held = await projectOf('S1');
      const deadlocked = await projectOf('S2');
      const walk = complete(...['S1', 'S2', 'S3'].map((s) => site(s, { ...PLANT, latitude: 26 })));
      const { linking, warnings } = await withFailingProject(deadlocked.id, '40P01', () =>
        asApi(async (c) => {
          await lockProject(c, held.id); // until the lock_timeout of 5 s
          return sync(walk);
        }),
      );
      expect(linking.fieldsFed).toBe(1);
      expect(warnings).toEqual([{ code: 'project_write_busy', count: 2 }]);
      expect((await projectOf('S3')).lat).toBe(26);
      expect((await sync(walk)).linking.fieldsFed).toBe(2);
    });

    it('another source system: the same site id is not touched, an active link of it keeps the project', async () => {
      await admin.query(
        `INSERT INTO core.source_system (code, name) VALUES ('d21other', 'Other') ON CONFLICT DO NOTHING`,
      );
      await createFrom('S1', 'S2', 'K');
      await setCap(5);
      // Under the other source, S2 (an active project here) is a site that went a day ago, with its created link.
      const foreign = await makeProject('Foreign');
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, linked_at, retired_at)
         SELECT id, 'd21other', 'S2', 'created', created_at, now() - interval '25 hours' FROM core.project WHERE id = $1`,
        [foreign],
      );
      await admin.query(
        `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at, retired_at)
         SELECT 'd21other', x, 'Site ' || x, now() - interval '9 days', now() - interval '2 days',
                now() - interval '25 hours' FROM unnest(ARRAY['S2', 'K']) AS x`,
      );
      // S1 is due here, but its project has an active link of the other source.
      const one = await projectOf('S1');
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method) VALUES ($1, 'd21other', 'S1', 'auto_name')`,
        [one.id],
      );
      await retireRecordAndLink('S1');
      await admin.query(
        `UPDATE core.project_source SET retired_at = NULL WHERE source_system = 'd21other' AND external_id = 'S1'`,
      );
      const { linking, warnings } = await sync(complete('S2', 'K'));
      expect(linking).toMatchObject({ byIdentity: 2, linksRetired: 0, projectsRetired: 0 });
      expect(warnings).toEqual([]);
      expect(await retiredProjects()).toBe(0);
      const own = `SELECT 1 FROM core.project_source WHERE source_system = 'datoms' AND retired_at IS NULL`;
      expect((await q(own)).length).toBe(2);
      await admin.query(
        `UPDATE core.project_source SET unlinked_at = now() WHERE source_system = 'd21other' AND external_id = 'S1'`,
      );
      expect((await sync(complete('S2', 'K'))).linking.retiredProjectIds).toEqual([one.id]);
    });

    it('a link an admin made retires and comes back with its site; the project stays all along', async () => {
      const by = await adminUserId();
      const own = await makeProject('Admin made');
      await asApi((c) => adminLink(c, own, 'A1', by));
      await sync(complete('A1', 'K'));
      await sync(complete('K'));
      expect((await sync(complete('K'))).details.sites?.retired).toBe(1);
      expect(await linksOf('A1')).toMatchObject([{ retired: true, link_method: 'admin' }]);
      await age('A1', '48 hours');
      expect((await sync(complete('K'))).linking.projectsRetired).toBe(0);
      const { linking } = await sync(complete('A1', 'K'));
      expect(linking).toMatchObject({ reappeared: 1, projectsRetired: 0 });
      expect(await linksOf('A1')).toMatchObject([
        { project_id: own, retired: false, unlinked: false, link_method: 'admin' },
      ]);
      expect(await retiredProjects()).toBe(0);
    });

    // ---- Q130 (Ahmed, 2026-12-15): live equipment keeps the project ----

    describe('Q130: a project that still has live equipment is not retired', () => {
      const live = asset('f-live', 'K');
      const reasonOf = async (siteId: string) =>
        (await todosOf(siteId)).map((t) => `${t.status}:${String(t.payload['reason'])}`);
      const move = (c: pg.PoolClient, externalId: string, projectId: string | null) =>
        c.query(`UPDATE core.asset SET project_id = $2 WHERE external_id = $1`, [
          externalId,
          projectId,
        ]);
      /** S1's project P with the asset f-live of site K in it, put there by an admin; S1 went 25 hours ago. */
      async function due(...extra: SourceAsset[]): Promise<{ p: string; assets: SourceAsset[] }> {
        const assets = [asset('f-a1'), live, ...extra];
        await createFrom('S1', 'K');
        const { id: p } = await projectOf('S1');
        await sync(complete('S1', 'K'), { assets });
        await asApi((c) => move(c, 'f-live', p));
        await retireRecordAndLink('S1');
        return { p, assets };
      }

      it('kept, with one to-do for the gone site; a second run writes nothing; it retires once the equipment is moved', async () => {
        const { p, assets } = await due();
        const { linking, warnings } = await sync(complete('K'), { assets });
        expect(linking).toMatchObject({ projectsRetired: 0, retiredProjectIds: [] });
        expect(warnings).toEqual([]);
        expect(await todosOf('S1')).toMatchObject([
          {
            status: 'open',
            suggested_project_id: null,
            resolved_at: null,
            payload: {
              reason: 'project_has_equipment',
              siteExternalId: 'S1',
              name: 'Site S1',
              recordRetired: true,
            },
          },
        ]);
        const version = `SELECT xmin::text FROM integration.link_todo WHERE external_id = 'S1'`;
        const before = await q(version);
        await sync(complete('K'), { assets });
        expect(await q(version)).toEqual(before);
        expect(await retiredProjects()).toBe(0);

        await asApi(async (c) => move(c, 'f-live', (await projectOf('K')).id));
        expect((await sync(complete('K'), { assets })).linking.retiredProjectIds).toEqual([p]);
        expect(await reasonOf('S1')).toEqual(['linked:project_has_equipment']);
      });

      it('a dismissed item stays dismissed, and the project stays', async () => {
        const { assets } = await due();
        await sync(complete('K'), { assets });
        await admin.query(
          `UPDATE integration.link_todo SET status = 'ignored' WHERE external_id = 'S1'`,
        );
        for (let i = 0; i < 2; i++) await sync(complete('K'), { assets });
        expect(await reasonOf('S1')).toEqual(['ignored:project_has_equipment']);
        expect(await retiredProjects()).toBe(0);
      });

      it('equipment with no site, or of a site without a record, keeps it too: nothing says it is gone', async () => {
        for (const unknown of [asset('f-live'), asset('f-live', 'NOWHERE')]) {
          await due();
          await sync(complete('K'), { assets: [unknown] });
          expect(await retiredProjects()).toBe(0);
          expect(await reasonOf('S1')).toEqual(['open:project_has_equipment']);
          // The same asset, now of the site that went, keeps nothing.
          const own = asset('f-live', 'S1');
          expect((await sync(complete('K'), { assets: [own] })).linking.projectsRetired).toBe(1);
          await admin.query(
            `TRUNCATE core.source_site, core.asset, core.asset_project_period, core.project_source,
                      integration.sync_run, integration.link_todo RESTART IDENTITY CASCADE`,
          );
          await admin.query(`DELETE FROM core.project`);
        }
      });

      it.each([
        ['a retired asset', `UPDATE core.asset SET retired_at = now() WHERE external_id = 'f-x'`],
        ['a site metric', `UPDATE core.asset SET kind = 'site_metric' WHERE external_id = 'f-x'`],
      ])('%s does not keep it', async (_, change) => {
        await createFrom('S1', 'K');
        const { id } = await projectOf('S1');
        await retireRecordAndLink('S1');
        await admin.query(
          `INSERT INTO core.asset (source_system, external_id, name, project_id, source_site_id)
           VALUES ('datoms', 'f-x', 'x', $1, 'K')`,
          [id],
        );
        await admin.query(change);
        expect((await sync(complete('K'))).linking.retiredProjectIds).toEqual([id]);
        expect(await reasonOf('S1')).toEqual(['linked:site_not_linked']); // never raised
      });

      it('the site returns: the item is done and the link is in force', async () => {
        const { assets } = await due();
        await sync(complete('K'), { assets });
        const { linking } = await sync(complete('S1', 'K'), { assets });
        expect(linking).toMatchObject({ reappeared: 1, projectsRetired: 0 });
        expect(await reasonOf('S1')).toEqual(['linked:project_has_equipment']);
        // Gone again later: asked again.
        await retireRecordAndLink('S1');
        await sync(complete('K'), { assets });
        expect(await reasonOf('S1')).toEqual(['open:project_has_equipment']);
      });

      it('another site linked to it: done; the gone site unlinked: the item says so and stays open', async () => {
        const by = await adminUserId();
        const { p, assets } = await due();
        await sync(complete('K'), { assets });
        await asApi((c) => adminLink(c, p, 'S9', by));
        await sync(complete('K'), { assets });
        expect(await reasonOf('S1')).toEqual(['linked:project_has_equipment']);
        await asApi((c) => adminUnlink(c, p, 'S9', by));
        await sync(complete('K'), { assets });
        expect(await reasonOf('S1')).toEqual(['open:project_has_equipment']);
        await asApi((c) => adminUnlink(c, p, 'S1', by));
        for (let i = 0; i < 2; i++) await sync(complete('K'), { assets });
        expect(await reasonOf('S1')).toEqual(['open:previously_unlinked']);
        expect(await retiredProjects()).toBe(0);
      });

      it('an asset still names the gone site as well: one item, no going back and forth', async () => {
        const { assets } = await due(asset('f-own', 'S1'));
        await sync(complete('K'), { assets });
        expect(await reasonOf('S1')).toEqual(['open:project_has_equipment']);
        const version = `SELECT xmin::text FROM integration.link_todo WHERE external_id = 'S1'`;
        const before = await q(version);
        for (const walk of [complete('K'), incomplete('K'), forbidden()]) {
          await sync(walk, { assets });
          expect(await q(version)).toEqual(before);
        }
      });

      it('equipment that this very run moves to a live site, or sees again, keeps it', async () => {
        await createFrom('S1', 'K');
        const { id } = await projectOf('S1');
        const own = [asset('f-own', 'S1')];
        await sync(complete('S1', 'K'), { assets: own });
        expect(
          await q(`SELECT 1 FROM core.asset WHERE external_id = 'f-own' AND project_id = $1`, [id]),
        ).toHaveLength(1);
        await retireRecordAndLink('S1');
        await admin.query(`UPDATE core.asset SET retired_at = now() WHERE external_id = 'f-own'`);
        const { linking } = await sync(complete('K'), { assets: [asset('f-own', 'K')] });
        expect(linking.projectsRetired).toBe(0);
        expect(await reasonOf('S1')).toEqual(['open:project_has_equipment']);
      });

      it('a short fault of a second site hides nothing: its link and its equipment count until it is gone 24 hours', async () => {
        const by = await adminUserId();
        const { p, assets } = await due();
        await asApi((c) => adminLink(c, p, 'S2', by));
        await sync(complete('S2', 'K'), { assets: [live] });
        // S2 went an hour ago, and so did K, the site of the equipment; S1 went 25 hours ago.
        await admin.query(
          `UPDATE core.project_source SET retired_at = now() WHERE external_id IN ('S2', 'K') AND unlinked_at IS NULL`,
        );
        await admin.query(
          `UPDATE core.source_site SET retired_at = now() - interval '1 hour' WHERE external_id IN ('S2', 'K')`,
        );
        await setCap(5);
        const other = complete('X');
        // Both gone an hour; then only the link keeps P; then only the equipment does.
        for (const [s2, k] of [
          ['1 hour', '1 hour'],
          ['1 hour', '25 hours'],
          ['25 hours', '1 hour'],
        ] as const) {
          await age('S2', s2);
          await age('K', k);
          await sync(other, { assets });
          expect((await projectOf('S1')).retired, `S2 ${s2}, K ${k}`).toBe(false);
        }
        // The equipment's own site is not there, so this is no "equipment of another site" to report.
        expect(await reasonOf('S1')).toEqual(['linked:site_not_linked']);
        await age('K', '25 hours');
        await sync(other, { assets });
        expect((await projectOf('S1')).retired).toBe(true);
      });

      it('concurrency: an asset an admin assigns while its project is about to retire keeps it', async () => {
        await createFrom('S1', 'K');
        const assets = [asset('f-a1'), live];
        await sync(complete('S1', 'K'), { assets });
        const { id: p } = await projectOf('S1');
        await retireRecordAndLink('S1');
        // `POST /admin/projects/{id}/assets`: the project row, the assets.
        const { running } = await asApi(async (c) => {
          await lockProject(c, p);
          const run = sync(complete('K'), { assets });
          await workerWaits(); // the worker found P due and waits for its row
          await move(c, 'f-live', p);
          return { running: run };
        });
        const { linking, warnings } = await running;
        expect(linking.projectsRetired).toBe(0);
        expect(warnings).toEqual([]);
        expect(await retiredProjects()).toBe(0);
        expect(await reasonOf('S1')).toEqual(['open:project_has_equipment']);
      });

      it('a cap of 0 (no retirement at all) raises no item', async () => {
        const { assets } = await due();
        await setCap(0);
        await sync(complete('K'), { assets });
        expect(await reasonOf('S1')).toEqual(['linked:site_not_linked']);
      });
    });

    it('incomplete, refused, failed and empty walks retire no project, even one that is already due', async () => {
      await createFrom('S1', 'K');
      await retireRecordAndLink('S1');
      for (const walk of [incomplete('K'), forbidden(), new Error('503'), complete()]) {
        expect((await sync(walk)).linking.projectsRetired).toBe(0);
        expect(await retiredProjects()).toBe(0);
      }
      // The next complete walk finishes it.
      expect((await sync(complete('K'))).linking.projectsRetired).toBe(1);
      expect((await projectOf('S1')).retired).toBe(true);
    });

    it('a project with another active link stays; once that link is unlinked it retires', async () => {
      const by = await adminUserId();
      await createFrom('S1', 'K');
      const { id } = await projectOf('S1');
      await asApi((c) => adminLink(c, id, 'S9', by));
      await sync(complete('K'));
      const { details, linking, warnings } = await sync(complete('K'));
      expect(details.sites?.retired).toBe(1);
      expect(linking.projectsRetired).toBe(0);
      expect(warnings).toEqual([]);
      await age('S1', '25 hours');
      const due = await sync(complete('K'));
      expect(due.linking.projectsRetired).toBe(0);
      expect(due.warnings).toEqual([]); // the worker did not even try
      expect(await retiredProjects()).toBe(0);
      await asApi((c) => adminUnlink(c, id, 'S9', by));
      expect((await sync(complete('K'))).linking.projectsRetired).toBe(1);
      expect((await projectOf('S1')).retired).toBe(true);
    });

    it('a project stays while another of its sites is alive but its link was not reopened yet (a failed run)', async () => {
      const by = await adminUserId();
      await createFrom('S1', 'K');
      const { id } = await projectOf('S1');
      await asApi((c) => adminLink(c, id, 'S2', by));
      await sync(complete('S1', 'S2', 'K'));
      await retireRecordAndLink('S%');
      // S2 is listed again, but the run fails before the links are resolved.
      const failing = Object.assign(Object.create(repo) as KyselyCatalogueRepository, {
        resolveSites: () => Promise.reject(new Error('connection lost')),
      });
      await expect(sync(complete('S2', 'K'), { repo: failing })).rejects.toThrow('connection lost');
      expect(await recordRetired('S2')).toBe(false);
      expect(await linksOf('S2')).toMatchObject([{ retired: true }]);
      expect((await sync(complete('K'))).linking.projectsRetired).toBe(0); // S2 is missing once
      expect((await projectOf('S1')).retired).toBe(false);
      await sync(complete('S2', 'K'));
      expect(await linksOf('S2')).toMatchObject([{ retired: false }]);
      expect((await projectOf('S1')).retired).toBe(false);
    });

    it('never a project an admin made, nor one whose created link an admin unlinked', async () => {
      const by = await adminUserId();
      const own = await asApi(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `INSERT INTO core.project (name) VALUES ('Admin made') RETURNING id`,
            )
          ).rows[0]!.id,
      );
      await asApi((c) => adminLink(c, own, 'A1', by));
      await createFrom('S1', 'A1', 'K');
      await setCap(5);
      const { id } = await projectOf('S1');
      await asApi((c) => adminUnlink(c, id, 'S1', by));
      await sync(complete('K'));
      expect((await sync(complete('K'))).details.sites?.retired).toBe(2);
      await age('%1', '25 hours');
      const { linking, warnings } = await sync(complete('K'));
      expect(linking.projectsRetired).toBe(0);
      expect(warnings).toEqual([]);
      expect(await retiredProjects()).toBe(0);
    });

    it('a project an admin restored after unlinking its created link is not retired again', async () => {
      const by = await adminUserId();
      await createFrom('S1', 'K');
      await retireRecordAndLink('S1');
      await sync(complete('K'));
      const { id, retired } = await projectOf('S1');
      expect(retired).toBe(true);
      await asApi(async (c) => {
        await adminUnlink(c, id, 'S1', by);
        await c.query(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, [id]);
      });
      const { linking, warnings } = await sync(complete('K'));
      expect(linking.projectsRetired).toBe(0);
      expect(warnings).toEqual([]);
      expect(await retiredProjects()).toBe(0);
    });

    it('at most catalogue.retire_max_sites_per_run projects per run, the rest in later runs; 0 retires none', async () => {
      await createFrom('S1', 'S2', 'S3', 'K');
      await retireRecordAndLink('S%');
      const retiredPerRun: (number | undefined)[] = [];
      for (const cap of [0, 2, 2, 2]) {
        await setCap(cap);
        retiredPerRun.push((await sync(complete('K'))).linking.projectsRetired);
      }
      expect(retiredPerRun).toEqual([0, 2, 1, 0]);
    });

    it('never un-retires: a listed site of a retired project opens its to-do as project_retired', async () => {
      await createFrom('S1', 'K');
      await retireRecordAndLink('S1');
      await sync(complete('K'));
      expect((await projectOf('S1')).retired).toBe(true);
      const { linking } = await sync(complete('S1', 'K'));
      expect(linking.reappeared).toBe(0);
      expect(await recordRetired('S1')).toBe(false);
      expect((await projectOf('S1')).retired).toBe(true);
      expect(await todosOf('S1')).toMatchObject([
        { status: 'open', payload: { reason: 'project_retired' } },
      ]);
    });

    it('concurrency: an admin link in flight is seen; the project is not retired', async () => {
      const by = await adminUserId();
      await createFrom('S1', 'K');
      const { id } = await projectOf('S1');
      await retireRecordAndLink('S1');
      const { running } = await asApi(async (c) => {
        await adminLink(c, id, 'S9', by);
        const run = sync(complete('K'));
        await workerWaits();
        return { running: run };
      });
      const { linking, warnings } = await running;
      expect(linking.projectsRetired).toBe(0);
      expect(warnings).toEqual([]);
      expect(await linksOf('S1')).toMatchObject([{ retired: true }]);
      expect((await projectOf('S1')).retired).toBe(false);
    });

    it.each([
      ['is being retired', 1],
      ['was retired a day ago', 0],
    ])(
      'concurrency: an admin moves a site that %s to another project: both projects stay',
      async (_, retiring) => {
        const by = await adminUserId();
        await createFrom('S1', 'K');
        const { id } = await projectOf('S1');
        const other = await makeProject('Other');
        await sync(complete('K'));
        if (!retiring) await retireRecordAndLink('S1');
        const { running } = await asApi(async (c) => {
          await lockIdentity(c);
          await adminUnlink(c, id, 'S1', by);
          await adminLink(c, other, 'S1', by);
          const run = sync(complete('K'));
          await workerWaits();
          return { running: run };
        });
        const { details, linking } = await running;
        expect(details.sites?.retired).toBe(retiring);
        expect(linking.projectsRetired).toBe(0);
        await age('S1', '25 hours');
        expect((await sync(complete('K'))).linking.projectsRetired).toBe(0);
        expect(await retiredProjects()).toBe(0);
        const links = await linksOf('S1');
        expect(links.map((l) => [l.project_id, l.unlinked])).toEqual([
          [id, true],
          [other, false],
        ]);
      },
    );

    // ---- Q102 (answered 2026-12-15, option b) ----

    const naming = [asset('f-a1', 'S1')];
    /** S1 created as a project, its site then retired while asset f-a1 still names it. The run 25 hours after that. */
    async function retireNamedSite() {
      await sync(complete('S1', 'K'), { assets: naming, linking: CREATE });
      await sync(complete('S1', 'K'), { assets: naming, linking: CREATE });
      await sync(complete('K'), { assets: naming });
      const { details, linking } = await sync(complete('K'), { assets: naming });
      expect(details.sites?.retired).toBe(1);
      expect(linking).toMatchObject({ reappeared: 0, projectsRetired: 0 });
      await age('S1', '25 hours');
      return sync(complete('K'), { assets: naming });
    }

    it('Q102: an asset naming a retired site does not reopen its link; one open to-do, the project retires', async () => {
      const { linking } = await retireNamedSite();
      expect(linking).toMatchObject({ reappeared: 0, projectsRetired: 1 });
      expect(await recordRetired('S1')).toBe(true);
      expect(await linksOf('S1')).toMatchObject([{ retired: true, unlinked: false }]);
      // The to-do of the linked site is open again, once.
      expect(await todosOf('S1')).toMatchObject([
        {
          status: 'open',
          resolved_at: null,
          payload: { reason: 'site_retired', name: 'Site S1', recordRetired: true },
        },
      ]);
      const version = `SELECT xmin::text FROM integration.link_todo WHERE external_id = 'S1'`;
      const before = await q(version);
      for (const walk of [complete('K'), incomplete('K'), forbidden(), new Error('503')]) {
        expect((await sync(walk, { assets: naming })).linking.reappeared).toBe(0);
        expect((await linksOf('S1'))[0]!.retired).toBe(true);
      }
      expect(await q(version)).toEqual(before);
      // The asset keeps its project (nothing moves); a new asset of the site is not placed.
      await sync(complete('K'), { assets: [...naming, asset('f-a2', 'S1')] });
      const placed = await q(
        `SELECT external_id, project_id IS NOT NULL AS placed FROM core.asset ORDER BY external_id`,
      );
      expect(placed).toEqual([
        { external_id: 'f-a1', placed: true },
        { external_id: 'f-a2', placed: false },
      ]);
    });

    it('Q102: a to-do the admin dismissed stays dismissed', async () => {
      await retireNamedSite();
      await admin.query(
        `UPDATE integration.link_todo SET status = 'ignored' WHERE external_id = 'S1'`,
      );
      await sync(complete('K'), { assets: naming });
      await sync(complete('K'), { assets: naming });
      expect(await todosOf('S1')).toMatchObject([{ status: 'ignored' }]);
    });

    it('Q102: the site list names the site again: record and link come back, the to-do is done', async () => {
      const by = await adminUserId();
      await sync(complete('S1', 'K'), { assets: naming, linking: CREATE });
      await sync(complete('S1', 'K'), { assets: naming, linking: CREATE });
      // Another active link keeps the project itself active.
      const { id } = await projectOf('S1');
      await asApi((c) => adminLink(c, id, 'S9', by));
      await sync(complete('K'), { assets: naming });
      await sync(complete('K'), { assets: naming });
      expect((await linksOf('S1'))[0]!.retired).toBe(true);
      expect((await todosOf('S1'))[0]!.payload['reason']).toBe('site_retired');
      const { details, linking } = await sync(complete(site('S1', PLANT), 'K'), { assets: naming });
      expect(details.sites?.reappeared).toBe(1);
      expect(linking).toMatchObject({ reappeared: 1, fieldsFed: 1, projectsRetired: 0 });
      expect(await recordRetired('S1')).toBe(false);
      expect(await linksOf('S1')).toMatchObject([{ retired: false }]);
      expect((await todosOf('S1'))[0]!.status).toBe('linked');
      expect(await projectOf('S1')).toMatchObject({ retired: false, type: 'Plant' });
    });

    it('Q102 effect 1: a link reopened earlier is retired by the next complete walk, not by others', async () => {
      await createFrom('S1', 'K');
      // What the version before D21-06f left: the record retired, its link active.
      await admin.query(`UPDATE core.source_site SET retired_at = now() WHERE external_id = 'S1'`);
      for (const walk of [incomplete('K'), forbidden(), complete()]) {
        expect((await sync(walk)).linking.linksRetired).toBe(0);
        expect((await linksOf('S1'))[0]!.retired).toBe(false);
      }
      const { linking } = await sync(complete('K'));
      expect(linking).toMatchObject({ linksRetired: 1, projectsRetired: 0 });
      expect(await linksOf('S1')).toMatchObject([{ retired: true }]);
      await age('S1', '24 hours');
      expect((await sync(complete('K'))).linking.projectsRetired).toBe(1);
      expect((await projectOf('S1')).retired).toBe(true);
    });

    it('a link an admin makes after the record was retired is kept (Q124)', async () => {
      const by = await adminUserId();
      await retireNamedSite();
      const { id } = await projectOf('S1');
      const other = await makeProject('Other');
      await asApi(async (c) => {
        await lockIdentity(c);
        await adminUnlink(c, id, 'S1', by);
        await adminLink(c, other, 'S1', by);
      });
      const { linking } = await sync(complete('K'), { assets: naming });
      expect(linking).toMatchObject({ linksRetired: 0, byIdentity: 2, projectsRetired: 0 });
      expect(await linksOf('S1')).toMatchObject([
        { project_id: id, unlinked: true },
        { project_id: other, unlinked: false, retired: false },
      ]);
    });

    it('a retired site is never created as a project or linked by name automatically', async () => {
      await sync(complete('S1', 'K'), { assets: naming });
      await sync(complete('K'), { assets: naming });
      await sync(complete('K'), { assets: naming });
      expect(await recordRetired('S1')).toBe(true);
      const { linking } = await sync(complete('K'), { assets: naming, linking: CREATE });
      expect(linking.created).toBe(1); // K only
      expect(await todosOf('S1')).toMatchObject([
        { status: 'open', payload: { reason: 'site_retired' } },
      ]);
      // A project of that name, older than the to-do: `auto` would link an active site.
      await makeProject('Site S1');
      await admin.query(
        `UPDATE integration.link_todo SET created_at = now() + interval '1 hour' WHERE external_id = 'S1'`,
      );
      await sync(complete('K'), { assets: naming, linking: { nameMatch: 'auto' } });
      expect(await linksOf('S1')).toEqual([]);
      expect(await todosOf('S1')).toMatchObject([
        { status: 'open', payload: { reason: 'name_match', recordRetired: true } },
      ]);
      // Back on the list: the marker goes.
      await sync(complete('S1', 'K'), { assets: naming });
      const [back] = await todosOf('S1');
      expect(back).toMatchObject({ status: 'open', payload: { reason: 'name_match' } });
      expect(back!.payload).not.toHaveProperty('recordRetired');
    });

    // ---- To-do writes against admin links (D21-06f security review L1) ----

    it('concurrency: an unlink in flight while the site comes back leaves its to-do open', async () => {
      const by = await adminUserId();
      await sync(complete('S1', 'K'), { assets: naming, linking: CREATE });
      await sync(complete('S1', 'K'), { assets: naming, linking: CREATE });
      await sync(complete('K'), { assets: naming });
      await sync(complete('K'), { assets: naming });
      const { id } = await projectOf('S1');
      const { running } = await asApi(async (c) => {
        await adminUnlink(c, id, 'S1', by);
        const run = sync(complete('S1', 'K'), { assets: naming });
        await workerWaits();
        return { running: run };
      });
      const { linking } = await running;
      expect(linking).toMatchObject({ byIdentity: 1, suggested: 1 });
      expect(await linksOf('S1')).toMatchObject([{ unlinked: true }]);
      expect(await todosOf('S1')).toMatchObject([
        { status: 'open', suggested_project_id: id, payload: { reason: 'name_match' } },
      ]);
    });

    it.each(['unlink', 'move'])(
      'concurrency: an %s in flight: no item about the old, retired project',
      async (what) => {
        const by = await adminUserId();
        await createFrom('S1', 'K');
        const { id } = await projectOf('S1');
        const other = await makeProject('Other');
        await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [id]);
        const { running } = await asApi(async (c) => {
          if (what === 'move') await lockIdentity(c);
          await adminUnlink(c, id, 'S1', by);
          if (what === 'move') {
            await adminLink(c, other, 'S1', by);
            await c.query(
              `UPDATE integration.link_todo SET status = 'linked', resolved_by = $1, resolved_at = now()
              WHERE external_id = 'S1'`,
              [by],
            );
          }
          const run = sync(complete('S1', 'K'));
          await workerWaits();
          return { running: run };
        });
        const { linking } = await running;
        const [todo] = await todosOf('S1');
        expect(todo!.payload['reason']).not.toBe('project_retired');
        if (what === 'move') {
          expect(todo!.status).toBe('linked');
          expect(linking).toMatchObject({ byIdentity: 2, unmatched: 0 });
        } else {
          expect(todo!.status).toBe('open');
          expect(linking).toMatchObject({ byIdentity: 1, unmatched: 1 });
        }
      },
    );

    it('a to-do that says linked without an active link returns to the list, also when the site is gone', async () => {
      const by = await adminUserId();
      await createFrom('S1', 'S2', 'K');
      for (const s of ['S1', 'S2']) {
        const { id } = await projectOf(s);
        await asApi((c) => adminUnlink(c, id, s, by));
      }
      // What the race left behind; a dismissed item is not lost.
      await admin.query(
        `UPDATE integration.link_todo SET status = 'linked', resolved_at = now() WHERE external_id LIKE 'S%'`,
      );
      await sync(incomplete('K', 'S1'));
      expect(await todosOf('S1')).toMatchObject([{ status: 'open', resolved_at: null }]);
      expect(await todosOf('S2')).toMatchObject([{ status: 'open', resolved_at: null }]);
      expect((await todosOf('K'))[0]!.status).toBe('linked');
      await admin.query(
        `UPDATE integration.link_todo SET status = 'ignored' WHERE external_id LIKE 'S%'`,
      );
      await sync(complete('K', 'S1', 'S2'));
      expect((await todosOf('S1'))[0]!.status).toBe('ignored');
    });

    it('no site records at all (403, or no site list): asset-based linking works as before', async () => {
      for (const walk of [forbidden(), undefined]) {
        await admin.query(
          `TRUNCATE core.project_source, integration.link_todo, core.asset CASCADE`,
        );
        await admin.query(`DELETE FROM core.project`);
        await sync(walk, { assets: naming, linking: CREATE });
        expect((await todosOf('S1'))[0]!.payload).toEqual({
          reason: 'site_not_linked',
          siteExternalId: 'S1',
          name: 'Site S1',
        });
        const { linking } = await sync(walk, { assets: naming, linking: CREATE });
        expect(linking).toMatchObject({ created: 1, assetsPlaced: 1 });
        expect((await linksOf('S1'))[0]!.source_payload).toEqual({
          externalId: 'S1',
          name: 'Site S1',
        });
        // A retired link with NO record is reopened by the asset, exactly as before D21-06f.
        await admin.query(`UPDATE core.project_source SET retired_at = now()`);
        const back = await sync(walk, { assets: naming });
        expect(back.linking).toMatchObject({ byIdentity: 1, reappeared: 1, projectsRetired: 0 });
        expect((await linksOf('S1'))[0]!.retired).toBe(false);
        expect(await retiredProjects()).toBe(0);
        expect((await q(`SELECT 1 FROM core.source_site`)).length).toBe(0);
      }
    });

    it('Q102 effect 2 (Q123, unchanged): a replaced site id stays due and blocks; its project stays', async () => {
      await createFrom('OLD');
      for (let run = 1; run <= 4; run++) {
        const { warnings, linking } = await sync(complete('NEW'));
        expect(warnings.map((w) => ('reason' in w ? w.reason : w.code))).toEqual(
          run === 1 ? [] : ['no_overlap'],
        );
        expect(linking.projectsRetired).toBe(0);
      }
      expect(await recordRetired('OLD')).toBe(false);
      expect((await projectOf('OLD')).retired).toBe(false);
    });

    // ---- D21-06j: the admin action "retire this site" (Q123) ----

    /** `missing` as the API reads it after the last run: catalogue.retire_after_misses (2) complete lists without it. */
    async function missing(siteId: string): Promise<boolean> {
      const before = await loadSiteRetireBaseline(db, 'datoms', 2);
      const [row] = await q<{ last_seen_at: Date }>(
        `SELECT last_seen_at FROM core.source_site WHERE external_id = $1`,
        [siteId],
      );
      return before !== undefined && row!.last_seen_at < before;
    }
    /** `POST /admin/source-sites/{id}/retire`: the identity lock, the record, its link in force. */
    async function adminRetire(siteId: string): Promise<void> {
      expect(await missing(siteId)).toBe(true);
      await asApi((c) => retireRows(c, siteId));
    }
    async function retireRows(c: pg.PoolClient, siteId: string): Promise<void> {
      await lockIdentity(c);
      await c.query(`SELECT 1 FROM core.source_site WHERE external_id = $1 FOR UPDATE`, [siteId]);
      await c.query(`UPDATE core.source_site SET retired_at = now() WHERE external_id = $1`, [
        siteId,
      ]);
      await c.query(
        `UPDATE core.project_source SET retired_at = now()
          WHERE external_id = $1 AND unlinked_at IS NULL AND retired_at IS NULL`,
        [siteId],
      );
    }
    const blockedBy = (warnings: CatalogueWarning[]) =>
      warnings.flatMap((w) => (w.code === 'site_retire_blocked' ? [w.reason] : []));

    it('an admin retire of a replaced site id unblocks the next run, which retires another site by itself', async () => {
      await createFrom('OLD');
      // DATOMS replaces the id: only new ids are listed.
      const first = await sync(complete('NEW', 'X'));
      expect(blockedBy(first.warnings)).toEqual([]);
      expect(await missing('OLD')).toBe(false); // missing from one list only, as for the worker
      expect(blockedBy((await sync(complete('NEW', 'X'))).warnings)).toEqual(['no_overlap']);
      expect(await missing('OLD')).toBe(true);
      expect(await missing('NEW')).toBe(false);
      // X goes too. OLD, still due, keeps X from retiring.
      expect(blockedBy((await sync(complete('NEW'))).warnings)).toEqual(['no_overlap']);
      const stuck = await sync(complete('NEW'));
      expect(blockedBy(stuck.warnings)).toEqual(['over_cap']);
      expect((await lastRun()).status).toBe('partial');
      expect(await recordRetired('X')).toBe(false);

      await adminRetire('OLD');
      const next = await sync(complete('NEW'));
      expect(blockedBy(next.warnings)).toEqual([]);
      expect(next.details.sites?.retired).toBe(1);
      expect(await recordRetired('X')).toBe(true);
      expect((await lastRun()).status).toBe('ok');
      expect(await recordRetired('OLD')).toBe(true);
    });

    it('after an admin retire the project follows the 24-hour rule, not before', async () => {
      await createFrom('OLD');
      await sync(complete('NEW'));
      await sync(complete('NEW'));
      await adminRetire('OLD');
      await sync(complete('NEW'));
      expect(await linksOf('OLD')).toMatchObject([{ retired: true, unlinked: false }]);
      expect((await projectOf('OLD')).retired).toBe(false);
      await age('OLD', '23 hours');
      await sync(complete('NEW'));
      expect((await projectOf('OLD')).retired).toBe(false);
      await age('OLD', '25 hours');
      const { linking } = await sync(complete('NEW'));
      expect(linking.projectsRetired).toBe(1);
      expect((await projectOf('OLD')).retired).toBe(true);
    });

    it('the next run writes the to-do of an admin-retired site an asset still names; a listed site comes back', async () => {
      const assets = [asset('f-a1', 'OLD')];
      await createFrom('OLD');
      await sync(complete('NEW'), { assets });
      await sync(complete('NEW'), { assets });
      expect(await todosOf('OLD')).toMatchObject([{ status: 'linked' }]);
      await adminRetire('OLD');
      expect(await todosOf('OLD')).toMatchObject([{ status: 'linked' }]);
      await sync(complete('NEW'), { assets });
      expect(await todosOf('OLD')).toMatchObject([
        { status: 'open', payload: { reason: 'site_retired', recordRetired: true } },
      ]);
      expect((await linksOf('OLD'))[0]!.retired).toBe(true);

      // The source lists it again: the normal reappear rule.
      const { details, linking } = await sync(complete('OLD', 'NEW'), { assets });
      expect(details.sites?.reappeared).toBe(1);
      expect(linking.reappeared).toBe(1);
      expect(await recordRetired('OLD')).toBe(false);
      expect((await linksOf('OLD'))[0]!.retired).toBe(false);
      expect(await todosOf('OLD')).toMatchObject([{ status: 'linked' }]);
      expect((await projectOf('OLD')).retired).toBe(false);
      expect(await missing('OLD')).toBe(false);
    });

    it('a listed site comes back in the same run when an admin retire commits while its record is written', async () => {
      await createFrom('S1', 'S2');
      const at = new Date(clock + 60 * 60_000);
      const pidOf = async (c: pg.PoolClient) =>
        (await c.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
      const workerWaitsFor = async (pid: number) => {
        for (let i = 0; i < 120; i++) {
          const rows = await q(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
               AND application_name = 'd21-06f-worker' AND $1 = ANY (pg_blocking_pids(pid))`,
            [pid],
          );
          if (rows.length > 0) return;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error('the worker never waited for that session');
      };
      const holder = await adminPool.connect();
      let writing: ReturnType<typeof repo.upsertSites> | undefined;
      try {
        // The worker's insert is done and its field update of S2 waits here, so the retire of S1 starts between the
        // statements of its transaction (the insert itself would wait for an open change of S1).
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM core.source_site WHERE external_id = 'S2' FOR UPDATE`);
        writing = repo.upsertSites('datoms', [site('S1'), site('S2', { name: 'Renamed' })], at);
        await workerWaitsFor(await pidOf(holder));
        await asApi(async (c) => {
          await retireRows(c, 'S1');
          const pid = await pidOf(c);
          await holder.query('COMMIT');
          await workerWaitsFor(pid); // for the record of S1
        });
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      expect(await writing).toEqual({ inserted: 0, updated: 1, unchanged: 1, reappeared: 1 });
      expect(await recordRetired('S1')).toBe(false);
      const [row] = await q(`SELECT last_seen_at FROM core.source_site WHERE external_id = 'S1'`);
      expect(row!['last_seen_at']).toEqual(at);
    });

    it('a link an admin retire holds stays retired when the worker refreshes it', async () => {
      await createFrom('S1', 'S2');
      const at = new Date(clock + 60 * 60_000);
      const sites = ['S2', 'S1'].map((id) => ({ externalId: id, name: `Site ${id}` }));
      let resolving: ReturnType<typeof repo.resolveSites> | undefined;
      await asApi(async (c) => {
        await retireRows(c, 'S1');
        // The worker reads the link as active, then waits for its row.
        resolving = repo.resolveSites('datoms', sites, DEFAULT_LINKING_SETTINGS, at);
        await workerWaits();
      });
      await resolving;
      expect(await recordRetired('S1')).toBe(true);
      expect((await linksOf('S1'))[0]!.retired).toBe(true);
      // The other link of the batch is refreshed as always.
      expect(
        await q(
          `SELECT last_seen_at, retired_at FROM core.project_source WHERE external_id = 'S2'`,
        ),
      ).toEqual([{ last_seen_at: at, retired_at: null }]);
    });
  },
);
