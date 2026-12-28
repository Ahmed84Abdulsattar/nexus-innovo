import { readFileSync } from 'node:fs';
import {
  runCatalogueSync,
  type SourceAsset,
  type SourceCatalogue,
  type SourceConnector,
} from '@nexus/connectors-core';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { DEFAULT_LINKING_SETTINGS, type LinkingSettings } from '@nexus/shared';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';
import { IDENTITY_LOCK_NAME } from '../src/linking/site-linker.js';

/**
 * S3-02 on a real PostgreSQL, writing as the nexus_worker role (so the grants are tested too): site linking
 * (identity, exact name off / suggest / auto, create on / off, ambiguity), asset placement with periods, the
 * shared advisory lock with the admin API, and the 11 GHAFWOODS assets of the recorded 74-asset list.
 */
interface RawFixtureAsset {
  id: string;
  name: string;
  category_name: string | null;
  site_id: string | null;
  site_name: string | null;
}

/** The recorded Asset List (2026-10-22, 74 assets) reduced to the fields linking reads. */
function recordedAssets(): SourceAsset[] {
  const file = new URL(
    '../../../packages/datoms-client/fixtures/assets-list-page1.json',
    import.meta.url,
  );
  const body = JSON.parse(readFileSync(file, 'utf8')) as { body: { data: RawFixtureAsset[] } };
  return body.body.data.map((r) => ({
    externalId: String(r.id),
    name: r.name,
    ...(r.category_name ? { sourceTypeName: r.category_name } : {}),
    ...(r.site_id ? { siteExternalId: r.site_id } : {}),
    sourceSite: r.site_id ? { externalId: r.site_id, name: r.site_name } : null,
  }));
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'site linking in the catalogue sync on PostgreSQL',
  { timeout: 120_000 },
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let adminPool: pg.Pool;
    let db: Database;
    let repo: KyselyCatalogueRepository;
    let clock = 0;

    /**
     * One catalogue run. A site is never linked or created automatically the first time it is seen (its to-do item
     * is written first), so a run with name_match = auto or creation on is preceded by one run with the defaults,
     * unless `prime: false`.
     */
    const sync = async (
      assets: SourceAsset[],
      linking: Partial<LinkingSettings> = {},
      opts: { prime?: boolean } = {},
    ) => {
      const automatic = linking.nameMatch === 'auto' || linking.createProjectsForNewSites === true;
      if (automatic && opts.prime !== false) await runOnce(assets, {});
      return runOnce(assets, linking);
    };
    const runOnce = async (assets: SourceAsset[], linking: Partial<LinkingSettings>) => {
      const catalogue: SourceCatalogue = { assets, total: assets.length, complete: true };
      const connector: Pick<SourceConnector, 'sourceSystem' | 'listAssets'> = {
        sourceSystem: 'datoms',
        listAssets: () => Promise.resolve(catalogue),
      };
      clock += 60_000;
      let tick = 0;
      const base = (await loadCatalogueSettings(db)).retire;
      return runCatalogueSync({
        connector,
        repo,
        settings: { ...base, linking: { ...DEFAULT_LINKING_SETTINGS, ...linking } },
        now: () => new Date(clock + 1_000 * tick++),
      });
    };
    const q = async (text: string, ...args: unknown[]) => (await admin.query(text, args)).rows;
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
    /** An active link made by a seed or an admin, as the identity rule reads it. */
    const linkSite = async (projectId: string, siteId: string, method = 'created') =>
      q(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
         VALUES ($1, 'datoms', $2, $3, false)`,
        projectId,
        siteId,
        method,
      );
    const siteTodo = async (siteId: string) =>
      (
        await q(
          `SELECT status, suggested_project_id, payload FROM integration.link_todo
            WHERE entity_type = 'site' AND external_id = $1`,
          siteId,
        )
      )[0] as
        | { status: string; suggested_project_id: string | null; payload: Record<string, unknown> }
        | undefined;
    const projectsNamed = async (name: string): Promise<number> =>
      (
        (
          await q(
            `SELECT count(*)::int AS n FROM core.project WHERE core.normalise_name(name) = core.normalise_name($1)`,
            name,
          )
        )[0] as { n: number }
      ).n;
    const links = async (siteId: string) =>
      (await q(
        `SELECT project_id, link_method, feeds_fields, linked_by, source_name, unlinked_at
           FROM core.project_source WHERE source_system = 'datoms' AND external_id = $1 ORDER BY linked_at`,
        siteId,
      )) as {
        project_id: string;
        link_method: string;
        feeds_fields: boolean;
        linked_by: string | null;
        source_name: string | null;
        unlinked_at: Date | null;
      }[];
    const assetProject = async (externalId: string): Promise<string | null> =>
      (
        (
          await q(
            `SELECT project_id FROM core.asset WHERE source_system = 'datoms' AND external_id = $1`,
            externalId,
          )
        )[0] as { project_id: string | null }
      ).project_id;

    const GHAF = { externalId: '1270', name: 'GHAFWOODS' };
    const ghafAsset = (id: string): SourceAsset => ({
      externalId: id,
      name: `Gen ${id}`,
      siteExternalId: GHAF.externalId,
      sourceSite: GHAF,
    });

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      adminPool = new pg.Pool({ connectionString: testDb.adminUrl, max: 8 });
      // DROP DATABASE ... WITH (FORCE) ends every session of the test database. An idle client of this pool that is
      // still closing then gets 57P01, and a pool without an 'error' listener throws it as an uncaught error. The
      // listener logs, so any other error of an idle client is still seen.
      adminPool.on('error', (error) => {
        console.warn(`adminPool: idle client error: ${error.message}`);
      });
      db = createDatabase({
        url: testDb.adminUrl,
        applicationName: 'test',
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
      clock = Date.parse('2026-11-27T08:00:00Z');
      await admin.query(
        `TRUNCATE core.asset, core.asset_project_period, core.project_source, integration.sync_run,
                  integration.link_todo RESTART IDENTITY CASCADE`,
      );
      await admin.query(`DELETE FROM core.project`);
    });

    describe('identity', () => {
      it('the 11 GHAFWOODS assets of the 74-asset recording join the project once a link exists', async () => {
        const assets = recordedAssets();
        expect(assets).toHaveLength(74);
        expect(assets.filter((a) => a.sourceSite?.name === 'GHAFWOODS')).toHaveLength(11);

        // Before a link exists nothing is guessed: every asset is unassigned and has an open to-do.
        const first = await sync(assets);
        expect(
          (await q(`SELECT count(*)::int AS n FROM core.asset WHERE project_id IS NOT NULL`))[0],
        ).toMatchObject({ n: 0 });
        expect(first.details.linking).toMatchObject({
          sites: 1,
          byIdentity: 0,
          suggested: 0,
          unmatched: 1,
          assetsPlaced: 0,
        });
        expect(await siteTodo('1270')).toMatchObject({
          status: 'open',
          suggested_project_id: null,
          payload: { reason: 'site_not_linked', name: 'GHAFWOODS' },
        });

        // An admin creates the project and registers the DATOMS site id (S3-09). The next run places the assets.
        const project = await makeProject('GHAFWOODS - Phase 1');
        await linkSite(project, '1270', 'created');
        const second = await sync(assets);
        expect(second.details.linking).toMatchObject({
          sites: 1,
          byIdentity: 1,
          assetsPlaced: 11,
          assetsKept: 0,
        });
        const placed = await q(
          `SELECT external_id FROM core.asset WHERE project_id = $1 ORDER BY external_id`,
          project,
        );
        expect(placed).toHaveLength(11);
        expect(
          (await q(`SELECT count(*)::int AS n FROM core.asset WHERE project_id IS NULL`))[0],
        ).toMatchObject({ n: 63 });
        // Each placed asset has exactly one open period on that project.
        expect(
          (
            await q(
              `SELECT count(*)::int AS n FROM core.asset_project_period WHERE project_id = $1`,
              project,
            )
          )[0],
        ).toMatchObject({ n: 11 });
        // Their asset to-dos were resolved; the 63 others keep theirs.
        const todos = await q(
          `SELECT status, count(*)::int AS n FROM integration.link_todo
            WHERE entity_type = 'asset' AND payload->>'reason' IN ('no_site', 'site_not_linked')
            GROUP BY status ORDER BY status`,
        );
        expect(todos).toEqual([
          { status: 'linked', n: 11 },
          { status: 'open', n: 63 },
        ]);
        // The site is known to the source now: its link got first_seen_at, name and payload.
        expect(await links('1270')).toMatchObject([
          { project_id: project, link_method: 'created', source_name: 'GHAFWOODS' },
        ]);

        // A third run changes nothing (no extra periods, no churn).
        const third = await sync(assets);
        expect(third.details.linking).toMatchObject({ byIdentity: 1, assetsPlaced: 0 });
        expect(
          (await q(`SELECT count(*)::int AS n FROM core.asset_project_period`))[0],
        ).toMatchObject({ n: 11 });
      });

      it('an asset an admin took out of its project is not placed again, and one an admin moved stays', async () => {
        const project = await makeProject('Ghafwoods');
        const other = await makeProject('Somewhere else');
        await linkSite(project, '1270');
        await sync([ghafAsset('a1'), ghafAsset('a2'), ghafAsset('a3')]);
        // a1: unassigned by an admin (the project goes, the period was closed). a2: moved to another project.
        await q(`UPDATE core.asset SET project_id = NULL WHERE external_id = 'a1'`);
        await q(`UPDATE core.asset SET project_id = $1 WHERE external_id = 'a2'`, other);
        const run = await sync([ghafAsset('a1'), ghafAsset('a2'), ghafAsset('a3')]);
        expect(await assetProject('a1')).toBeNull();
        expect(await assetProject('a2')).toBe(other);
        expect(await assetProject('a3')).toBe(project);
        expect(run.details.linking).toMatchObject({ assetsPlaced: 0, assetsKept: 1 });
      });

      it('a retired project is never un-retired: the site goes back to the to-do list', async () => {
        const project = await makeProject('Closed site', true);
        await linkSite(project, '1270');
        const run = await sync([ghafAsset('a1')]);
        expect(await assetProject('a1')).toBeNull();
        expect(run.details.linking).toMatchObject({ byIdentity: 0, unmatched: 1, assetsPlaced: 0 });
        expect(await siteTodo('1270')).toMatchObject({
          status: 'open',
          payload: { reason: 'project_retired' },
        });
        expect(
          (await q(`SELECT retired_at FROM core.project WHERE id = $1`, project))[0],
        ).not.toMatchObject({ retired_at: null });
      });

      it('a retired link that comes back is reopened and counted', async () => {
        const project = await makeProject('Ghafwoods');
        await linkSite(project, '1270');
        await q(`UPDATE core.project_source SET retired_at = now() WHERE external_id = '1270'`);
        const run = await sync([ghafAsset('a1')]);
        expect(run.details.linking).toMatchObject({ byIdentity: 1, reappeared: 1 });
        expect(
          (await q(`SELECT retired_at FROM core.project_source WHERE external_id = '1270'`))[0],
        ).toMatchObject({ retired_at: null });
      });

      it('bookkeeping is written on change only: a second run within the hour leaves the link row alone', async () => {
        const project = await makeProject('Ghafwoods');
        await linkSite(project, '1270');
        await sync([ghafAsset('a1')]);
        const before = (await q(
          `SELECT updated_at, last_seen_at FROM core.project_source WHERE external_id = '1270'`,
        )) as { updated_at: Date; last_seen_at: Date }[];
        await sync([ghafAsset('a1')]);
        const after = (await q(
          `SELECT updated_at, last_seen_at FROM core.project_source WHERE external_id = '1270'`,
        )) as { updated_at: Date; last_seen_at: Date }[];
        expect(after[0]!.updated_at).toEqual(before[0]!.updated_at);
        expect(after[0]!.last_seen_at).toEqual(before[0]!.last_seen_at);
      });
    });

    describe('exact name (linking.name_match)', () => {
      it('suggest (the default): a to-do with the suggestion, no link, no placement', async () => {
        const project = await makeProject('  ghafwoods ');
        const run = await sync([ghafAsset('a1')]);
        expect(await links('1270')).toEqual([]);
        expect(await assetProject('a1')).toBeNull();
        expect(await siteTodo('1270')).toMatchObject({
          status: 'open',
          suggested_project_id: project,
          payload: { reason: 'name_match', name: 'GHAFWOODS' },
        });
        expect(run.details.linking).toMatchObject({ suggested: 1, autoLinked: 0, assetsPlaced: 0 });
        // The same run again: still one open item, unchanged.
        await sync([ghafAsset('a1')]);
        expect(
          (
            await q(
              `SELECT count(*)::int AS n FROM integration.link_todo WHERE entity_type = 'site'`,
            )
          )[0],
        ).toMatchObject({ n: 1 });
      });

      it('off: the name is ignored (no suggestion, no link, no project created)', async () => {
        await makeProject('GHAFWOODS');
        const run = await sync([ghafAsset('a1')], {
          nameMatch: 'off',
          createProjectsForNewSites: true,
        });
        expect(await links('1270')).toEqual([]);
        expect(await siteTodo('1270')).toMatchObject({
          suggested_project_id: null,
          payload: { reason: 'site_not_linked' },
        });
        expect(await projectsNamed('GHAFWOODS')).toBe(1);
        expect(run.details.linking).toMatchObject({ created: 0, unmatched: 1 });
      });

      it('auto: links an exact name as auto_name (feeds_fields false, no user), places the assets, closes the to-do', async () => {
        const project = await makeProject('GHAFWOODS');
        // The site was already in the to-do list from an earlier run under suggest.
        await sync([ghafAsset('a1')]);
        expect(await siteTodo('1270')).toMatchObject({ status: 'open' });
        const run = await sync([ghafAsset('a1'), ghafAsset('a2')], {
          nameMatch: 'auto',
          createProjectsForNewSites: false,
        });
        expect(await links('1270')).toMatchObject([
          {
            project_id: project,
            link_method: 'auto_name',
            feeds_fields: false,
            linked_by: null,
            source_name: 'GHAFWOODS',
          },
        ]);
        expect(await assetProject('a1')).toBe(project);
        expect(await assetProject('a2')).toBe(project);
        expect(await siteTodo('1270')).toMatchObject({ status: 'linked' });
        expect(run.details.linking).toMatchObject({ autoLinked: 1, assetsPlaced: 2 });
      });

      it('more than one candidate always gives a to-do without a suggestion, even in auto', async () => {
        const a = await makeProject('GHAFWOODS');
        const b = await makeProject('Ghafwoods');
        const run = await sync([ghafAsset('a1')], {
          nameMatch: 'auto',
          createProjectsForNewSites: true,
        });
        expect(await links('1270')).toEqual([]);
        expect(await assetProject('a1')).toBeNull();
        const todo = await siteTodo('1270');
        expect(todo).toMatchObject({
          suggested_project_id: null,
          payload: { reason: 'ambiguous_name' },
        });
        expect(
          new Set((todo!.payload as { candidateProjectIds: string[] }).candidateProjectIds),
        ).toEqual(new Set([a, b]));
        expect(await projectsNamed('ghafwoods')).toBe(2);
        expect(run.details.linking).toMatchObject({ unmatched: 1, autoLinked: 0, created: 0 });
      });

      it('a retired project of that name is not a candidate', async () => {
        await makeProject('GHAFWOODS', true);
        await sync([ghafAsset('a1')], { nameMatch: 'auto', createProjectsForNewSites: false });
        expect(await links('1270')).toEqual([]);
        expect(await siteTodo('1270')).toMatchObject({ payload: { reason: 'site_not_linked' } });
      });

      it('two DATOMS sites with one name never join one project (both wait as ambiguous)', async () => {
        await makeProject('GHAFWOODS');
        const second = { externalId: '1999', name: 'GHAFWOODS' };
        await sync(
          [
            ghafAsset('a1'),
            { externalId: 'b1', name: 'Gen b1', siteExternalId: '1999', sourceSite: second },
          ],
          { nameMatch: 'auto', createProjectsForNewSites: false },
        );
        expect([...(await links('1270')), ...(await links('1999'))]).toHaveLength(0);
        expect(await siteTodo('1270')).toMatchObject({ payload: { reason: 'ambiguous_name' } });
        expect(await siteTodo('1999')).toMatchObject({ payload: { reason: 'ambiguous_name' } });
      });

      it('a second site of the same source is blocked from a project another site already links', async () => {
        const project = await makeProject('GHAFWOODS');
        await linkSite(project, '1270', 'created');
        await sync(
          [
            {
              externalId: 'b1',
              name: 'Gen b1',
              siteExternalId: '1999',
              sourceSite: { externalId: '1999', name: 'GHAFWOODS' },
            },
          ],
          { nameMatch: 'auto', createProjectsForNewSites: false },
        );
        expect(await links('1999')).toEqual([]);
        expect(await siteTodo('1999')).toMatchObject({
          suggested_project_id: project,
          payload: { reason: 'name_match_blocked' },
        });
      });
    });

    describe('new sites (linking.create_projects_for_new_sites)', () => {
      it('off (the default): no project, a to-do', async () => {
        const run = await sync([ghafAsset('a1')]);
        expect((await q(`SELECT count(*)::int AS n FROM core.project`))[0]).toMatchObject({ n: 0 });
        expect(await siteTodo('1270')).toMatchObject({ payload: { reason: 'site_not_linked' } });
        expect(await assetProject('a1')).toBeNull();
        expect(run.details.linking).toMatchObject({ created: 0, unmatched: 1 });
      });

      it('on: a project is created from the site name with a created link that feeds its fields; assets are placed', async () => {
        const run = await sync([ghafAsset('a1'), ghafAsset('a2')], {
          nameMatch: 'suggest',
          createProjectsForNewSites: true,
        });
        const projects = (await q(`SELECT id, name, state, state_origin FROM core.project`)) as {
          id: string;
          name: string;
          state: string;
          state_origin: string;
        }[];
        expect(projects).toMatchObject([
          { name: 'GHAFWOODS', state: 'unknown', state_origin: 'source' },
        ]);
        expect(await links('1270')).toMatchObject([
          {
            project_id: projects[0]!.id,
            link_method: 'created',
            feeds_fields: true,
            linked_by: null,
          },
        ]);
        expect(await assetProject('a1')).toBe(projects[0]!.id);
        expect(await assetProject('a2')).toBe(projects[0]!.id);
        expect(run.details.linking).toMatchObject({ created: 1, assetsPlaced: 2 });
        expect(
          (await q(`SELECT count(*)::int AS n FROM core.asset_project_period`))[0],
        ).toMatchObject({ n: 2 });

        // Idempotent: a second run creates nothing.
        await sync([ghafAsset('a1'), ghafAsset('a2')], {
          nameMatch: 'suggest',
          createProjectsForNewSites: true,
        });
        expect(await projectsNamed('GHAFWOODS')).toBe(1);
      });

      it('on, but a project of that name exists: no duplicate is created', async () => {
        await makeProject('ghafwoods');
        await sync([ghafAsset('a1')], { nameMatch: 'suggest', createProjectsForNewSites: true });
        expect(await projectsNamed('GHAFWOODS')).toBe(1);
        expect(await siteTodo('1270')).toMatchObject({ payload: { reason: 'name_match' } });
      });

      it('a site without a name cannot be created or matched', async () => {
        await sync(
          [
            {
              externalId: 'x1',
              name: 'No name',
              siteExternalId: '77',
              sourceSite: { externalId: '77', name: null },
            },
          ],
          { nameMatch: 'auto', createProjectsForNewSites: true },
        );
        expect((await q(`SELECT count(*)::int AS n FROM core.project`))[0]).toMatchObject({ n: 0 });
        expect(await siteTodo('77')).toMatchObject({ payload: { reason: 'no_site_name' } });
      });
    });

    describe('devices', () => {
      it('an asset without a site, or with an unlinked site, stays unassigned with its to-do kind', async () => {
        const run = await sync([
          { externalId: 'n1', name: 'No site', sourceSite: null },
          ghafAsset('g1'),
        ]);
        expect(await assetProject('n1')).toBeNull();
        expect(await assetProject('g1')).toBeNull();
        const reasons = await q(
          `SELECT external_id, payload->>'reason' AS reason FROM integration.link_todo
            WHERE entity_type = 'asset' ORDER BY external_id`,
        );
        expect(reasons).toEqual([
          { external_id: 'g1', reason: 'site_not_linked' },
          { external_id: 'n1', reason: 'no_site' },
        ]);
        expect(run.details.linking).toMatchObject({ assetsPlaced: 0 });
      });

      it('never deletes: no link, project, asset or period row is removed by any run', async () => {
        const project = await makeProject('GHAFWOODS');
        await sync([ghafAsset('a1')], { nameMatch: 'auto', createProjectsForNewSites: false });
        await sync([], { nameMatch: 'auto', createProjectsForNewSites: false });
        expect(
          (
            await q(
              `SELECT count(*)::int AS n FROM core.project_source WHERE project_id = $1`,
              project,
            )
          )[0],
        ).toMatchObject({ n: 1 });
        expect((await q(`SELECT count(*)::int AS n FROM core.asset`))[0]).toMatchObject({ n: 1 });
        expect(
          (await q(`SELECT count(*)::int AS n FROM core.asset_project_period`))[0],
        ).toMatchObject({ n: 1 });
      });
    });

    describe('the shared advisory lock with the admin API', () => {
      /** What `POST /admin/projects` does: lock, check the name is free (normalised), insert. 409 = false. */
      async function adminCreate(name: string): Promise<boolean> {
        const client = await adminPool.connect();
        try {
          await client.query('BEGIN');
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
            IDENTITY_LOCK_NAME,
          ]);
          const taken = await client.query(
            `SELECT 1 FROM core.project WHERE retired_at IS NULL
               AND core.normalise_name(name) = core.normalise_name($1) LIMIT 1`,
            [name],
          );
          if (taken.rowCount) {
            await client.query('ROLLBACK');
            return false;
          }
          await client.query('INSERT INTO core.project (name) VALUES ($1)', [name]);
          await client.query('COMMIT');
          return true;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      }

      it('the worker waits for an admin who holds the lock, then sees the admin project instead of creating a twin', async () => {
        const holder = await adminPool.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
            IDENTITY_LOCK_NAME,
          ]);
          const running = sync([ghafAsset('a1')], {
            nameMatch: 'suggest',
            createProjectsForNewSites: true,
          });
          // The worker is blocked on the lock: its site transaction has not committed anything.
          await new Promise((r) => setTimeout(r, 600));
          expect((await q(`SELECT count(*)::int AS n FROM core.project`))[0]).toMatchObject({
            n: 0,
          });
          await holder.query('INSERT INTO core.project (name) VALUES ($1)', ['GHAFWOODS']);
          await holder.query('COMMIT');
          await running;
        } finally {
          holder.release();
        }
        expect(await projectsNamed('GHAFWOODS')).toBe(1);
        expect(await links('1270')).toEqual([]);
        expect(await siteTodo('1270')).toMatchObject({ payload: { reason: 'name_match' } });
      });

      it('concurrent admin creates and worker syncs never make two projects of one name', async () => {
        const names = Array.from({ length: 12 }, (_, i) => `Race site ${i}`);
        const assets = names.map((n, i) => ({
          externalId: `r${i}`,
          name: `Gen r${i}`,
          siteExternalId: `site-${i}`,
          sourceSite: { externalId: `site-${i}`, name: n },
        }));
        const [, ...adminResults] = await Promise.all([
          sync(assets, { nameMatch: 'suggest', createProjectsForNewSites: true }),
          ...names.map((n) => adminCreate(n)),
        ]);
        expect(adminResults).toHaveLength(12);
        for (const n of names) expect(await projectsNamed(n)).toBe(1);
        // Every site is either linked to its one project (the worker created it) or waits as a suggestion.
        for (let i = 0; i < 12; i++) {
          const linked = await links(`site-${i}`);
          const todo = await siteTodo(`site-${i}`);
          expect(linked.length + (todo?.status === 'open' ? 1 : 0)).toBe(1);
        }
      });
    });

    describe('settings', () => {
      it('invalid linking.* values fall back to suggest and no creation, and are reported', async () => {
        await q(
          `UPDATE core.setting SET value = '"AUTO!"' WHERE key = 'linking.name_match';
           UPDATE core.setting SET value = '"yes"' WHERE key = 'linking.create_projects_for_new_sites'`,
        );
        const seen: string[][] = [];
        const loaded = await loadCatalogueSettings(db, undefined, (keys) => seen.push(keys));
        expect(loaded.retire.linking).toEqual(DEFAULT_LINKING_SETTINGS);
        expect(seen).toEqual([['linking.name_match', 'linking.create_projects_for_new_sites']]);
        await q(
          `UPDATE core.setting SET value = '"suggest"' WHERE key = 'linking.name_match';
           UPDATE core.setting SET value = 'false' WHERE key = 'linking.create_projects_for_new_sites'`,
        );
        const ok = await loadCatalogueSettings(db, undefined, (keys) => seen.push(keys));
        expect(ok.retire.linking).toEqual(DEFAULT_LINKING_SETTINGS);
      });
    });

    describe('hardening (S3-02 security review)', () => {
      const AUTO = { nameMatch: 'auto', createProjectsForNewSites: false } as const;
      const AUTO_CREATE = { nameMatch: 'auto', createProjectsForNewSites: true } as const;
      const siteAsset = (id: string, siteId: string, siteName: string | null): SourceAsset => ({
        externalId: id,
        name: `Gen ${id}`,
        siteExternalId: siteId,
        sourceSite: { externalId: siteId, name: siteName },
      });

      it('M5: a site unlinked by an admin while a run is placing assets places nothing into the old project', async () => {
        const project = await makeProject('Ghafwoods');
        await linkSite(project, '1270', 'created');
        const holder = await adminPool.connect();
        try {
          // The admin unlink takes FOR UPDATE on the link row and has not committed yet.
          await holder.query('BEGIN');
          await holder.query(
            `UPDATE core.project_source SET unlinked_at = now() WHERE external_id = '1270'`,
          );
          const running = sync([ghafAsset('a1'), ghafAsset('a2')]);
          // The run resolved the site by identity (the unlink is not committed) and now waits at the placement.
          await new Promise((r) => setTimeout(r, 800));
          await holder.query('COMMIT');
          const { details } = await running;
          expect(await assetProject('a1')).toBeNull();
          expect(await assetProject('a2')).toBeNull();
          expect(details.linking).toMatchObject({ assetsPlaced: 0 });
          expect(
            (await q(`SELECT count(*)::int AS n FROM core.asset_project_period`))[0],
          ).toMatchObject({ n: 0 });
        } finally {
          holder.release();
        }
      });

      it('M1: auto never undoes an admin unlink: the site goes to the to-do list as previously_unlinked', async () => {
        const project = await makeProject('GHAFWOODS');
        await linkSite(project, '1270', 'created');
        await q(`UPDATE core.project_source SET unlinked_at = now() WHERE external_id = '1270'`);
        const run = await sync([ghafAsset('a1')], AUTO);
        expect(await links('1270')).toMatchObject([{ unlinked_at: expect.anything() }]);
        expect(await assetProject('a1')).toBeNull();
        expect(await siteTodo('1270')).toMatchObject({
          payload: { reason: 'previously_unlinked' },
        });
        expect(run.details.linking).toMatchObject({ autoLinked: 0 });
        // Creation does not bring it back either, with no project of that name.
        await q(`DELETE FROM core.project_source`);
        await q(`DELETE FROM core.project`);
        const proj2 = await makeProject('Something else');
        await linkSite(proj2, '1270', 'created');
        await q(`UPDATE core.project_source SET unlinked_at = now() WHERE external_id = '1270'`);
        await sync([ghafAsset('a1')], AUTO_CREATE);
        expect(await projectsNamed('GHAFWOODS')).toBe(0);
      });

      it('M2: a project renamed after the site was first seen is only suggested, never auto-linked', async () => {
        const project = await makeProject('Another name');
        await sync([ghafAsset('a1')], { nameMatch: 'suggest' });
        expect(await siteTodo('1270')).toMatchObject({ payload: { reason: 'site_not_linked' } });
        // Somebody renames the project to the site's name, then the setting is switched to auto.
        await q(`UPDATE core.project SET name = 'GHAFWOODS' WHERE id = $1`, project);
        const run = await sync([ghafAsset('a1')], AUTO);
        expect(await links('1270')).toEqual([]);
        expect(await assetProject('a1')).toBeNull();
        expect(await siteTodo('1270')).toMatchObject({
          suggested_project_id: project,
          payload: { reason: 'name_match' },
        });
        expect(run.details.linking).toMatchObject({ autoLinked: 0, suggested: 1 });
      });

      it('M2: a project renamed BEFORE the site was first seen is still auto-linked', async () => {
        const project = await makeProject('Old name');
        await q(`UPDATE core.project SET name = 'GHAFWOODS' WHERE id = $1`, project);
        await sync([ghafAsset('a1')], AUTO);
        expect(await links('1270')).toMatchObject([
          { project_id: project, link_method: 'auto_name' },
        ]);
      });

      it('M3: two pending sites with one name are ambiguous, never linked or created, even with auto and create on', async () => {
        const run = await sync(
          [siteAsset('a1', '1270', 'Twin Site'), siteAsset('b1', '1999', 'twin  site')],
          AUTO_CREATE,
        );
        expect((await q(`SELECT count(*)::int AS n FROM core.project`))[0]).toMatchObject({ n: 0 });
        expect(await siteTodo('1270')).toMatchObject({ payload: { reason: 'ambiguous_name' } });
        expect(await siteTodo('1999')).toMatchObject({ payload: { reason: 'ambiguous_name' } });
        expect(run.details.linking).toMatchObject({ created: 0, autoLinked: 0, unmatched: 2 });
        // A site whose to-do item is open and that this walk does not name still counts as a twin.
        const again = await sync([siteAsset('c1', '2000', 'Twin Site')], AUTO_CREATE);
        expect(await siteTodo('2000')).toMatchObject({ payload: { reason: 'ambiguous_name' } });
        expect(again.details.linking).toMatchObject({ created: 0 });
      });

      it('M3: a project that exists and two sites of its name: both wait, nothing links', async () => {
        await makeProject('GHAFWOODS');
        await sync([ghafAsset('a1'), siteAsset('b1', '1999', 'GHAFWOODS')], AUTO);
        expect(await links('1270')).toEqual([]);
        expect(await links('1999')).toEqual([]);
      });

      it('M4: a dismissed item blocks automatic linking and creation', async () => {
        const project = await makeProject('GHAFWOODS');
        await sync([ghafAsset('a1')]);
        await q(`UPDATE integration.link_todo SET status = 'ignored' WHERE external_id = '1270'`);
        await sync([ghafAsset('a1')], AUTO_CREATE);
        expect(await links('1270')).toEqual([]);
        expect(await assetProject('a1')).toBeNull();
        expect(await siteTodo('1270')).toMatchObject({ status: 'ignored' });
        // Creation too: the same dismissed site with no project of that name.
        await q(`UPDATE integration.link_todo SET suggested_project_id = NULL`);
        await q(`DELETE FROM core.project WHERE id = $1`, project);
        await sync([ghafAsset('a1')], AUTO_CREATE);
        expect(await projectsNamed('GHAFWOODS')).toBe(0);
      });

      it('M4: a link to a retired project reopens a dismissed item (the facts changed)', async () => {
        const project = await makeProject('Closed', true);
        await linkSite(project, '1270');
        await q(
          `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, status)
           VALUES ('datoms', 'site', '1270', '{"reason":"site_not_linked"}'::jsonb, 'ignored')`,
        );
        await sync([ghafAsset('a1')]);
        expect(await siteTodo('1270')).toMatchObject({
          status: 'open',
          payload: { reason: 'project_retired' },
        });
      });

      it('L2: a site name that is not a valid project name is a to-do, never matched or created', async () => {
        const bell = String.fromCharCode(7);
        const run = await sync(
          [
            siteAsset('a1', '1', `Bad${bell}name`),
            siteAsset('a2', '2', 'x'.repeat(201)),
            siteAsset('a3', '3', '  Fine   name '),
          ],
          AUTO_CREATE,
        );
        expect(await siteTodo('1')).toMatchObject({ payload: { reason: 'invalid_site_name' } });
        expect(await siteTodo('2')).toMatchObject({ payload: { reason: 'invalid_site_name' } });
        // A valid one is cleaned (trimmed, spaces collapsed by the same schema an admin's name goes through).
        expect(await projectsNamed('Fine name')).toBe(1);
        expect(run.details.linking).toMatchObject({ created: 1 });
      });

      it('L3: at most linking.max_projects_created_per_run projects are created, the rest wait with a warning', async () => {
        const assets = ['A', 'B', 'C'].map((n, i) => siteAsset(`a${i}`, `s${i}`, `Cap ${n}`));
        const run = await sync(assets, { ...AUTO_CREATE, maxProjectsCreatedPerRun: 2 });
        expect((await q(`SELECT count(*)::int AS n FROM core.project`))[0]).toMatchObject({ n: 2 });
        expect(run.details.linking).toMatchObject({ created: 2, unmatched: 1 });
        expect(run.details.warnings).toEqual([{ code: 'creation_capped', count: 1 }]);
        const waiting = await q(
          `SELECT external_id FROM integration.link_todo WHERE entity_type = 'site' AND status = 'open' AND payload->>'reason' = 'site_not_linked'`,
        );
        expect(waiting).toHaveLength(1);
        // The next run creates the third (no cap hit).
        await sync(assets, AUTO_CREATE);
        expect((await q(`SELECT count(*)::int AS n FROM core.project`))[0]).toMatchObject({ n: 3 });
      });

      it('I4: the links made in a run are listed (site id, project id, method)', async () => {
        const project = await makeProject('GHAFWOODS');
        const run = await sync([ghafAsset('a1'), siteAsset('n1', '77', 'New place')], AUTO_CREATE);
        expect(run.details.linking?.links).toEqual(
          expect.arrayContaining([
            { siteExternalId: '1270', projectId: project, method: 'auto_name' },
            expect.objectContaining({ siteExternalId: '77', method: 'created' }),
          ]),
        );
        expect(run.details.linking?.links).toHaveLength(2);
      });

      it('L4: the worker role cannot set other project columns, move an assigned asset, or rewrite a to-do identity', async () => {
        const project = await makeProject('Granted');
        await linkSite(project, '1270');
        await sync([ghafAsset('a1')]);
        expect(await assetProject('a1')).toBe(project);
        const other = await makeProject('Other');
        // INSERT on core.project is limited to name, position and type (D21-06, migration 0020).
        await expect(
          sql`INSERT INTO core.project (name, state) VALUES ('x', 'active')`.execute(db),
        ).rejects.toThrow(/permission denied/);
        await sql`INSERT INTO core.project (name) VALUES ('only a name')`.execute(db);
        // An asset that has a project is never moved by the worker.
        await expect(
          sql`UPDATE core.asset SET project_id = ${other}::uuid WHERE external_id = 'a1'`.execute(
            db,
          ),
        ).rejects.toThrow(/may only place an asset that has no project/);
        await expect(
          sql`UPDATE core.asset SET project_id = NULL WHERE external_id = 'a1'`.execute(db),
        ).rejects.toThrow(/may only place an asset that has no project/);
        // link_todo: the identity columns are read-only, the linking columns are writable.
        await q(
          `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload)
           VALUES ('datoms', 'site', 'zz', '{}'::jsonb)`,
        );
        await expect(
          sql`UPDATE integration.link_todo SET external_id = 'yy' WHERE external_id = 'zz'`.execute(
            db,
          ),
        ).rejects.toThrow(/permission denied/);
        await sql`UPDATE integration.link_todo SET status = 'open', payload = '{"a":1}'::jsonb, suggested_project_id = NULL, resolved_by = NULL, resolved_at = NULL WHERE external_id = 'zz'`.execute(
          db,
        );
      });

      it('N5: the first time a site is seen nothing is linked or created automatically; a later run links', async () => {
        const project = await makeProject('GHAFWOODS');
        const first = await sync([ghafAsset('a1')], AUTO, { prime: false });
        expect(await links('1270')).toEqual([]);
        expect(await assetProject('a1')).toBeNull();
        expect(await siteTodo('1270')).toMatchObject({
          suggested_project_id: project,
          payload: { reason: 'name_match' },
        });
        expect(first.details.linking).toMatchObject({ autoLinked: 0, suggested: 1 });
        const second = await sync([ghafAsset('a1')], AUTO, { prime: false });
        expect(await links('1270')).toMatchObject([
          { project_id: project, link_method: 'auto_name' },
        ]);
        expect(second.details.linking).toMatchObject({ autoLinked: 1, assetsPlaced: 1 });
        // Creation is the same: first sight writes the to-do only.
        await sync([siteAsset('n1', '77', 'New place')], AUTO_CREATE, { prime: false });
        expect(await projectsNamed('New place')).toBe(0);
        await sync([siteAsset('n1', '77', 'New place')], AUTO_CREATE, { prime: false });
        expect(await projectsNamed('New place')).toBe(1);
      });

      it('N1: restoring a retired project of the same name gives a suggestion, never an auto-link', async () => {
        const project = await makeProject('GHAFWOODS', true);
        await sync([ghafAsset('a1')], { nameMatch: 'suggest' });
        expect(await siteTodo('1270')).toMatchObject({ payload: { reason: 'site_not_linked' } });
        await q(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, project);
        await sync([ghafAsset('a1')], AUTO, { prime: false });
        expect(await links('1270')).toEqual([]);
        expect(await siteTodo('1270')).toMatchObject({
          suggested_project_id: project,
          payload: { reason: 'name_match' },
        });
      });

      it('N2: nobody can set name_changed_at: an insert with a backdated value is overridden, an update keeps it', async () => {
        const rows = await q(
          `INSERT INTO core.project (name, name_changed_at) VALUES ('Backdated', '2000-01-01') RETURNING id, name_changed_at`,
        );
        const row = rows[0] as { id: string; name_changed_at: Date };
        expect(row.name_changed_at.getFullYear()).toBeGreaterThan(2020);
        const before = row.name_changed_at;
        await q(
          `UPDATE core.project SET name_changed_at = '2000-01-01', state = 'active' WHERE id = $1`,
          row.id,
        );
        const after = (
          (await q(`SELECT name_changed_at FROM core.project WHERE id = $1`, row.id))[0] as {
            name_changed_at: Date;
          }
        ).name_changed_at;
        expect(after).toEqual(before);
        await q(`UPDATE core.project SET name = 'Backdated 2' WHERE id = $1`, row.id);
        const renamed = (
          (await q(`SELECT name_changed_at FROM core.project WHERE id = $1`, row.id))[0] as {
            name_changed_at: Date;
          }
        ).name_changed_at;
        expect(renamed.getTime()).toBeGreaterThanOrEqual(before.getTime());
      });

      it('N2: the worker role cannot UPDATE core.project beyond position, type and retired_at (0020)', async () => {
        const project = await makeProject('Worker cannot touch');
        await expect(
          sql`UPDATE core.project SET state = 'active' WHERE id = ${project}::uuid`.execute(db),
        ).rejects.toThrow(/permission denied/);
        await expect(
          sql`UPDATE core.project SET name_changed_at = '2000-01-01' WHERE id = ${project}::uuid`.execute(
            db,
          ),
        ).rejects.toThrow(/permission denied/);
      });

      it('N3: the worker cannot set resolved_by to a user (it may clear it) and inserts only the linking columns', async () => {
        const user = (
          (await q(`SELECT id FROM access.app_user LIMIT 1`))[0] as { id: string } | undefined
        )?.id;
        await q(
          `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, status, resolved_by)
           VALUES ('datoms', 'site', 'rb', '{}'::jsonb, 'linked', $1)`,
          user ?? null,
        );
        if (user) {
          await expect(
            sql`UPDATE integration.link_todo SET resolved_by = ${user}::uuid WHERE external_id = 'rb' AND resolved_by IS NULL`.execute(
              db,
            ),
          ).resolves.toBeDefined();
          // Same value or NULL is allowed; a different non-null value is refused.
          await q(`UPDATE integration.link_todo SET resolved_by = NULL WHERE external_id = 'rb'`);
          await expect(
            sql`UPDATE integration.link_todo SET resolved_by = ${user}::uuid WHERE external_id = 'rb'`.execute(
              db,
            ),
          ).rejects.toThrow(/may not set resolved_by/);
          await sql`UPDATE integration.link_todo SET resolved_by = NULL WHERE external_id = 'rb'`.execute(
            db,
          );
        }
        await expect(
          sql`INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, status)
              VALUES ('datoms', 'site', 'rb2', '{}'::jsonb, 'linked')`.execute(db),
        ).rejects.toThrow(/permission denied/);
        await sql`INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload)
                  VALUES ('datoms', 'site', 'rb3', '{}'::jsonb)`.execute(db);
      });

      it('N4: a dismissed project_retired item is reopened once, and stays silenced after an admin dismisses it again', async () => {
        const project = await makeProject('Closed', true);
        await linkSite(project, '1270');
        await q(
          `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, status)
           VALUES ('datoms', 'site', '1270', '{"reason":"site_not_linked"}'::jsonb, 'ignored')`,
        );
        await sync([ghafAsset('a1')]);
        expect(await siteTodo('1270')).toMatchObject({
          status: 'open',
          payload: { reason: 'project_retired' },
        });
        // The admin dismisses it again: the reason stays project_retired, so later runs leave it alone.
        await q(`UPDATE integration.link_todo SET status = 'ignored' WHERE external_id = '1270'`);
        await sync([ghafAsset('a1')]);
        await sync([ghafAsset('a1')]);
        expect(await siteTodo('1270')).toMatchObject({
          status: 'ignored',
          payload: { reason: 'project_retired' },
        });
      });

      it('normalise_name folds Unicode spaces and drops zero-width characters', async () => {
        const nbsp = String.fromCharCode(0xa0);
        const zw = String.fromCharCode(0x200b);
        const ideographic = String.fromCharCode(0x3000);
        const rows = await q(
          `SELECT core.normalise_name($1) AS n`,
          `  Gh${zw}af${nbsp}${nbsp}woods${ideographic}One `,
        );
        expect(rows[0]).toEqual({ n: 'ghaf woods one' });
      });
    });
  },
);
