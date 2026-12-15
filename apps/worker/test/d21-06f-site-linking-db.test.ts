import {
  runCatalogueSync,
  type SourceAsset,
  type SourceSite,
  type SourceSiteCatalogue,
} from '@nexus/connectors-core';
import { createDatabase, type Database } from '@nexus/db';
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
      ...(siteId ? { sourceSite: { externalId: siteId, name: siteName } } : {}),
    });

    /** One sync, an hour after the last. `sites` undefined: a connector without a site list. */
    async function sync(
      sites: SourceSiteCatalogue | Error | undefined,
      opts: { assets?: SourceAsset[]; linking?: Partial<LinkingSettings> } = {},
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
        repo,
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
    /** Record and link retired, the project not yet: a run that stopped in between. */
    async function retireRecordAndLink(pattern: string) {
      for (const table of ['core.source_site', 'core.project_source']) {
        await admin.query(`UPDATE ${table} SET retired_at = now() WHERE external_id LIKE $1`, [
          pattern,
        ]);
      }
    }

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      adminPool = new pg.Pool({ connectionString: testDb.adminUrl, max: 4 });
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
      // The runs lie in the past, so a record's `retired_at` (the run's clock) is older than a link an admin makes later
      // in a test (the database's clock), as in production.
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

    it('a refusal of the owner trigger is a counted warning; the run and the other projects go on', async () => {
      await createFrom(site('S1', PLANT), site('S2', PLANT));
      const { id } = await projectOf('S1');
      await admin.query(
        `CREATE FUNCTION public.d21_06f_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = 'insufficient_privilege'; END $$;
         CREATE TRIGGER d21_06f_refuse BEFORE UPDATE ON core.project FOR EACH ROW
           WHEN (OLD.id = '${id}'::uuid) EXECUTE FUNCTION public.d21_06f_refuse()`,
      );
      try {
        const moved = { ...PLANT, latitude: 26 };
        const { linking, warnings } = await sync(complete(site('S1', moved), site('S2', moved)));
        expect(linking.fieldsFed).toBe(1);
        expect(warnings).toEqual([{ code: 'project_write_refused', count: 1 }]);
        expect((await projectOf('S1')).lat).toBe(25.1);
        expect((await projectOf('S2')).lat).toBe(26);
      } finally {
        await admin.query(
          `DROP TRIGGER d21_06f_refuse ON core.project; DROP FUNCTION public.d21_06f_refuse()`,
        );
      }
    });

    // ---- Step 5: project retirement (ADR 0012 section 5) ----

    it('a site gone from 2 complete walks: record, link and project retire in that run; nothing is deleted', async () => {
      await createFrom('S1', 'K');
      expect((await sync(complete('K'))).linking.projectsRetired).toBe(0); // miss 1
      expect(await retiredProjects()).toBe(0);
      const { details, linking } = await sync(complete('K')); // miss 2
      expect(details.sites?.retired).toBe(1);
      expect(linking).toMatchObject({ projectsRetired: 1, linksRetired: 0 });
      expect((await projectOf('S1')).retired).toBe(true);
      expect((await projectOf('K')).retired).toBe(false);
      expect(await linksOf('S1')).toMatchObject([{ retired: true, unlinked: false }]);
      const again = await sync(complete('K'));
      expect(again.linking).toMatchObject({ projectsRetired: 0, linksRetired: 0 });
      expect((await q(`SELECT 1 FROM core.project`)).length).toBe(2);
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
      expect(warnings).toEqual([]); // the worker did not even try
      expect(await retiredProjects()).toBe(0);
      await asApi((c) => adminUnlink(c, id, 'S9', by));
      expect((await sync(complete('K'))).linking.projectsRetired).toBe(1);
      expect((await projectOf('S1')).retired).toBe(true);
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
      const { details, linking, warnings } = await sync(complete('K'));
      expect(details.sites?.retired).toBe(2);
      expect(linking.projectsRetired).toBe(0);
      expect(warnings).toEqual([]);
      expect(await retiredProjects()).toBe(0);
    });

    it('a project an admin restored after unlinking its created link is not retired again', async () => {
      const by = await adminUserId();
      await createFrom('S1', 'K');
      await sync(complete('K'));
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
      await sync(complete('K'));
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
      await sync(complete('K'));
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

    it('concurrency: an admin moving the site to another project in flight keeps both projects', async () => {
      const by = await adminUserId();
      await createFrom('S1', 'K');
      const { id } = await projectOf('S1');
      const other = await makeProject('Other');
      await sync(complete('K'));
      const { running } = await asApi(async (c) => {
        await lockIdentity(c);
        await adminUnlink(c, id, 'S1', by);
        await adminLink(c, other, 'S1', by);
        const run = sync(complete('K'));
        await workerWaits();
        return { running: run };
      });
      const { details, linking } = await running;
      expect(details.sites?.retired).toBe(1);
      expect(linking.projectsRetired).toBe(0);
      expect(await retiredProjects()).toBe(0);
      const links = await linksOf('S1');
      expect(links.map((l) => [l.project_id, l.unlinked])).toEqual([
        [id, true],
        [other, false],
      ]);
    });

    // ---- Q102 (answered 2026-12-15, option b) ----

    const naming = [asset('f-a1', 'S1')];
    /** S1 created as a project, then retired while asset f-a1 still names it. The retiring run's result. */
    async function retireNamedSite() {
      await sync(complete('S1', 'K'), { assets: naming, linking: CREATE });
      await sync(complete('S1', 'K'), { assets: naming, linking: CREATE });
      await sync(complete('K'), { assets: naming });
      return sync(complete('K'), { assets: naming });
    }

    it('Q102: an asset naming a retired site does not reopen its link; one open to-do, the project retires', async () => {
      const { linking } = await retireNamedSite();
      expect(linking).toMatchObject({ reappeared: 0, projectsRetired: 1 });
      expect(await recordRetired('S1')).toBe(true);
      expect(await linksOf('S1')).toMatchObject([{ retired: true, unlinked: false }]);
      // The to-do of the linked site is open again, once.
      expect(await todosOf('S1')).toMatchObject([
        { status: 'open', resolved_at: null, payload: { reason: 'site_retired', name: 'Site S1' } },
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
      expect(linking).toMatchObject({ linksRetired: 1, projectsRetired: 1 });
      expect(await linksOf('S1')).toMatchObject([{ retired: true }]);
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
        { status: 'open', payload: { reason: 'name_match' } },
      ]);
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
  },
);
