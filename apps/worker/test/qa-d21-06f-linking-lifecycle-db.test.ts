import 'reflect-metadata';
import {
  runCatalogueSync,
  type SourceAsset,
  type SourceSite,
  type SourceSiteCatalogue,
} from '@nexus/connectors-core';
import { createDatomsConnector } from '@nexus/connectors-datoms';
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
import { ApiCallLog, CursorPageSizeStore } from '../src/budget/api-call-store.js';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';
import { CatalogueSyncJob } from '../src/jobs/catalogue-sync.job.js';
import { WorkerConnector } from '../src/jobs/worker-connector.js';
import { Metrics } from '../src/observability/metrics.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';

/**
 * QA of D21-06f on PostgreSQL: the life of sites, links and projects over MANY catalogue runs, with the worker writing
 * as nexus_worker and the admin as nexus_api. The main question: can a project that still has a live site, or that an
 * admin made, ever be retired or overwritten? In-memory connectors and fixtures only; DATOMS_LIVE is never set.
 *
 * The run clock starts now and moves an hour per run. Links and retirements are stamped by the database, as in
 * production; `age` moves the retirement of a record back, because a project waits 24 hours on the database's clock.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-06f linking over many runs on PostgreSQL',
  { timeout: 180_000 },
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let db: Database;
    let repo: KyselyCatalogueRepository;
    let adminUser = '';
    let clock = 0;

    const CREATE: Partial<LinkingSettings> = { createProjectsForNewSites: true };
    const PLANT = { siteTypeId: '12', siteTypeName: 'Plant', latitude: 25.1, longitude: 55.2 };
    const DEPOT = { siteTypeId: '9', siteTypeName: 'Depot', latitude: 24.4, longitude: 54.3 };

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
    /** One page failed: fewer sites than the total. */
    const incomplete = (...sites: (string | SourceSite)[]): SourceSiteCatalogue => ({
      ...complete(...sites),
      total: sites.length + 1,
      complete: false,
    });
    const forbidden = (): Error =>
      Object.assign(new Error('HTTP 403'), { kind: 'auth', authScope: 'endpoint', status: 403 });
    const asset = (id: string, siteId?: string): SourceAsset => ({
      externalId: id,
      name: `Asset ${id}`,
      sourceTypeName: 'DG Set',
      // The client always gives both: the site the linking uses and the one stored on the asset.
      ...(siteId
        ? {
            sourceSite: { externalId: siteId, name: `Site ${siteId}` },
            reportedSite: { externalId: siteId, name: `Site ${siteId}` },
          }
        : {}),
    });

    interface SyncOptions {
      assets?: SourceAsset[] | Error;
      linking?: Partial<LinkingSettings>;
      stepMinutes?: number;
    }
    async function sync(sites: SourceSiteCatalogue | Error, opts: SyncOptions = {}) {
      const warnings: CatalogueWarning[] = [];
      const assets = opts.assets ?? [asset('qa-a1')];
      clock += (opts.stepMinutes ?? 60) * 60_000;
      let tick = 0;
      const { details } = await runCatalogueSync({
        connector: {
          sourceSystem: 'datoms',
          listAssets: () =>
            assets instanceof Error
              ? Promise.reject(assets)
              : Promise.resolve({ assets, total: assets.length, complete: true }),
          listSites: () =>
            sites instanceof Error ? Promise.reject(sites) : Promise.resolve(sites),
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
      // The worker's own rules decide; the owner trigger of migration 0020 is only the second guard: it did not even try.
      expect(warnings.map((w) => w.code)).not.toContain('project_write_refused');
      return { details, linking: details.linking!, warnings };
    }
    /** The retired records went this long ago, on the database's clock. */
    const age = (interval = '24 hours') =>
      admin.query(
        `UPDATE core.source_site SET retired_at = now() - $1::interval WHERE retired_at IS NOT NULL`,
        [interval],
      );
    /**
     * The 24 hour rule (Ahmed, 2026-12-15): the site of project p went, and p is still there just before 24 hours;
     * then this walk retires it, and only it.
     */
    async function retiresAfterTheWait(p: string, walk: SourceSiteCatalogue, opts?: SyncOptions) {
      await age('23 hours 59 minutes');
      expect((await sync(walk, opts)).linking.projectsRetired).toBe(0);
      expect(await retired(p)).toBe(false);
      await age();
      const out = await sync(walk, opts);
      expect(out.linking.retiredProjectIds).toEqual([p]);
      expect(await retired(p)).toBe(true);
      return out;
    }
    const reasons = (warnings: CatalogueWarning[]) =>
      warnings.map((w) => ('reason' in w ? w.reason : w.code));

    /** Projects the worker itself creates from these sites (first run: the to-do; second run: the project). */
    async function createFrom(...sites: (string | SourceSite)[]) {
      await sync(complete(...sites), { linking: CREATE });
      return sync(complete(...sites), { linking: CREATE });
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
    }
    const projectById = async (id: string): Promise<ProjectRow> =>
      (
        await q<ProjectRow>(
          `SELECT id, name, project_type AS type, latitude::float8 AS lat, longitude::float8 AS lng,
                  location_origin AS lo, type_origin AS ty, retired_at IS NOT NULL AS retired
             FROM core.project WHERE id = $1`,
          [id],
        )
      )[0]!;
    /** The project the worker created from this site. */
    const createdFrom = async (siteId: string): Promise<string> =>
      (
        await q<{ id: string }>(
          `SELECT project_id AS id FROM core.project_source
            WHERE external_id = $1 AND link_method = 'created' ORDER BY linked_at LIMIT 1`,
          [siteId],
        )
      )[0]!.id;
    const retired = async (id: string) => (await projectById(id)).retired;
    const projectCount = async () => (await q(`SELECT 1 FROM core.project`)).length;
    const recordRetired = async (siteId: string) =>
      (
        await q<{ r: boolean }>(
          `SELECT retired_at IS NOT NULL AS r FROM core.source_site WHERE external_id = $1`,
          [siteId],
        )
      )[0]?.r;
    const activeLink = async (siteId: string) =>
      (
        await q<{
          project_id: string;
          link_method: string;
          retired: boolean;
          source_name: string | null;
        }>(
          `SELECT project_id, link_method, retired_at IS NOT NULL AS retired, source_name
             FROM core.project_source WHERE external_id = $1 AND unlinked_at IS NULL`,
          [siteId],
        )
      )[0];
    const todosOf = (siteId: string) =>
      q<{ status: string; reason: string; suggested: string | null }>(
        `SELECT status, payload->>'reason' AS reason, suggested_project_id AS suggested
           FROM integration.link_todo WHERE entity_type = 'site' AND external_id = $1`,
        [siteId],
      );

    // ---- What the admin API does, as nexus_api (apps/api/src/modules/admin-projects) ----

    async function asApi<T>(fn: () => Promise<T>): Promise<T> {
      await admin.query('BEGIN');
      try {
        await admin.query('SET LOCAL ROLE nexus_api');
        const out = await fn();
        await admin.query('COMMIT');
        return out;
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
    }
    const adminProject = (
      name: string,
      fields: { lat?: number; lng?: number; type?: string } = {},
    ) =>
      asApi(
        async () =>
          (
            await q<{ id: string }>(
              `INSERT INTO core.project (name, latitude, longitude, project_type)
               VALUES ($1, $2, $3, $4) RETURNING id`,
              [name, fields.lat ?? null, fields.lng ?? null, fields.type ?? null],
            )
          )[0]!.id,
      );
    const adminEdit = (id: string, set: string, values: unknown[] = []) =>
      asApi(() => q(`UPDATE core.project SET ${set} WHERE id = $1`, [id, ...values]));
    async function adminLink(projectId: string, siteId: string, feedsFields = false) {
      await asApi(async () => {
        const [p] = await q<{ r: Date | null }>(
          `SELECT retired_at AS r FROM core.project WHERE id = $1 FOR UPDATE`,
          [projectId],
        );
        if (p!.r) throw new Error('409 project_retired');
        await q(
          `INSERT INTO core.project_source (project_id, source_system, external_id, linked_by, feeds_fields)
           VALUES ($1, 'datoms', $2, $3, $4)`,
          [projectId, siteId, adminUser, feedsFields],
        );
        await q(
          `UPDATE integration.link_todo SET status = 'linked', resolved_by = $2, resolved_at = now()
            WHERE entity_type = 'site' AND external_id = $1 AND status <> 'linked'`,
          [siteId, adminUser],
        );
      });
    }
    const adminUnlink = (siteId: string) =>
      asApi(async () => {
        await q(
          `UPDATE core.project_source SET unlinked_at = now(), unlinked_by = $2, feeds_fields = false
            WHERE external_id = $1 AND unlinked_at IS NULL`,
          [siteId, adminUser],
        );
        await q(
          `UPDATE integration.link_todo SET status = 'open', resolved_by = NULL, resolved_at = NULL
            WHERE entity_type = 'site' AND external_id = $1 AND status = 'linked'`,
          [siteId],
        );
      });
    async function adminMove(siteId: string, toProject: string) {
      await adminUnlink(siteId);
      await adminLink(toProject, siteId);
    }
    /** Restore: the API refuses it (409) while a `created` link is in force, so the admin unlinks it first. */
    async function adminRestore(projectId: string, createdSite: string) {
      await adminUnlink(createdSite);
      await adminEdit(projectId, 'retired_at = NULL');
    }
    const dismiss = (siteId: string) =>
      asApi(() =>
        q(
          `UPDATE integration.link_todo SET status = 'ignored', resolved_by = $2, resolved_at = now()
            WHERE entity_type = 'site' AND external_id = $1`,
          [siteId, adminUser],
        ),
      );
    const setCap = (n: number) =>
      admin.query(
        `UPDATE core.setting SET value = $1::jsonb WHERE key = 'catalogue.retire_max_sites_per_run'`,
        [JSON.stringify(n)],
      );

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      db = createDatabase({
        url: testDb.adminUrl,
        applicationName: 'qa-d21-06f-worker',
        sessionRole: 'nexus_worker',
        poolMax: 2,
      });
      repo = new KyselyCatalogueRepository(db);
      adminUser = (
        await q<{ id: string }>(
          `INSERT INTO access.app_user (entra_oid, tenant_id, email, display_name)
           VALUES (gen_random_uuid(), gen_random_uuid(), 'qa-d21-06f@example.test', 'QA admin') RETURNING id`,
        )
      )[0]!.id;
    });
    afterAll(async () => {
      await db?.destroy();
      await admin?.end();
      await testDb?.drop();
    });
    beforeEach(async () => {
      clock = Date.now();
      await admin.query(
        `TRUNCATE core.source_site, core.asset, core.asset_project_period, core.project_source,
                  integration.sync_run, integration.link_todo, integration.cursor, integration.api_call
         RESTART IDENTITY CASCADE`,
      );
      await admin.query(`DELETE FROM core.project`);
      await setCap(1);
    });

    it('the worker connection really runs as nexus_worker', async () => {
      const rows = await db
        .selectNoFrom((eb) => eb.fn<string>('current_setting', [eb.val('role')]).as('role'))
        .execute();
      expect(rows).toEqual([{ role: 'nexus_worker' }]);
    });

    // ---- A project with a live site is never retired ----

    describe('a live site keeps its project', () => {
      /**
       * A bug this QA found, since fixed (`NO_SITE_LEFT`, site-linker.ts). The link of a site that came back stays
       * retired until a run RESOLVES the site. So when the run that listed it again failed in the asset walk, and the
       * site is missing from the next walk (its first miss: not due, its record stays active), the project was retired
       * although one of its sites is alive, and the worker never un-retires it.
       */
      it('a site that came back in a run whose asset walk failed still keeps its project', async () => {
        await createFrom('S1', 'S2', 'K');
        const p = await createdFrom('S1');
        await adminMove('S2', p); // P has two sites: S1 (created) and S2 (admin)
        await sync(complete('S1', 'K')); // S2 miss 1
        await sync(complete('S1', 'K')); // S2 miss 2: its record and link retire; S1 keeps P
        expect(await recordRetired('S2')).toBe(true);
        expect(await retired(p)).toBe(false);

        await sync(complete('K')); // S1 miss 1
        // S2 is back and S1 is due (miss 2), but the asset walk of this run fails (a 5xx): S2's record is active again,
        // its link is not yet.
        await expect(
          sync(complete('S2', 'K'), { assets: new Error('HTTP 503') }),
        ).rejects.toThrow();
        expect(await recordRetired('S1')).toBe(true);
        expect(await recordRetired('S2')).toBe(false);
        expect(await retired(p)).toBe(false);
        // One walk without S2: its first miss. Its record stays active, so S2 is a live site of P.
        await age(); // S1 went a day ago: only S2 keeps P
        await sync(complete('K'));
        expect(await recordRetired('S2')).toBe(false);
        expect(await retired(p)).toBe(false);
        // And it is listed again in the next run.
        await sync(complete('S2', 'K'));
        expect(await retired(p)).toBe(false);
        expect(await activeLink('S2')).toMatchObject({ project_id: p, retired: false });
      });

      it('a site that flaps (gone for one walk, back, gone again) never retires anything', async () => {
        await createFrom(site('S1', PLANT), 'K');
        const p = await createdFrom('S1');
        for (let i = 0; i < 5; i++) {
          expect((await sync(complete('K'))).linking.projectsRetired).toBe(0);
          expect((await sync(complete(site('S1', PLANT), 'K'))).linking.projectsRetired).toBe(0);
        }
        expect(await projectById(p)).toMatchObject({ retired: false, type: 'Plant', lat: 25.1 });
        expect(await activeLink('S1')).toMatchObject({ retired: false });
      });

      it('failed pages, a refused key, errors and empty lists between complete walks count no miss', async () => {
        await createFrom('S1', 'K');
        const p = await createdFrom('S1');
        await sync(complete('K')); // the only miss
        for (let i = 0; i < 2; i++) {
          for (const walk of [incomplete('K'), forbidden(), new Error('503')]) {
            expect((await sync(walk)).linking).toMatchObject({
              projectsRetired: 0,
              linksRetired: 0,
            });
          }
        }
        await sync(complete('S1', 'K')); // the key works again and lists it
        await sync(complete('K')); // a first miss again
        expect(await retired(p)).toBe(false);
        expect(await recordRetired('S1')).toBe(false);
        // Empty answers, many of them, retire nothing at all.
        for (let i = 0; i < 4; i++) {
          const { warnings, linking } = await sync(complete());
          expect(reasons(warnings)).toEqual(['empty_walk']);
          expect(linking).toMatchObject({ projectsRetired: 0, linksRetired: 0 });
        }
        for (const table of ['core.project', 'core.source_site', 'core.project_source'])
          expect(await q(`SELECT 1 FROM ${table} WHERE retired_at IS NOT NULL`)).toEqual([]);
      });

      /** Q131 (Ahmed, 2026-12-15): an empty list counts for nothing. It is still recorded as `empty_walk`. */
      it('Q131: empty lists are no miss: with one real miss nothing retires', async () => {
        await createFrom('S1', 'K');
        for (let i = 0; i < 3; i++)
          expect(reasons((await sync(complete())).warnings)).toEqual(['empty_walk']);
        const { details, linking } = await sync(complete('K')); // the first list that really misses S1
        expect(details.sites?.retired).toBe(0);
        expect(linking.projectsRetired).toBe(0);
        for (let i = 0; i < 3; i++) await sync(complete());
        expect(await recordRetired('S1')).toBe(false);
        expect(await activeLink('S1')).toMatchObject({ retired: false });
      });

      it('Q131: empty lists between two real misses do not reset the count either: the second one retires', async () => {
        await createFrom('S1', 'K');
        const p = await createdFrom('S1');
        expect((await sync(complete('K'))).details.sites?.retired).toBe(0); // real miss 1
        for (let i = 0; i < 3; i++) {
          const { details, warnings } = await sync(complete());
          expect(details.sites).toMatchObject({ complete: true, listed: 0, retired: 0 });
          expect(reasons(warnings)).toEqual(['empty_walk']);
        }
        expect(await recordRetired('S1')).toBe(false);
        expect((await sync(complete('K'))).details.sites?.retired).toBe(1); // real miss 2
        await retiresAfterTheWait(p, complete('K'));
      });

      it('a list that shrinks sharply retires nothing; when it recovers only the site still gone retires', async () => {
        const all = ['S1', 'S2', 'S3', 'S4', 'S5', 'K'];
        await createFrom(...all);
        for (let i = 0; i < 4; i++) {
          const { warnings, linking } = await sync(complete('K'));
          expect(reasons(warnings)).toEqual(i === 0 ? [] : ['over_cap']);
          expect(linking).toMatchObject({ projectsRetired: 0, linksRetired: 0 });
        }
        const back = await sync(complete('S2', 'S3', 'S4', 'S5', 'K'));
        expect(back.details.sites?.retired).toBe(1);
        expect(back.linking.projectsRetired).toBe(0);
        await retiresAfterTheWait(await createdFrom('S1'), complete('S2', 'S3', 'S4', 'S5', 'K'));
        for (const id of all) expect(await retired(await createdFrom(id))).toBe(id === 'S1');
      });

      it('two sites: either one alone keeps the project; only when both are gone it retires', async () => {
        await createFrom('S1', 'S2', 'K');
        const p = await createdFrom('S1');
        const emptied = await createdFrom('S2');
        await adminMove('S2', p);
        for (let i = 0; i < 4; i++) await sync(complete('S2', 'K'));
        await age(); // S1 alone would be enough by now
        await sync(complete('S2', 'K'));
        expect(await activeLink('S1')).toMatchObject({ retired: true });
        expect(await retired(p)).toBe(false);
        // The created one comes back: its link is in force again, nothing was hidden.
        await sync(complete('S1', 'S2', 'K'));
        expect(await activeLink('S1')).toMatchObject({ project_id: p, retired: false });
        // Now the admin-linked one goes; S1 keeps the project.
        for (let i = 0; i < 3; i++) await sync(complete('S1', 'K'));
        expect(await activeLink('S2')).toMatchObject({ retired: true });
        expect(await retired(p)).toBe(false);
        // Both gone.
        await sync(complete('K'));
        await sync(complete('K'));
        await retiresAfterTheWait(p, complete('K'));
        // The project S2 was moved away from has no link in force: the admin emptied it, the worker leaves it.
        expect(await retired(emptied)).toBe(false);
      });

      it('sites an admin swapped between two created projects never retire either project', async () => {
        await createFrom('S1', 'S2', 'K');
        const p1 = await createdFrom('S1');
        const p2 = await createdFrom('S2');
        await adminUnlink('S1');
        await adminUnlink('S2');
        await adminLink(p2, 'S1');
        await adminLink(p1, 'S2');
        await setCap(5);
        for (let i = 0; i < 4; i++) await sync(complete('K'));
        expect(await recordRetired('S1')).toBe(true);
        expect(await recordRetired('S2')).toBe(true);
        await age();
        await sync(complete('K'));
        expect([await retired(p1), await retired(p2)]).toEqual([false, false]);
      });

      it('a site an admin unlinked and linked again to its own project is an admin link: never retired', async () => {
        await createFrom('S1', 'K');
        const p = await createdFrom('S1');
        await adminMove('S1', p);
        for (let i = 0; i < 4; i++) await sync(complete('K'));
        await age();
        await sync(complete('K'));
        expect(await activeLink('S1')).toMatchObject({ link_method: 'admin', retired: true });
        expect(await retired(p)).toBe(false);
      });

      it('an active link of another source system keeps the project, also with the same id text', async () => {
        await q(
          `INSERT INTO core.source_system (code, name) VALUES ('qa_other', 'QA other') ON CONFLICT DO NOTHING`,
        );
        await createFrom('S1', 'K');
        const p = await createdFrom('S1');
        await q(
          `INSERT INTO core.project_source (project_id, source_system, external_id, linked_by)
           VALUES ($1, 'qa_other', 'S1', $2)`,
          [p, adminUser],
        );
        for (let i = 0; i < 4; i++) await sync(complete('K'));
        expect(await recordRetired('S1')).toBe(true);
        await age();
        await sync(complete('K'));
        expect(
          await q(`SELECT retired_at FROM core.project_source WHERE source_system = 'qa_other'`),
        ).toEqual([{ retired_at: null }]);
        expect(await retired(p)).toBe(false);
      });

      it('a run that fails after the site retired leaves the project; a site back in the next run saves it', async () => {
        await createFrom('S1', 'K');
        const p = await createdFrom('S1');
        await sync(complete('K'));
        await expect(sync(complete('K'), { assets: new Error('HTTP 503') })).rejects.toThrow();
        expect(await recordRetired('S1')).toBe(true);
        expect(await retired(p)).toBe(false);
        await age(); // due: without S1 the next walk would retire it
        const { linking } = await sync(complete('S1', 'K'));
        expect(linking).toMatchObject({ reappeared: 1, projectsRetired: 0 });
        expect(await retired(p)).toBe(false);
      });

      /** Q130 (Ahmed, 2026-12-15): live equipment of another site keeps the project, and the admin is told. */
      it('Q130: a live asset an admin assigned keeps the project; once it is moved away the project retires', async () => {
        await createFrom('S1', 'K');
        const p = await createdFrom('S1');
        const assets = [asset('qa-live', 'K')];
        await q(
          `INSERT INTO core.asset (source_system, external_id, name, project_id)
           VALUES ('datoms', 'qa-live', 'x', $1)`,
          [p],
        );
        await sync(complete('S1', 'K'), { assets });
        await sync(complete('K'), { assets });
        await sync(complete('K'), { assets });
        await age();
        for (let i = 0; i < 2; i++)
          expect((await sync(complete('K'), { assets })).linking.projectsRetired).toBe(0);
        expect(
          await q(`SELECT project_id, retired_at FROM core.asset WHERE external_id = 'qa-live'`),
        ).toEqual([{ project_id: p, retired_at: null }]);
        expect(await retired(p)).toBe(false);
        expect(await todosOf('S1')).toEqual([
          { status: 'open', reason: 'project_has_equipment', suggested: null },
        ]);
        await asApi(async () =>
          q(`UPDATE core.asset SET project_id = $1 WHERE external_id = 'qa-live'`, [
            await createdFrom('K'),
          ]),
        );
        expect((await sync(complete('K'), { assets })).linking.retiredProjectIds).toEqual([p]);
        expect(await todosOf('S1')).toMatchObject([{ status: 'linked' }]);
      });
    });

    // ---- A replaced id ----

    it('a replaced id the admin links: the project lives on with what the admin set, no twin', async () => {
      await createFrom(site('OLD', { ...PLANT, name: 'Creek Tower' }), 'K');
      const p = await createdFrom('OLD');
      await adminEdit(p, 'name = $2, latitude = 24, longitude = 54', ['Creek Tower East']);
      const fresh = site('NEW', { ...DEPOT, name: 'Creek Tower' });
      await sync(complete(fresh, 'K'));
      expect(await todosOf('NEW')).toMatchObject([{ status: 'open' }]);
      await adminLink(p, 'NEW');
      for (let i = 0; i < 4; i++) await sync(complete(fresh, 'K'), { linking: CREATE });
      expect(await activeLink('OLD')).toMatchObject({ retired: true });
      expect(await projectById(p)).toMatchObject({
        retired: false,
        name: 'Creek Tower East',
        lat: 24,
        lng: 54,
        type: 'Plant', // an admin link does not feed by default
      });
      expect(await projectCount()).toBe(2);
    });

    it('a replaced id nobody links: the old project retires, the new site becomes its own project once', async () => {
      await createFrom(site('OLD', { name: 'Creek Tower' }), 'K');
      const p = await createdFrom('OLD');
      const fresh = site('NEW', { name: 'Creek Tower' });
      await sync(complete(fresh, 'K'), { linking: CREATE });
      // While the old project is there, the admin is told which project blocks the name.
      expect(await todosOf('NEW')).toEqual([
        { status: 'open', reason: 'name_match_blocked', suggested: p },
      ]);
      await sync(complete(fresh, 'K'), { linking: CREATE });
      expect(await recordRetired('OLD')).toBe(true);
      expect(await retired(p)).toBe(false);
      expect(await projectCount()).toBe(2); // no twin while the old one is there
      await age();
      const counts: number[] = [];
      for (let i = 0; i < 4; i++) {
        await sync(complete(fresh, 'K'), { linking: CREATE });
        counts.push(await projectCount());
      }
      expect(await retired(p)).toBe(true);
      expect(counts).toEqual([2, 3, 3, 3]);
      expect(await todosOf('NEW')).toMatchObject([{ status: 'linked' }]);
    });

    // ---- A restored project ----

    it('a restored project stays restored while its site stays away, comes back, is linked and goes again', async () => {
      await createFrom(site('S1', PLANT), 'K');
      const p = await createdFrom('S1');
      await sync(complete('K'));
      await sync(complete('K'));
      await retiresAfterTheWait(p, complete('K'));
      await adminRestore(p, 'S1');
      const everything = { linking: { ...CREATE, nameMatch: 'auto' as const } };
      for (let i = 0; i < 3; i++) await sync(complete('K'), everything);
      for (let i = 0; i < 3; i++) await sync(complete(site('S1', DEPOT), 'K'), everything);
      // The admin unlinked it, so it is offered, never linked or created on its own.
      expect(await activeLink('S1')).toBeUndefined();
      expect(await todosOf('S1')).toMatchObject([{ status: 'open' }]);
      expect(await projectCount()).toBe(2);
      await adminLink(p, 'S1');
      await sync(complete(site('S1', DEPOT), 'K'));
      for (let i = 0; i < 4; i++) await sync(complete('K'));
      await age();
      await sync(complete('K'));
      expect(await activeLink('S1')).toMatchObject({ retired: true });
      expect(await projectById(p)).toMatchObject({ retired: false, type: 'Plant', lat: 25.1 });
    });

    it('a retired project stays retired and unwritten while its site comes back with new values', async () => {
      await createFrom(site('S1', PLANT), 'K');
      const p = await createdFrom('S1');
      await sync(complete('K'));
      await sync(complete('K'));
      await retiresAfterTheWait(p, complete('K'));
      const version = `SELECT xmin::text, updated_at, retired_at FROM core.project WHERE id = $1`;
      const before = await q(version, [p]);
      for (let i = 0; i < 3; i++) {
        const { linking } = await sync(complete(site('S1', DEPOT), 'K'), { linking: CREATE });
        expect(linking).toMatchObject({ fieldsFed: 0, created: 0, projectsRetired: 0 });
      }
      expect(await retired(p)).toBe(true);
      expect(await q(version, [p])).toEqual(before);
      expect(await todosOf('S1')).toEqual([
        { status: 'open', reason: 'project_retired', suggested: null },
      ]);
    });

    // ---- Field owners ----

    describe('what an admin set survives', () => {
      it('an admin project: matched, linked with feeding on, its site gone and back: the row is never written', async () => {
        const p = await adminProject('Site S1', { lat: 24, lng: 54, type: 'Tower' });
        const bare = await adminProject('Bare'); // empty fields are the admin's too
        const version = `SELECT xmin::text, id FROM core.project WHERE id IN ($1, $2) ORDER BY id`;
        const before = await q(version, [p, bare]);
        const walk = () => complete(site('S1', PLANT), site('S2', PLANT), 'K');
        await sync(walk(), { linking: CREATE });
        await adminLink(p, 'S1', true);
        await adminLink(bare, 'S2', true);
        await sync(walk());
        await setCap(5);
        for (let i = 0; i < 3; i++) await sync(complete('K'));
        expect(await recordRetired('S1')).toBe(true);
        for (let i = 0; i < 2; i++) await sync(complete(site('S1', DEPOT), site('S2', DEPOT), 'K'));
        expect(await activeLink('S1')).toMatchObject({ project_id: p, retired: false });
        expect(await projectById(p)).toMatchObject({ lat: 24, type: 'Tower', name: 'Site S1' });
        expect(await q(version, [p, bare])).toEqual(before);
      });

      it('a name an admin gave a created project survives feeding, a new source name, going and coming back', async () => {
        await createFrom(site('S1', PLANT), 'S9', 'K');
        const p = await createdFrom('S1');
        await adminMove('S9', p);
        await adminEdit(p, 'name = $2', ['Admin name']);
        await sync(complete(site('S1', { ...DEPOT, name: 'Renamed at source' }), 'S9', 'K'));
        expect(await projectById(p)).toMatchObject({
          name: 'Admin name',
          type: 'Depot',
          lat: 24.4,
        });
        for (let i = 0; i < 2; i++) await sync(complete('S9', 'K'));
        expect(await activeLink('S1')).toMatchObject({ retired: true });
        await sync(complete(site('S1', { ...PLANT, name: 'Third name' }), 'S9', 'K'));
        expect(await projectById(p)).toMatchObject({
          name: 'Admin name',
          type: 'Plant',
          lat: 25.1,
        });
        expect(await activeLink('S1')).toMatchObject({ source_name: 'Third name' });
      });

      it('an admin-set type and position survive the site going and coming back', async () => {
        await createFrom(site('S1', PLANT), 'S9', 'K');
        const p = await createdFrom('S1');
        await adminMove('S9', p);
        await adminEdit(p, `project_type = 'Villa', latitude = 24, longitude = 54`);
        for (let i = 0; i < 2; i++) await sync(complete('S9', 'K'));
        expect(await recordRetired('S1')).toBe(true);
        for (let i = 0; i < 2; i++) await sync(complete(site('S1', DEPOT), 'S9', 'K'));
        expect(await projectById(p)).toMatchObject({
          type: 'Villa',
          ty: 'admin',
          lat: 24,
          lng: 54,
          lo: 'admin',
          retired: false,
        });
      });

      it('a field an admin cleared stays empty', async () => {
        await createFrom(site('S1', PLANT), 'K');
        const p = await createdFrom('S1');
        await adminEdit(p, 'latitude = NULL, longitude = NULL, project_type = NULL');
        for (const over of [PLANT, DEPOT, {}]) {
          expect((await sync(complete(site('S1', over), 'K'))).linking.fieldsFed).toBe(0);
        }
        expect(await projectById(p)).toMatchObject({ type: null, lat: null, lng: null });
      });

      it('nulls never erase, in any mix, and a name the source stops giving is kept', async () => {
        await createFrom(site('S1', PLANT), 'K');
        const p = await createdFrom('S1');
        const mixes: Partial<SourceSite>[] = [
          {},
          { siteTypeId: '12' },
          { siteTypeName: 'Plant' },
          { latitude: 25.1, longitude: 55.2 },
        ];
        for (const over of mixes) {
          const { linking } = await sync(complete({ externalId: 'S1', ...over }, 'K'));
          expect(linking.fieldsFed).toBe(0);
          expect(await projectById(p)).toMatchObject({
            name: 'Site S1',
            type: 'Plant',
            lat: 25.1,
            lng: 55.2,
          });
        }
        expect(await activeLink('S1')).toMatchObject({ source_name: 'Site S1' });
        // A refused key: the stored record feeds nothing new and clears nothing.
        expect((await sync(forbidden())).linking.fieldsFed).toBe(0);
        // Zero is a value the source gave, not "missing".
        await sync(complete(site('S1', { latitude: 0, longitude: 0 }), 'K'));
        expect(await projectById(p)).toMatchObject({ lat: 0, lng: 0, type: 'Plant' });
      });
    });

    // ---- To-dos ----

    describe('the to-do of a site over many runs', () => {
      const naming = [asset('qa-a1', 'S1')];

      it('one item per site: the right reason at every step, closed when the site is back', async () => {
        const seen: string[] = [];
        const step = async (
          walk: SourceSiteCatalogue | Error,
          linking?: Partial<LinkingSettings>,
        ) => {
          await sync(walk, { assets: naming, ...(linking ? { linking } : {}) });
          const rows = await todosOf('S1');
          expect(rows).toHaveLength(1);
          seen.push(`${rows[0]!.status}:${rows[0]!.reason}`);
        };
        await step(complete('S1', 'S9', 'K'), CREATE);
        await step(complete('S1', 'S9', 'K'), CREATE); // created
        await adminMove('S9', await createdFrom('S1'));
        await step(complete('S9', 'K')); // miss 1: the asset still names it, the link stands
        for (let i = 0; i < 3; i++) await step(complete('S9', 'K')); // retired: asked once
        await step(complete('S1', 'S9', 'K')); // back
        await step(complete('S9', 'K'));
        await step(complete('S9', 'K')); // gone again: asked again
        await step(forbidden());
        await step(complete('S1', 'S9', 'K'));
        expect(seen).toEqual([
          'open:site_not_linked',
          'linked:site_not_linked',
          'linked:site_not_linked',
          'open:site_retired',
          'open:site_retired',
          'open:site_retired',
          'linked:site_retired',
          'linked:site_retired',
          'open:site_retired',
          'open:site_retired',
          'linked:site_retired',
        ]);
      });

      it('a dismissed item of a retired site stays dismissed through every later run, also when the site returns', async () => {
        await sync(complete('S1', 'S9', 'K'), { assets: naming, linking: CREATE });
        await sync(complete('S1', 'S9', 'K'), { assets: naming, linking: CREATE });
        await adminMove('S9', await createdFrom('S1'));
        for (let i = 0; i < 2; i++) await sync(complete('S9', 'K'), { assets: naming });
        expect(await todosOf('S1')).toMatchObject([{ status: 'open', reason: 'site_retired' }]);
        await dismiss('S1');
        const version = `SELECT xmin::text, status FROM integration.link_todo WHERE external_id = 'S1'`;
        const before = await q(version);
        for (const walk of [
          complete('S9', 'K'),
          incomplete('K'),
          forbidden(),
          complete('S1', 'S9', 'K'),
          complete('S9', 'K'),
          complete('S9', 'K'),
          complete('S9', 'K'),
        ]) {
          await sync(walk, { assets: naming });
          expect(await q(version)).toEqual(before);
        }
      });

      it('a dismissed unlinked site is never linked, created or asked again when it goes and returns', async () => {
        const all: Partial<LinkingSettings> = { ...CREATE, nameMatch: 'auto' };
        await sync(complete('S1', 'K'), { assets: naming });
        await dismiss('S1');
        for (const walk of [
          complete('K'),
          complete('K'),
          complete('K'),
          complete('S1', 'K'),
          complete('S1', 'K'),
        ]) {
          await sync(walk, { assets: naming, linking: all });
          expect(await todosOf('S1')).toMatchObject([{ status: 'ignored' }]);
        }
        expect(await activeLink('S1')).toBeUndefined();
      });

      it('site and project retired: site_retired, then project_retired when the site is back; dismissed there, silent', async () => {
        await sync(complete('S1', 'K'), { assets: naming, linking: CREATE });
        await sync(complete('S1', 'K'), { assets: naming, linking: CREATE });
        const p = await createdFrom('S1');
        for (let i = 0; i < 2; i++) await sync(complete('K'), { assets: naming });
        // The asset is of the site that went: it does not keep the project (Q130).
        await retiresAfterTheWait(p, complete('K'), { assets: naming });
        expect(await todosOf('S1')).toMatchObject([{ status: 'open', reason: 'site_retired' }]);
        await sync(complete('S1', 'K'), { assets: naming });
        expect(await todosOf('S1')).toMatchObject([{ status: 'open', reason: 'project_retired' }]);
        await dismiss('S1');
        for (const walk of [
          complete('S1', 'K'),
          complete('K'),
          complete('K'),
          complete('S1', 'K'),
        ]) {
          await sync(walk, { assets: naming });
          expect(await todosOf('S1')).toMatchObject([
            { status: 'ignored', reason: 'project_retired' },
          ]);
        }
      });
    });

    // ---- Caps ----

    describe('per-run caps', () => {
      it('creation: at most the cap per run; the rest wait in the list and follow with their own fields', async () => {
        const sites = ['S1', 'S2', 'S3', 'S4', 'S5'].map((id, i) =>
          site(id, { ...PLANT, latitude: 25 + i / 10 }),
        );
        const linking = { ...CREATE, maxProjectsCreatedPerRun: 2 };
        const made: number[] = [];
        const capped: unknown[] = [];
        for (let run = 0; run < 5; run++) {
          const r = await sync(complete(...sites), { linking });
          made.push(r.linking.created);
          capped.push(r.warnings.map((w) => ('count' in w ? w.count : w.code)));
          const open = await q(
            `SELECT 1 FROM integration.link_todo WHERE entity_type = 'site' AND status = 'open'`,
          );
          expect(open.length).toBe(5 - made.reduce((a, b) => a + b, 0));
        }
        expect(made).toEqual([0, 2, 2, 1, 0]);
        expect(capped).toEqual([[], [3], [1], [], []]);
        for (const [i, s] of sites.entries()) {
          expect(await projectById(await createdFrom(s.externalId))).toMatchObject({
            type: 'Plant',
            lat: 25 + i / 10,
          });
        }
      });

      it('sites: more due than the cap retires no record, link or project; at the cap all go together, the projects a day later', async () => {
        await createFrom('S1', 'S2', 'S3', 'K');
        await setCap(2);
        await sync(complete('K'));
        for (let i = 0; i < 2; i++) {
          const { warnings, linking, details } = await sync(complete('K'));
          expect(warnings).toMatchObject([{ reason: 'over_cap', wouldRetire: 3, maxPerRun: 2 }]);
          expect(details.sites?.retired).toBe(0);
          expect(linking).toMatchObject({ linksRetired: 0, projectsRetired: 0 });
          for (const id of ['S1', 'S2', 'S3'])
            expect(await activeLink(id)).toMatchObject({ retired: false });
        }
        await setCap(3);
        const { linking, details } = await sync(complete('K'));
        expect(details.sites?.retired).toBe(3);
        expect(linking.projectsRetired).toBe(0);
        for (const id of ['S1', 'S2', 'S3'])
          expect(await retired(await createdFrom(id))).toBe(false);
        await age();
        expect((await sync(complete('K'))).linking.projectsRetired).toBe(3);
      });

      it('projects left over by the cap wait for the next runs; a site that returns meanwhile keeps its project', async () => {
        // Three records already retired behind links still in force (what the version before D21-06f could leave).
        await createFrom('S1', 'S2', 'S3', 'K');
        // On the database's clock, like the links: a link made before its record was retired.
        await q(`UPDATE core.source_site SET retired_at = now() WHERE external_id LIKE 'S%'`);
        // The links of retired records are NOT capped (docs/07 section 6 caps the projects); the projects are.
        const links = await sync(complete('K'));
        expect(links.linking).toMatchObject({ linksRetired: 3, projectsRetired: 0 });
        for (const id of ['S1', 'S2', 'S3'])
          expect(await retired(await createdFrom(id))).toBe(false);
        await age();
        const first = await sync(complete('K'));
        expect(first.linking).toMatchObject({ linksRetired: 0, projectsRetired: 1 });
        const left: string[] = [];
        for (const id of ['S1', 'S2', 'S3'])
          if (!(await retired(await createdFrom(id)))) left.push(id);
        expect(left).toHaveLength(2);
        const [back, gone] = left as [string, string];
        const second = await sync(complete(back, 'K'));
        expect(second.linking).toMatchObject({
          reappeared: 1,
          linksRetired: 0,
          projectsRetired: 1,
        });
        expect(await retired(await createdFrom(gone))).toBe(true);
        for (let i = 0; i < 3; i++) await sync(complete(back, 'K'));
        expect(await retired(await createdFrom(back))).toBe(false);
        expect(await activeLink(back)).toMatchObject({ retired: false });
      });
    });

    // ---- The same run twice ----

    it('the same run twice: the second writes no project, link, to-do, period or audit row and no field', async () => {
      // A bit of everything: fed, admin-owned, admin-linked, suggested, dismissed, retired behind a named site.
      const assets = [asset('qa-a1', 'S1'), asset('qa-a2', 'GONE'), asset('qa-a3', 'NOWHERE')];
      const walk = (...extra: string[]) =>
        complete(site('S1', PLANT), site('S2', DEPOT), 'S3', 'S4', 'K', ...extra);
      await sync(walk('GONE'), { assets, linking: CREATE });
      await dismiss('S4');
      await dismiss('NOWHERE');
      await sync(walk('GONE'), { assets, linking: CREATE });
      await adminEdit(await createdFrom('S2'), 'latitude = 24, longitude = 54');
      await adminMove('S3', await createdFrom('S1'));
      await sync(walk(), { assets });
      await sync(walk(), { assets });
      expect(await recordRetired('GONE')).toBe(true);
      await retiresAfterTheWait(await createdFrom('GONE'), walk(), { assets });
      await sync(walk(), { assets });

      const snapshot = async () => ({
        projects: await q(`SELECT id, xmin::text, updated_at FROM core.project ORDER BY id`),
        links: await q(`SELECT id, xmin::text, updated_at FROM core.project_source ORDER BY id`),
        todos: await q(`SELECT id, xmin::text FROM integration.link_todo ORDER BY id`),
        periods: await q(`SELECT p::text FROM core.asset_project_period p ORDER BY 1`),
        audit: await q(`SELECT count(*) FROM audit.log`),
        records: await q(
          `SELECT to_jsonb(s) - 'last_seen_at' - 'updated_at' AS r FROM core.source_site s ORDER BY external_id`,
        ),
        assets: await q(
          `SELECT to_jsonb(a) - 'last_seen_at' - 'updated_at' AS r FROM core.asset a ORDER BY external_id`,
        ),
      });
      const before = await snapshot();
      // 10 minutes later: inside the 30-minute bookkeeping window of a link.
      const { linking, details, warnings } = await sync(walk(), { assets, stepMinutes: 10 });
      expect(warnings).toEqual([]);
      expect(details).toMatchObject({ inserted: 0, updated: 0, retired: 0 });
      expect(linking).toMatchObject({
        created: 0,
        autoLinked: 0,
        reappeared: 0,
        assetsPlaced: 0,
        fieldsFed: 0,
        linksRetired: 0,
        projectsRetired: 0,
        links: [],
      });
      expect(await snapshot()).toEqual(before);
      // An hour later only the bookkeeping of the links moves, never a project or a to-do.
      await sync(walk(), { assets });
      expect({ ...(await snapshot()), links: [] }).toEqual({ ...before, links: [] });
    });

    // ---- Fixtures through the real client ----

    it('fixtures: projects carry exactly what the site list gives; no status, type or label is invented', async () => {
      const labels = async () => ({
        types: await q(`SELECT code, display_name FROM core.asset_type ORDER BY code`),
        statuses: await q(`SELECT s::text FROM telemetry.status_map s ORDER BY 1`),
      });
      const before = await labels();
      const setCreate = (on: boolean) =>
        q(
          `UPDATE core.setting SET value = $1::jsonb WHERE key = 'linking.create_projects_for_new_sites'`,
          [String(on)],
        );
      await setCreate(true);
      try {
        const calls = new ApiCallLog(db);
        const connector = new WorkerConnector(
          () => Promise.resolve(1),
          (maxShare) =>
            createDatomsConnector({
              env: { DATOMS_LIVE: 'false' },
              maxShare,
              maxShareCeiling: 1,
              callStore: calls,
              pageSizes: new CursorPageSizeStore(db),
            }),
          { warn() {} },
          1,
        );
        class QuietMetrics extends Metrics {
          increment(): void {}
        }
        const scheduler = {
          register() {},
          requestEarly: () => 'started',
        } as unknown as SchedulerService;
        const job = new CatalogueSyncJob(db, connector, new QuietMetrics(), scheduler);
        const runs = [await job.run(), await job.run(), await job.run()];
        expect(runs.map((r) => r.linking?.created)).toEqual([0, 5, 0]);
        expect(runs.map((r) => r.linking?.fieldsFed)).toEqual([0, 0, 0]);
        expect(runs.map((r) => r.linking?.projectsRetired)).toEqual([0, 0, 0]);
      } finally {
        await setCreate(false);
      }
      const rows = await q(
        `SELECT s.external_id AS id, p.name, p.project_type AS type, p.latitude::float8 AS lat,
                p.longitude::float8 AS lng, p.state, p.state_origin AS so, p.retired_at
           FROM core.project p JOIN core.project_source s ON s.project_id = p.id ORDER BY s.external_id`,
      );
      const row = (
        id: string,
        name: string,
        type: string | null,
        lat: number | null = null,
        lng: number | null = null,
      ) => ({ id, name, type, lat, lng, state: 'unknown', so: 'source', retired_at: null });
      expect(rows).toEqual([
        row('1270', 'GHAFWOODS', null),
        row('3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8d90', 'Sample Depot', 'Water Treatment Plant'),
        row('4127', 'Pune WTP', 'Water Treatment Plant', 18.52, 73.857),
        row('4130', 'Chakan Plant', 'Manufacturing Plant'),
        row('4133', 'Sample Yard 67', 'Sample Site Type', 18.6, 73.8),
      ]);
      expect(await labels()).toEqual(before);
    });

    // ---- Random histories ----

    /**
     * Seeded random histories of sites going and coming, bad walks and admin actions. After every run: a project is
     * newly retired only when the worker created it, its created link was never unlinked, every site linked to it
     * has been missing from at least the last two complete lists that were not empty (Q131) and its record retired for
     * 24 hours, and no live equipment is left in it (Q130); what an admin set is still there. Some runs fail in the
     * asset walk.
     */
    it.each([1, 2, 3, 4])(
      'random histories never retire or overwrite a project by mistake (seed %i)',
      async (seed) => {
        let state = seed * 7919;
        const rnd = () => {
          state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
          return state / 0x7fffffff;
        };
        const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!;
        const ids = ['S1', 'S2', 'S3', 'S4', 'S5'];
        await createFrom(...ids, 'K');
        const own = await adminProject('Admin own', { lat: 24, lng: 54, type: 'Tower' });
        await setCap(2);
        const up = new Map(ids.map((id) => [id, true]));
        const misses = new Map(ids.map((id) => [id, 0]));
        const adminSet = new Map<string, number>();
        const gone = new Set<string>();
        const log: string[] = [];

        for (let run = 0; run < 50; run++) {
          for (const id of ids) if (rnd() < 0.2) up.set(id, !up.get(id));
          const act = rnd();
          const active = (
            await q<{ id: string }>(
              `SELECT id FROM core.project WHERE retired_at IS NULL ORDER BY name, id`,
            )
          ).map((r) => r.id);
          const id = pick(ids);
          const p = pick(active);
          if (act < 0.12) {
            await adminMove(id, p);
            log.push(`run ${run}: move ${id} to ${p}`);
          } else if (act < 0.16) {
            await adminUnlink(id);
            log.push(`run ${run}: unlink ${id}`);
          } else if (act < 0.24) {
            adminSet.set(p, 20 + run / 100);
            await adminEdit(p, 'latitude = $2, longitude = 54', [20 + run / 100]);
          }
          const listed = [
            ...ids
              .filter((s) => up.get(s))
              .map((s) => site(s, { ...PLANT, latitude: 25 + Math.floor(rnd() * 3) })),
            site('K'),
          ];
          const kind = rnd();
          let walk: SourceSiteCatalogue | Error = complete(...listed);
          if (kind > 0.94) walk = complete();
          else if (kind > 0.88) walk = new Error('503');
          else if (kind > 0.8) walk = forbidden();
          else if (kind > 0.7) walk = incomplete(...listed.filter(() => rnd() < 0.6));
          const trusted = !(walk instanceof Error) && walk.complete && walk.sites.length > 0;
          const failing = rnd() < 0.08;
          // An empty list counts for nothing (Q131), and neither does a run that fails.
          if (trusted && !failing) for (const s of ids) misses.set(s, misses.get(s)! + 1);
          if (!(walk instanceof Error)) for (const s of walk.sites) misses.set(s.externalId, 0);
          const named = ids.filter(() => rnd() < 0.3).map((s) => asset(`qa-${s}`, s));
          if (failing) {
            await expect(sync(walk, { assets: new Error('HTTP 503') })).rejects.toThrow('503');
          } else {
            await sync(walk, { assets: [asset('qa-k', 'K'), ...named] });
          }

          const now = (
            await q<{ id: string }>(`SELECT id FROM core.project WHERE retired_at IS NOT NULL`)
          ).map((r) => r.id);
          for (const was of gone) expect(now).toContain(was); // never un-retired by the worker
          for (const r of now.filter((x) => !gone.has(x))) {
            gone.add(r);
            const context = [`seed ${seed}, run ${run}: project ${r} retired`, ...log].join('\n');
            expect(r, context).not.toBe(own);
            expect(trusted && !failing, context).toBe(true);
            const links = await q<{ external_id: string; link_method: string }>(
              `SELECT external_id, link_method FROM core.project_source
                WHERE project_id = $1 AND unlinked_at IS NULL`,
              [r],
            );
            expect(
              links.map((l) => l.link_method),
              context,
            ).toContain('created');
            for (const l of links)
              expect(misses.get(l.external_id), `${l.external_id}\n${context}`).toBeGreaterThan(1);
            const waiting = `(SELECT s.external_id FROM core.source_site s
              WHERE s.retired_at IS NULL OR s.retired_at > now() - interval '24 hours')`;
            const alive = await q(
              `SELECT external_id FROM core.project_source
                WHERE project_id = $1 AND unlinked_at IS NULL AND external_id IN ${waiting}
               UNION ALL
               SELECT external_id FROM core.asset
                WHERE project_id = $1 AND retired_at IS NULL AND source_site_id IN ${waiting}`,
              [r],
            );
            expect(alive, context).toEqual([]);
          }
          // Sometimes a day passes before the next run.
          if (rnd() < 0.5) await age();
          for (const [x, lat] of adminSet) expect((await projectById(x)).lat).toBeCloseTo(lat, 6);
        }
        expect(await projectById(own)).toMatchObject({ retired: false, type: 'Tower' });
        // The history was rich enough to say something.
        expect(gone.size).toBeGreaterThan(0);
      },
    );
  },
);
