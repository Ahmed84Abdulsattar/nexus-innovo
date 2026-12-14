import 'reflect-metadata';
import {
  runCatalogueSync,
  type SourceAsset,
  type SourceCatalogue,
  type SourceSite,
  type SourceSiteCatalogue,
} from '@nexus/connectors-core';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { syncRunDetailsSchema, type CatalogueWarning } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';
import type { WorkerConfig } from '../src/config/env.js';
import { CatalogueSyncJob } from '../src/jobs/catalogue-sync.job.js';
import type { WorkerConnector } from '../src/jobs/worker-connector.js';
import { Metrics } from '../src/observability/metrics.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';

/**
 * D21-06e QA on PostgreSQL (writing as nexus_worker): the anchored no_overlap rule over many runs, equal timestamps
 * after a database round trip, Q102 (an asset reopens a retired link in the same run), several source systems,
 * decimal and name edge cases at the repository, and non-prod scoping with existing records. In-memory connectors
 * only; DATOMS_LIVE is never set.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-06e site walk on PostgreSQL',
  { timeout: 180_000 },
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let db: Database;
    let repo: KyselyCatalogueRepository;
    let clock = 0;
    const OTHER = 'qa_other';

    const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
      (await admin.query<T>(text, values)).rows;

    const site = (id: string, over: Partial<SourceSite> = {}): SourceSite => ({
      externalId: id,
      name: `Site ${id}`,
      ...over,
    });
    const complete = (ids: (string | SourceSite)[]): SourceSiteCatalogue => ({
      sites: ids.map((s) => (typeof s === 'string' ? site(s) : s)),
      total: ids.length,
      complete: true,
      invalidRows: 0,
      capped: false,
    });
    const asset = (id: string, siteId?: string): SourceAsset => ({
      externalId: id,
      name: `Asset ${id}`,
      sourceTypeName: 'DG Set',
      ...(siteId ? { sourceSite: { externalId: siteId, name: `Site ${siteId}` } } : {}),
    });

    /** One sync with a controlled clock (an hour between runs). */
    async function sync(
      sites: SourceSiteCatalogue | Error,
      opts: { assets?: SourceAsset[] | Error; sys?: string } = {},
    ) {
      const warnings: CatalogueWarning[] = [];
      clock += 60 * 60_000;
      let tick = 0;
      const assets = opts.assets ?? [asset('qa-a1')];
      const { details } = await runCatalogueSync({
        connector: {
          sourceSystem: opts.sys ?? 'datoms',
          listAssets: (): Promise<SourceCatalogue> =>
            assets instanceof Error
              ? Promise.reject(assets)
              : Promise.resolve({ assets, total: assets.length, complete: true }),
          listSites: () =>
            sites instanceof Error ? Promise.reject(sites) : Promise.resolve(sites),
        },
        repo,
        settings: (await loadCatalogueSettings(db)).retire,
        onWarning: (w) => warnings.push(w),
        now: () => new Date(clock + 1_000 * tick++),
      });
      return { details, warnings };
    }

    const retiredIds = async (sys = 'datoms') =>
      (
        await q<{ external_id: string }>(
          `SELECT external_id FROM core.source_site
            WHERE source_system = $1 AND retired_at IS NOT NULL ORDER BY external_id`,
          [sys],
        )
      ).map((r) => r.external_id);

    const rec = async (id: string, sys = 'datoms') =>
      (
        await q<{
          name: string | null;
          latitude: string | null;
          longitude: string | null;
          updated_at: Date;
          first_seen_at: Date;
          last_seen_at: Date;
          retired: boolean;
        }>(
          `SELECT name, latitude::text, longitude::text, updated_at, first_seen_at, last_seen_at,
                  retired_at IS NOT NULL AS retired
             FROM core.source_site WHERE source_system = $1 AND external_id = $2`,
          [sys, id],
        )
      )[0];

    async function project(name: string): Promise<string> {
      return (
        await q<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [name])
      )[0]!.id;
    }
    async function link(projectId: string, externalId: string, sys = 'datoms') {
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
         VALUES ($1, $2, $3, 'auto_name', false)`,
        [projectId, sys, externalId],
      );
    }
    const linkState = async (externalId: string, sys = 'datoms') =>
      (
        await q<{ retired: boolean }>(
          `SELECT retired_at IS NOT NULL AS retired FROM core.project_source
            WHERE source_system = $1 AND external_id = $2 AND unlinked_at IS NULL`,
          [sys, externalId],
        )
      )[0];

    async function setCap(n: number) {
      await admin.query(
        `UPDATE core.setting SET value = $1::jsonb WHERE key = 'catalogue.retire_max_sites_per_run'`,
        [JSON.stringify(n)],
      );
    }

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await admin.query(
        `INSERT INTO core.source_system (code, name) VALUES ($1, 'QA other source') ON CONFLICT DO NOTHING`,
        [OTHER],
      );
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
      await admin?.end();
      await testDb?.drop();
    });

    beforeEach(async () => {
      clock = Date.parse('2026-12-08T08:00:00Z');
      await admin.query(
        `TRUNCATE core.source_site, core.asset, integration.sync_run, integration.link_todo,
                  integration.cursor, integration.api_call, core.project_source RESTART IDENTITY CASCADE`,
      );
      await admin.query(
        `UPDATE core.setting SET value = 'true'::jsonb WHERE key = 'catalogue.sites_enabled'`,
      );
      await setCap(1);
    });

    // ---- The anchored overlap rule (72a6bce) over many runs ----

    it('L1 re-check: one site replaced by a new id, 6 complete walks: the old site is never retired', async () => {
      await sync(complete(['1270']));
      for (let run = 2; run <= 6; run++) {
        const { details, warnings } = await sync(complete(['9001']));
        expect(details.sites).toMatchObject({ complete: true, retired: 0 });
        if (run >= 3) {
          expect(warnings).toContainEqual({
            code: 'site_retire_blocked',
            wouldRetire: 1,
            maxPerRun: 1,
            reason: 'no_overlap',
          });
        }
      }
      expect(await retiredIds()).toEqual([]);
    });

    it('L1 re-check: every id changes format at once (cap 100): none retired over 6 walks', async () => {
      await setCap(100);
      await sync(complete(['12', '34', '56']));
      for (let run = 2; run <= 6; run++) await sync(complete(['S-12', 'S-34', 'S-56']));
      expect(await retiredIds()).toEqual([]);
    });

    it('equal timestamps after the round trip: a new id first listed WITH the due site counts as known', async () => {
      await sync(complete(['D']));
      await sync(complete(['D', 'N']));
      const d = await rec('D');
      const n = await rec('N');
      expect(n!.first_seen_at.getTime()).toBe(d!.last_seen_at.getTime());
      await sync(complete(['N']));
      expect(await retiredIds()).toEqual([]);
      const { details } = await sync(complete(['N']));
      expect(details.sites?.retired).toBe(1);
      expect(await retiredIds()).toEqual(['D']);
    });

    // ---- Q102 (open; confirm and describe the impact) ----

    it('Q102: an asset still naming a retired site reopens its link in the SAME run (record retired, link active)', async () => {
      const projectId = await project('QA Q102 project');
      await link(projectId, 'X');
      const assets = [asset('q102-a1', 'X')];
      await sync(complete(['X', 'K']), { assets });
      await sync(complete(['K']), { assets }); // miss 1
      const { details } = await sync(complete(['K']), { assets }); // miss 2: retired, then reopened
      expect(details.sites?.retired).toBe(1);
      expect((await rec('X'))!.retired).toBe(true);
      // The S3-02 identity rule reopened the link in the asset walk of the same run.
      expect(details.linking).toMatchObject({ reappeared: 1 });
      expect(await linkState('X')).toEqual({ retired: false });
      // Next run: the record stays retired (List Sites does not list it), the link stays active, nothing is retired
      // again (the record is no longer active). D21-06f would therefore never retire the project (Q102 impact).
      const next = await sync(complete(['K']), { assets });
      expect(next.details.sites?.retired).toBe(0);
      expect((await rec('X'))!.retired).toBe(true);
      expect(await linkState('X')).toEqual({ retired: false });
      // Later the asset stops naming X too. The record is already retired (not active), so the site rule never
      // considers X again: the reopened link stays active for good (nothing else retires a link).
      for (let i = 0; i < 3; i++) {
        const later = await sync(complete(['K']), { assets: [asset('q102-a1')] });
        expect(later.details.sites?.retired).toBe(0);
      }
      expect(await linkState('X')).toEqual({ retired: false });
    });

    // ---- Several sources ----

    it('several sources: the same external id in two sources is retired per source; baselines are per source', async () => {
      const pD = await project('QA datoms S1');
      const pO = await project('QA other S1');
      await link(pD, 'S1');
      await link(pO, 'S1', OTHER);
      // The other source lists S1 and K many times: none of its runs counts for datoms.
      await sync(complete(['S1', 'K']), { sys: OTHER });
      await sync(complete(['S1', 'K']));
      for (let i = 0; i < 3; i++) await sync(complete(['S1', 'K']), { sys: OTHER });
      // datoms: one complete miss only (its own baseline): nothing yet, even though OTHER has 4 complete runs.
      expect((await sync(complete(['K']))).details.sites?.retired).toBe(0);
      expect((await sync(complete(['K']))).details.sites?.retired).toBe(1);
      expect(await retiredIds()).toEqual(['S1']);
      expect(await retiredIds(OTHER)).toEqual([]);
      expect(await linkState('S1')).toEqual({ retired: true });
      expect(await linkState('S1', OTHER)).toEqual({ retired: false });
    });

    // ---- First run on an empty database ----

    it('first run on an empty database: inserts, ok status, nothing retired, details parse', async () => {
      const { details, warnings } = await sync(complete(['F1', 'F2']));
      expect(details.sites).toMatchObject({
        state: 'read',
        inserted: 2,
        retired: 0,
        complete: true,
      });
      expect(warnings).toEqual([]);
      expect(syncRunDetailsSchema.parse(details)).toEqual(details);
      const [run] = await q<{ status: string }>(`SELECT status FROM integration.sync_run`);
      expect(run).toEqual({ status: 'ok' });
    });

    // ---- Decimals ----

    it('decimals: -0, more than 6 decimals, exponent forms and the range edges store once and never re-write', async () => {
      const at1 = new Date('2026-12-08T08:00:00Z');
      const sites = [
        site('Z1', { latitude: -0, longitude: 55.1 }),
        site('Z2', { latitude: 25.0000005, longitude: -0.0000004 }),
        site('Z3', { latitude: 1e-7, longitude: 1e-7 }),
        site('Z4', { latitude: 90, longitude: -180 }),
        site('Z5', { latitude: 89.9999996, longitude: 179.9999999 }),
        site('Z6', { latitude: -89.123456789012, longitude: 0.000001 }),
      ];
      expect((await repo.upsertSites('datoms', sites, at1)).inserted).toBe(6);
      const stored = await q<{ external_id: string; latitude: string; longitude: string }>(
        `SELECT external_id, latitude::text, longitude::text FROM core.source_site ORDER BY external_id`,
      );
      expect(stored).toEqual([
        { external_id: 'Z1', latitude: '0.000000', longitude: '55.100000' },
        { external_id: 'Z2', latitude: '25.000001', longitude: '0.000000' },
        { external_id: 'Z3', latitude: '0.000000', longitude: '0.000000' },
        { external_id: 'Z4', latitude: '90.000000', longitude: '-180.000000' },
        { external_id: 'Z5', latitude: '90.000000', longitude: '180.000000' },
        { external_id: 'Z6', latitude: '-89.123457', longitude: '0.000001' },
      ]);
      const before = await q(`SELECT external_id, updated_at FROM core.source_site ORDER BY 1`);
      // Same values at the same time: nothing written; a later run: no field written either.
      expect(await repo.upsertSites('datoms', sites, at1)).toMatchObject({
        updated: 0,
        unchanged: 6,
      });
      expect(await q(`SELECT external_id, updated_at FROM core.source_site ORDER BY 1`)).toEqual(
        before,
      );
      expect(
        await repo.upsertSites('datoms', sites, new Date('2026-12-08T09:00:00Z')),
      ).toMatchObject({ updated: 0, unchanged: 6 });
      // -0 and 0 are the same value: no change.
      expect(
        await repo.upsertSites(
          'datoms',
          [site('Z1', { latitude: 0, longitude: 55.1 })],
          new Date('2026-12-08T10:00:00Z'),
        ),
      ).toMatchObject({ updated: 0 });
    });

    it('defence in depth: an out-of-range or half position reaching the store fails the step (never the run)', async () => {
      // The client never yields these (mapLocation); if one did, the CHECK refuses the batch: the step is failed,
      // nothing of the batch is written, nothing is retired and the asset walk goes on. Nothing of the value is stored.
      await sync(complete(['V1', 'V2']));
      for (const bad of [
        site('V2', { latitude: 91, longitude: 55 }),
        site('V2', { latitude: 25, longitude: -180.5 }),
        site('V2', { latitude: 25 }),
      ]) {
        const { details, warnings } = await sync(complete(['V1', bad]), {
          assets: [asset('qa-a1'), asset('qa-a2')],
        });
        expect(details.sites).toMatchObject({ state: 'failed', retired: 0, complete: false });
        expect(details.inserted + details.unchanged).toBeGreaterThanOrEqual(1);
        expect(warnings.map((w) => w.code)).toEqual(['sites_failed']);
        expect(JSON.stringify(details)).not.toMatch(/91|180\.5|latitude/);
      }
      expect((await rec('V2'))!.latitude).toBeNull();
      expect(await retiredIds()).toEqual([]);
    });

    // ---- Names ----

    it('names: 512 code points (astral), RTL, combining marks are stored as reported; re-run writes nothing', async () => {
      const astral = '\u{1F3D7}'.repeat(512); // 512 code points, 1,024 UTF-16 units
      const names = [
        site('N1', { name: astral }),
        site('N2', { name: 'موقع غاف وودز' }),
        site('N3', { name: 'Café ‮evil‬  spaced  ' }),
        site('N4', { name: 'x'.repeat(512) }),
      ];
      const at = new Date('2026-12-08T08:00:00Z');
      expect((await repo.upsertSites('datoms', names, at)).inserted).toBe(4);
      expect((await rec('N1'))!.name).toBe(astral);
      expect((await rec('N2'))!.name).toBe('موقع غاف وودز');
      expect((await rec('N3'))!.name).toBe('Café ‮evil‬  spaced  ');
      expect(
        await repo.upsertSites('datoms', names, new Date('2026-12-08T09:00:00Z')),
      ).toMatchObject({ updated: 0, unchanged: 4 });
      // 513 code points or an empty name breaks the CHECK (the client caps at 500 and drops empty names).
      await expect(
        repo.upsertSites('datoms', [site('N5', { name: 'y'.repeat(513) })], at),
      ).rejects.toThrow();
      await expect(repo.upsertSites('datoms', [site('N6', { name: '' })], at)).rejects.toThrow();
      expect(await rec('N5')).toBeUndefined();
    });

    // ---- Retire then asset failure (observability) ----

    it('a site retired in a run whose asset walk then fails: the failed sync_run keeps details.sites (a7c64e2)', async () => {
      await sync(complete(['K', 'R']));
      await sync(complete(['K']));
      const boom = new Error('asset walk 5xx');
      await expect(sync(complete(['K']), { assets: boom })).rejects.toThrow('asset walk 5xx');
      expect(await retiredIds()).toEqual(['R']);
      const [run] = await q<{ status: string; items_written: number; details: unknown }>(
        `SELECT status, items_written, details FROM integration.sync_run ORDER BY id DESC LIMIT 1`,
      );
      expect(run!.status).toBe('failed');
      expect(run!.items_written).toBe(1);
      const details = syncRunDetailsSchema.parse(run!.details);
      expect(details).toMatchObject({
        job: 'catalogue_sync',
        complete: false,
        seen: 0,
        retired: 0,
        sites: { state: 'read', complete: true, retired: 1 },
      });
      expect(JSON.stringify(details)).not.toContain('5xx');
    });

    it('retire baselines ignore a FAILED run even when its details say the site walk was complete', async () => {
      // Run 2's site walk is complete (R missing) but its asset walk fails: details.sites.complete = true on a failed
      // run. It must not count as an earlier complete walk: run 3 is R's first counted miss, run 4 its second.
      await sync(complete(['K', 'R']));
      await expect(
        sync(complete(['K']), { assets: new Error('asset walk 5xx') }),
      ).rejects.toThrow();
      const [failed] = await q<{ status: string; complete: string }>(
        `SELECT status, details->'sites'->>'complete' AS complete FROM integration.sync_run ORDER BY id DESC LIMIT 1`,
      );
      expect(failed).toEqual({ status: 'failed', complete: 'true' });
      const [first] = await q<{ started_at: Date }>(
        `SELECT started_at FROM integration.sync_run ORDER BY id LIMIT 1`,
      );
      expect(await repo.loadSiteRetireBaseline('datoms', 1)).toEqual(first!.started_at);
      expect(await repo.loadRetireBaseline('datoms', 1)).toEqual(first!.started_at);
      expect(await repo.loadSiteRetireBaseline('datoms', 2)).toBeUndefined();
      expect((await sync(complete(['K']))).details.sites?.retired).toBe(0);
      expect(await retiredIds()).toEqual([]);
      expect((await sync(complete(['K']))).details.sites?.retired).toBe(1);
      expect(await retiredIds()).toEqual(['R']);
    });

    // ---- Non-prod scoping with existing records ----

    it('non-prod live with a subset: existing records missing from the scoped walk are never retired (4 runs)', async () => {
      await setCap(100);
      await sync(complete(['NP1', 'NP2', 'NP3']), {
        assets: [asset('np-a1', 'NP1'), asset('np-a2', 'NP2')],
      });
      const [original] = await q<{ value: unknown }>(
        `SELECT value FROM core.setting WHERE key = 'poll.subset_external_ids'`,
      );
      await admin.query(
        `UPDATE core.setting SET value = '["np-a1"]'::jsonb WHERE key = 'poll.subset_external_ids'`,
      );
      try {
        let siteCalls = 0;
        let assetCalls = 0;
        const fake = {
          sourceSystem: 'datoms',
          listAssets: () => {
            assetCalls++;
            return Promise.resolve({
              assets: [asset('np-a1', 'NP1'), asset('np-a2', 'NP2')],
              total: 2,
              complete: true,
            });
          },
          listSites: () => {
            siteCalls++;
            return Promise.resolve(complete(['NP1', 'NP2', 'NP3']));
          },
          readLatest: () => (async function* () {})(),
          refreshBudgetShare: () => Promise.resolve(),
          setFleetSize: () => undefined,
          slowdownFactor: () => Promise.resolve(1 as const),
        } as unknown as WorkerConnector;
        const scheduler = {
          register() {},
          requestEarly: () => 'started',
        } as unknown as SchedulerService;
        const metrics = new (class extends Metrics {
          increment(): void {}
        })();
        const job = new CatalogueSyncJob(db, fake, metrics, scheduler, 'live', {
          appEnv: 'dev',
        } as WorkerConfig);
        for (let i = 0; i < 4; i++) {
          const details = await job.run();
          expect(details.sites).toMatchObject({ listed: 1, complete: false, retired: 0 });
          expect(details).toMatchObject({ complete: false, retired: 0 });
        }
        expect({ siteCalls, assetCalls }).toEqual({ siteCalls: 4, assetCalls: 4 });
        expect(await retiredIds()).toEqual([]);
        expect((await q(`SELECT 1 FROM core.asset WHERE retired_at IS NOT NULL`)).length).toBe(0);
        // None of the scoped runs counts as a complete site walk for a later prod baseline.
        const complete_ = await q(
          `SELECT 1 FROM integration.sync_run WHERE details->'sites'->>'complete' = 'true'`,
        );
        expect(complete_.length).toBe(1);
      } finally {
        await admin.query(
          `UPDATE core.setting SET value = $1::jsonb WHERE key = 'poll.subset_external_ids'`,
          [JSON.stringify(original?.value ?? null)],
        );
      }
    });
  },
);
