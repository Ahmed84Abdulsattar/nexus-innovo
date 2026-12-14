import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import {
  runCatalogueSync,
  type ListSitesOptions,
  type SourceAsset,
  type SourceConnector,
  type SourceSite,
  type SourceSiteCatalogue,
} from '@nexus/connectors-core';
import { createDatomsConnector } from '@nexus/connectors-datoms';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { syncRunDetailsSchema, type CatalogueWarning } from '@nexus/shared';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCallLog, CursorPageSizeStore } from '../src/budget/api-call-store.js';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import {
  KyselyCatalogueRepository,
  SITES_STATE_CURSOR_JOB,
} from '../src/catalogue/kysely-catalogue.repository.js';
import type { WorkerConfig } from '../src/config/env.js';
import { AssetStateJob } from '../src/jobs/asset-state.job.js';
import { CatalogueSyncJob } from '../src/jobs/catalogue-sync.job.js';
import { DatomsAuthGate } from '../src/jobs/datoms-auth-gate.js';
import { LivePollJob } from '../src/jobs/live-poll.job.js';
import { WorkerConnector } from '../src/jobs/worker-connector.js';
import { Metrics } from '../src/observability/metrics.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';

/**
 * D21-06e on PostgreSQL, writing as the nexus_worker role (so the column grants on `core.source_site` and
 * `core.project_source` are tested too): the site step of the catalogue sync, `upsertSites` on change only, the safe
 * site retire, the 403 isolation through the real DATOMS client on fixtures, and one site walk per run. Fixtures and
 * in-memory connectors only (`DATOMS_LIVE` is never set).
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'D21-06e site walk on PostgreSQL',
  { timeout: 120_000 },
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let db: Database;
    let repo: KyselyCatalogueRepository;
    let clock = 0;

    const scheduler = {
      register() {},
      requestEarly: () => 'started',
    } as unknown as SchedulerService;

    const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
      (await admin.query<T>(text, values)).rows;

    /** The worker's wrapper over the DATOMS connector on fixtures, with every call persisted (as in jobs.module). */
    function fixtureWorker(sitePages?: string[]) {
      const calls = new ApiCallLog(db);
      return new WorkerConnector(
        () => Promise.resolve(1),
        (maxShare) =>
          createDatomsConnector({
            env: { DATOMS_LIVE: 'false' },
            maxShare,
            maxShareCeiling: 1,
            callStore: calls,
            pageSizes: new CursorPageSizeStore(db),
            ...(sitePages ? { fixtures: { sitePages } } : {}),
          }),
        { warn() {} },
        1,
      );
    }

    /** A test double of the worker's wrapper over any connector. */
    const asWorker = (c: SourceConnector): WorkerConnector =>
      Object.assign(c, {
        refreshBudgetShare: () => Promise.resolve(),
        setFleetSize: () => undefined,
        slowdownFactor: () => Promise.resolve(1 as const),
      }) as unknown as WorkerConnector;

    function capturingMetrics() {
      const increments: string[] = [];
      const metrics = new (class extends Metrics {
        increment(name: string, attributes?: Record<string, string | number>): void {
          increments.push(`${name}:${String(attributes?.['code'])}`);
        }
      })();
      return { metrics, increments };
    }

    const site = (id: string, over: Partial<SourceSite> = {}): SourceSite => ({
      externalId: id,
      name: `Site ${id}`,
      ...over,
    });
    const complete = (sites: SourceSite[]): SourceSiteCatalogue => ({
      sites,
      total: sites.length,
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

    /** One sync through the Kysely repository with a controlled clock (an hour passes between calls). */
    async function sync(
      sites: SourceSiteCatalogue | Error,
      assets: SourceAsset[] = [asset('d21-06e-a1')],
    ) {
      const warnings: CatalogueWarning[] = [];
      let siteCalls = 0;
      clock += 60 * 60_000;
      let tick = 0;
      const { details } = await runCatalogueSync({
        connector: {
          sourceSystem: 'datoms',
          listAssets: () => Promise.resolve({ assets, total: assets.length, complete: true }),
          listSites: () => {
            siteCalls++;
            return sites instanceof Error ? Promise.reject(sites) : Promise.resolve(sites);
          },
        },
        repo,
        settings: (await loadCatalogueSettings(db)).retire,
        onWarning: (w) => warnings.push(w),
        now: () => new Date(clock + 1_000 * tick++),
      });
      expect(siteCalls).toBe(1);
      return { details, warnings };
    }

    const record = async (id: string) =>
      (
        await q<{
          name: string | null;
          site_type_id: string | null;
          site_type_name: string | null;
          latitude: string | null;
          longitude: string | null;
          retired: boolean;
          updated_at: Date;
          first_seen_at: Date;
          last_seen_at: Date;
        }>(
          `SELECT name, site_type_id, site_type_name, latitude::text, longitude::text,
                retired_at IS NOT NULL AS retired, updated_at, first_seen_at, last_seen_at
           FROM core.source_site WHERE source_system = 'datoms' AND external_id = $1`,
          [id],
        )
      )[0];

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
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
                  integration.cursor, integration.api_call RESTART IDENTITY CASCADE`,
      );
      await admin.query(
        `UPDATE core.setting SET value = 'true'::jsonb WHERE key = 'catalogue.sites_enabled'`,
      );
      await admin.query(
        `UPDATE core.setting SET value = '1'::jsonb WHERE key = 'catalogue.retire_max_sites_per_run'`,
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    // ---- Records: written on change only (step 3) ----

    it('upsertSites inserts, then a re-run writes nothing (updated_at stays); a change is written on change only', async () => {
      const at1 = new Date('2026-12-08T08:00:00Z');
      const first = [
        site('R1', {
          siteTypeId: '12',
          siteTypeName: 'Water Treatment Plant',
          latitude: 18.5204,
          longitude: 73.8567,
        }),
        site('R2'),
      ];
      expect(await repo.upsertSites('datoms', first, at1)).toEqual({
        inserted: 2,
        updated: 0,
        unchanged: 0,
        reappeared: 0,
      });
      const r1 = await record('R1');
      expect(r1).toMatchObject({
        name: 'Site R1',
        site_type_id: '12',
        site_type_name: 'Water Treatment Plant',
        latitude: '18.520400',
        longitude: '73.856700',
        retired: false,
      });
      expect(r1!.first_seen_at).toEqual(at1);

      // The same walk at the same time: no statement touches the row (IS DISTINCT FROM), so updated_at stays.
      expect(await repo.upsertSites('datoms', first, at1)).toEqual({
        inserted: 0,
        updated: 0,
        unchanged: 2,
        reappeared: 0,
      });
      expect((await record('R1'))!.updated_at).toEqual(r1!.updated_at);

      // The next run: no field is written; only last_seen_at moves (once per run; the touch trigger moves updated_at
      // with it, as for assets).
      const at2 = new Date('2026-12-08T09:00:00Z');
      expect(await repo.upsertSites('datoms', first, at2)).toEqual({
        inserted: 0,
        updated: 0,
        unchanged: 2,
        reappeared: 0,
      });
      const again = await record('R1');
      expect(again).toMatchObject({
        name: 'Site R1',
        site_type_id: '12',
        latitude: '18.520400',
        first_seen_at: at1,
        last_seen_at: at2,
      });

      const r2Before = await record('R2');
      expect(
        await repo.upsertSites('datoms', [first[0]!, site('R2', { name: 'Renamed' })], at2),
      ).toMatchObject({ updated: 1, unchanged: 1 });
      expect((await record('R2'))!.name).toBe('Renamed');
      expect((await record('R2'))!.updated_at.getTime()).toBeGreaterThan(
        r2Before!.updated_at.getTime(),
      );
      // R1 was not written at all (same time, same fields).
      expect((await record('R1'))!.updated_at).toEqual(again!.updated_at);
    });

    it('pairs: an absent name keeps the stored one; a null type or position pair is stored as null; extra decimals are no change', async () => {
      const at = new Date('2026-12-08T08:00:00Z');
      await repo.upsertSites(
        'datoms',
        [site('P1', { siteTypeId: '7', siteTypeName: 'Plant', latitude: 25.2, longitude: 55.3 })],
        at,
      );
      expect(await repo.upsertSites('datoms', [{ externalId: 'P1' }], at)).toMatchObject({
        updated: 1,
      });
      expect(await record('P1')).toMatchObject({
        name: 'Site P1',
        site_type_id: null,
        site_type_name: null,
        latitude: null,
        longitude: null,
      });
      // More decimals than numeric(9,6) keeps: the second write is not a change.
      const precise = site('P2', { latitude: 25.123456789, longitude: 55.987654321 });
      await repo.upsertSites('datoms', [precise], at);
      expect(await repo.upsertSites('datoms', [precise], at)).toMatchObject({
        updated: 0,
        unchanged: 1,
      });
      expect(await record('P2')).toMatchObject({ latitude: '25.123457', longitude: '55.987654' });
    });

    it('a retired record listed again comes back (reappeared)', async () => {
      const at = new Date('2026-12-08T08:00:00Z');
      await repo.upsertSites('datoms', [site('B1')], at);
      await admin.query(`UPDATE core.source_site SET retired_at = now() WHERE external_id = 'B1'`);
      expect(
        await repo.upsertSites('datoms', [site('B1')], new Date('2026-12-08T09:00:00Z')),
      ).toEqual({ inserted: 0, updated: 0, unchanged: 1, reappeared: 1 });
      expect((await record('B1'))!.retired).toBe(false);
    });

    it('a batch above 1,000 sites is written in batches, then a re-run writes nothing', async () => {
      const many = Array.from({ length: 1_203 }, (_, i) => site(`M${i}`));
      const at = new Date('2026-12-08T08:00:00Z');
      expect((await repo.upsertSites('datoms', many, at)).inserted).toBe(1_203);
      expect(
        await repo.upsertSites('datoms', many, new Date('2026-12-08T09:00:00Z')),
      ).toMatchObject({ inserted: 0, updated: 0, unchanged: 1_203 });
    });

    // ---- Safe retire (step 4) ----

    it('a site missing from 2 complete walks is retired with its active link (never deleted, project kept)', async () => {
      const projectId = (
        await q<{ id: string }>(
          `INSERT INTO core.project (name) VALUES ('D21-06e retire project') RETURNING id`,
        )
      )[0]!.id;
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
         VALUES ($1, 'datoms', 'X2', 'auto_name', false)`,
        [projectId],
      );
      const both = complete([site('X1'), site('X2')]);
      const one = complete([site('X1')]);
      expect((await sync(both)).details.sites).toMatchObject({ inserted: 2, complete: true });
      expect((await sync(one)).details.sites?.retired).toBe(0); // miss 1
      const { details } = await sync(one); // miss 2
      expect(details.sites).toMatchObject({ retired: 1, complete: true, state: 'read' });
      expect(syncRunDetailsSchema.parse(details)).toEqual(details);
      expect((await record('X2'))!.retired).toBe(true);
      const [link] = await q<{ retired: boolean; unlinked: boolean }>(
        `SELECT retired_at IS NOT NULL AS retired, unlinked_at IS NOT NULL AS unlinked
           FROM core.project_source WHERE external_id = 'X2'`,
      );
      expect(link).toEqual({ retired: true, unlinked: false });
      const [project] = await q<{ retired: boolean }>(
        `SELECT retired_at IS NOT NULL AS retired FROM core.project WHERE id = $1`,
        [projectId],
      );
      expect(project).toEqual({ retired: false }); // D21-06f, not here
      expect((await q(`SELECT 1 FROM core.source_site`)).length).toBe(2);
    });

    it('incomplete walks and a 403 retire nothing and do not count as misses', async () => {
      const both = complete([site('I1'), site('I2')]);
      const one = complete([site('I1')]);
      const forbidden = Object.assign(new Error('HTTP 403 body text'), {
        kind: 'auth',
        authScope: 'endpoint',
        status: 403,
      });
      Object.defineProperty(forbidden, 'name', { value: 'DatomsApiError' });
      await sync(both);
      await sync({ ...one, complete: false, total: 2, invalidRows: 1 });
      expect((await sync(forbidden)).details.sites?.state).toBe('forbidden');
      await sync({ ...one, complete: false, total: 2, invalidRows: 1 });
      // The first complete miss: miss 1 only.
      expect((await sync(one)).details.sites).toMatchObject({ complete: true, retired: 0 });
      expect((await record('I2'))!.retired).toBe(false);
    });

    it('more due than catalogue.retire_max_sites_per_run: none retired and site_retire_blocked', async () => {
      const three = complete([site('C1'), site('C2'), site('C3')]);
      const one = complete([site('C1')]);
      await sync(three);
      await sync(one);
      const { details, warnings } = await sync(one);
      expect(details.sites?.retired).toBe(0);
      expect(warnings).toContainEqual({
        code: 'site_retire_blocked',
        wouldRetire: 2,
        maxPerRun: 1,
        reason: 'over_cap',
      });
      expect((await q(`SELECT 1 FROM core.source_site WHERE retired_at IS NOT NULL`)).length).toBe(
        0,
      );
      const [run] = await q<{ status: string }>(
        `SELECT status FROM integration.sync_run ORDER BY id DESC LIMIT 1`,
      );
      expect(run).toEqual({ status: 'partial' });
    });

    it('M1: complete walks of 0 sites while active records exist retire nothing; the last active site stays', async () => {
      await admin.query(
        `UPDATE core.setting SET value = '100'::jsonb WHERE key = 'catalogue.retire_max_sites_per_run'`,
      );
      await sync(complete([site('E1'), site('E2')]));
      for (let i = 0; i < 4; i++) {
        const { details, warnings } = await sync(complete([]));
        expect(details.sites).toMatchObject({ complete: true, listed: 0, retired: 0 });
        expect(warnings).toContainEqual({
          code: 'site_retire_blocked',
          wouldRetire: 2,
          maxPerRun: 100,
          reason: 'empty_walk',
        });
      }
      expect((await q(`SELECT 1 FROM core.source_site WHERE retired_at IS NULL`)).length).toBe(2);
    });

    // ---- The job: fixtures through the real client, one walk per run, 403 isolation (steps 1, 2, 6) ----

    it('fixtures: one site walk per run (one sites.list row per page); a re-run writes nothing', async () => {
      const job = new CatalogueSyncJob(db, fixtureWorker(), capturingMetrics().metrics, scheduler);
      const first = await job.run();
      // The default synthetic walk is complete (5 of 5): a quiet run, nothing to retire.
      expect(first.sites).toMatchObject({
        state: 'read',
        listed: 5,
        total: 5,
        complete: true,
        inserted: 5,
        invalid: 0,
        retired: 0,
      });
      expect(first.warnings).toEqual([]);
      // GHAFWOODS (1270): nothing invented; 4127: type and position as the sample gives them.
      expect(await record('1270')).toMatchObject({
        name: 'GHAFWOODS',
        site_type_id: null,
        latitude: null,
      });
      expect(await record('4127')).toMatchObject({ site_type_id: '12' });
      expect((await record('4127'))!.latitude).not.toBeNull();
      const callsAfter = async () =>
        Number(
          (
            await q<{ n: string }>(
              `SELECT count(*) AS n FROM integration.api_call WHERE endpoint = 'sites.list'`,
            )
          )[0]!.n,
        );
      // One walk = its two fixture pages (at the 500-site target, one 1,000-site page: one call).
      expect(await callsAfter()).toBe(2);
      const fields = `SELECT external_id, name, site_type_id, site_type_name, latitude::text, longitude::text,
                             first_seen_at, retired_at FROM core.source_site ORDER BY external_id`;
      const before = await q(fields);
      const second = await job.run();
      expect(second.sites).toMatchObject({ inserted: 0, updated: 0, unchanged: 5 });
      expect(await callsAfter()).toBe(4);
      expect(await q(fields)).toEqual(before);
    });

    it('a one-page site list: exactly one sites.list row in integration.api_call per run', async () => {
      const job = new CatalogueSyncJob(
        db,
        fixtureWorker(['sites-list-empty.json']),
        capturingMetrics().metrics,
        scheduler,
      );
      for (let run = 1; run <= 3; run++) {
        const details = await job.run();
        expect(details.sites).toMatchObject({ state: 'read', complete: true, listed: 0 });
        const n = (
          await q<{ n: string }>(
            `SELECT count(*) AS n FROM integration.api_call WHERE endpoint = 'sites.list'`,
          )
        )[0]!.n;
        expect(Number(n)).toBe(run);
      }
    });

    it('a sites 403 (real client, fixtures) never trips the shared pause: asset walk, poll and asset state go on', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn');
      const connector = fixtureWorker(['sites-403.json']);
      const gate = new DatomsAuthGate();
      const { metrics, increments } = capturingMetrics();
      const job = new CatalogueSyncJob(
        db,
        connector,
        metrics,
        scheduler,
        'fixtures',
        undefined,
        gate,
      );
      const first = await job.run();
      expect(first.sites).toMatchObject({ state: 'forbidden', listed: 0, complete: false });
      expect(first).toMatchObject({ seen: 22, inserted: 22, complete: true });
      expect(first.warnings).toContainEqual({ code: 'sites_forbidden' });
      expect(gate.paused).toBe(false);
      expect((await q(`SELECT 1 FROM core.source_site`)).length).toBe(0);
      const second = await job.run();
      expect(second.sites?.state).toBe('forbidden');
      expect(gate.paused).toBe(false);

      // sites_forbidden once per run (metric), the named log once per state change.
      expect(increments.filter((i) => i === 'nexus.sync.warning:sites_forbidden')).toHaveLength(2);
      const forbiddenLogs = warn.mock.calls.filter((c) =>
        String(c[0]).includes('"nexus.datoms.sites_forbidden"'),
      );
      expect(forbiddenLogs).toHaveLength(1);
      // A fixed text: nothing DATOMS sent (its error code or body) and no secret.
      expect(String(forbiddenLogs[0]![0])).not.toMatch(/FORBIDDEN|Bearer|token/);
      // The per-run warning line is not repeated for sites_forbidden.
      expect(
        warn.mock.calls.filter((c) => /"code":"sites_forbidden"/.test(String(c[0]))),
      ).toHaveLength(0);
      const [cursor] = await q<{ value: { state: string } }>(
        `SELECT value FROM integration.cursor WHERE source_system = 'datoms' AND job = $1`,
        [SITES_STATE_CURSOR_JOB],
      );
      expect(cursor!.value.state).toBe('forbidden');

      // The poll and the asset state run with the same connector and gate.
      const calls = new ApiCallLog(db);
      const poll = new LivePollJob(
        db,
        connector,
        metrics,
        scheduler,
        job,
        { appEnv: 'local' } as WorkerConfig,
        calls,
        'fixtures',
        gate,
      );
      await poll.run(new AbortController().signal);
      const state = new AssetStateJob(db, connector, scheduler, job, 'fixtures', undefined, gate);
      await state.run();
      const jobs = await q<{ job: string; status: string }>(
        `SELECT job, status FROM integration.sync_run WHERE job IN ('live_poll', 'asset_state') ORDER BY job`,
      );
      expect(jobs.map((j) => j.job)).toEqual(['asset_state', 'live_poll']);
      expect(jobs.every((j) => j.status !== 'failed')).toBe(true);
      expect(gate.paused).toBe(false);
    });

    it('the forbidden state returns to read: logged once as cleared, the cursor follows', async () => {
      const log = vi.spyOn(Logger.prototype, 'log');
      let forbid = true;
      const fake: SourceConnector = {
        sourceSystem: 'datoms',
        listAssets: () => Promise.resolve({ assets: [], total: 0, complete: true }),
        listSites: () => {
          if (!forbid) return Promise.resolve(complete([site('F1')]));
          const e = Object.assign(new Error('403'), { kind: 'auth', authScope: 'endpoint' });
          Object.defineProperty(e, 'name', { value: 'DatomsApiError' });
          return Promise.reject(e);
        },
        readLatest: () => (async function* () {})(),
      };
      const job = new CatalogueSyncJob(db, asWorker(fake), capturingMetrics().metrics, scheduler);
      await job.run();
      forbid = false;
      await job.run();
      await job.run();
      expect(
        log.mock.calls.filter((c) => String(c[0]).includes('nexus.datoms.sites_forbidden_cleared')),
      ).toHaveLength(1);
      const [cursor] = await q<{ value: { state: string } }>(
        `SELECT value FROM integration.cursor WHERE job = $1`,
        [SITES_STATE_CURSOR_JOB],
      );
      expect(cursor!.value.state).toBe('read');
    });

    it('a 401 from the site list is the shared pause: the run fails and the gate trips', async () => {
      const fake: SourceConnector = {
        sourceSystem: 'datoms',
        listAssets: () => Promise.resolve({ assets: [], total: 0, complete: true }),
        listSites: () => {
          const e = Object.assign(new Error('401'), {
            kind: 'auth',
            authScope: 'all',
            status: 401,
          });
          Object.defineProperty(e, 'name', { value: 'DatomsApiError' });
          return Promise.reject(e);
        },
        readLatest: () => (async function* () {})(),
      };
      const gate = new DatomsAuthGate();
      const job = new CatalogueSyncJob(
        db,
        asWorker(fake),
        capturingMetrics().metrics,
        scheduler,
        'fixtures',
        undefined,
        gate,
      );
      await expect(job.run()).rejects.toMatchObject({ status: 401 });
      expect(gate.paused).toBe(true);
    });

    it('a budget skip or a 429 on the site list: failed with a code and sites_failed (partial), the asset walk goes on', async () => {
      const skip = Object.assign(new Error('skipped'), { waitMs: 60_000 });
      Object.defineProperty(skip, 'name', { value: 'BudgetSkippedError' });
      const limited = Object.assign(new Error('HTTP 429 body'), {
        kind: 'rate_limited',
        status: 429,
      });
      Object.defineProperty(limited, 'name', { value: 'DatomsApiError' });
      for (const [error, code] of [
        [skip, 'BudgetSkippedError'],
        [limited, 'DatomsApiError:429'],
      ] as const) {
        const { details, warnings } = await sync(error, [asset(`d21-06e-${code}`)]);
        expect(details.sites).toMatchObject({ state: 'failed', errorCode: code, retired: 0 });
        expect(details.inserted).toBe(1);
        expect(syncRunDetailsSchema.parse(details)).toEqual(details);
        // Security review L3: a warning, so the run is partial (never a quiet ok).
        expect(warnings).toEqual([{ code: 'sites_failed', errorCode: code }]);
        const [run] = await q<{ status: string; body: string }>(
          `SELECT status, details::text AS body FROM integration.sync_run ORDER BY id DESC LIMIT 1`,
        );
        expect(run!.status).toBe('partial');
        expect(run!.body).not.toContain('body');
      }
    });

    // ---- Security review fixes (M1, L1, L2) ----

    it('M1: a non-prod live run with poll.subset_external_ids = null refuses: no call, nothing retired (sites or assets)', async () => {
      // Known sites R1, R2 and an asset; then one complete miss of R2 (a second one would retire it).
      await sync(complete([site('R1'), site('R2')]), [asset('m1-a1'), asset('m1-a2')]);
      await sync(complete([site('R1')]), [asset('m1-a1'), asset('m1-a2')]);
      const [original] = await q<{ value: unknown }>(
        `SELECT value FROM core.setting WHERE key = 'poll.subset_external_ids'`,
      );
      await admin.query(
        `UPDATE core.setting SET value = 'null'::jsonb WHERE key = 'poll.subset_external_ids'`,
      );
      try {
        let siteCalls = 0;
        let assetCalls = 0;
        const fake: SourceConnector = {
          sourceSystem: 'datoms',
          listAssets: () => {
            assetCalls++;
            return Promise.resolve({ assets: [asset('m1-a1')], total: 1, complete: true });
          },
          listSites: () => {
            siteCalls++;
            return Promise.resolve(complete([site('R1')]));
          },
          readLatest: () => (async function* () {})(),
        };
        // `live` only selects the scope rules: the connector is in memory, no DATOMS call is made.
        for (const config of [{ appEnv: 'dev' } as WorkerConfig, undefined]) {
          const job = new CatalogueSyncJob(
            db,
            asWorker(fake),
            capturingMetrics().metrics,
            scheduler,
            'live',
            config,
          );
          await expect(job.run()).rejects.toThrow(
            /outside prod needs poll.subset_external_ids.*catalogue sync refuses to run/,
          );
        }
        expect({ siteCalls, assetCalls }).toEqual({ siteCalls: 0, assetCalls: 0 });
        const [run] = await q<{ status: string }>(
          `SELECT status FROM integration.sync_run ORDER BY id DESC LIMIT 1`,
        );
        expect(run).toEqual({ status: 'failed' });

        // Belt and braces: an EMPTY list is scoped too (keeps nothing, forced incomplete), never the unscoped walk.
        await admin.query(
          `UPDATE core.setting SET value = '[]'::jsonb WHERE key = 'poll.subset_external_ids'`,
        );
        const job = new CatalogueSyncJob(
          db,
          asWorker(fake),
          capturingMetrics().metrics,
          scheduler,
          'live',
          { appEnv: 'dev' } as WorkerConfig,
        );
        for (let i = 0; i < 3; i++) {
          const details = await job.run();
          expect(details).toMatchObject({ complete: false, retired: 0 });
          expect(details.sites).toMatchObject({ complete: false, listed: 0, retired: 0 });
        }
        expect(
          (await q(`SELECT 1 FROM core.source_site WHERE retired_at IS NOT NULL`)).length,
        ).toBe(0);
        expect((await q(`SELECT 1 FROM core.asset WHERE retired_at IS NOT NULL`)).length).toBe(0);
      } finally {
        await admin.query(
          `UPDATE core.setting SET value = $1::jsonb WHERE key = 'poll.subset_external_ids'`,
          [JSON.stringify(original?.value ?? null)],
        );
      }
    });

    it('L1: complete walks that list only a NEW id never retire the last known site, on any run (no_overlap)', async () => {
      const projectId = (
        await q<{ id: string }>(
          `INSERT INTO core.project (name) VALUES ('D21-06e L1 project') RETURNING id`,
        )
      )[0]!.id;
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
         VALUES ($1, 'datoms', '1270', 'auto_name', false)`,
        [projectId],
      );
      await sync(complete([site('1270')])); // run 0
      await sync(complete([site('9001')])); // run 1: miss 1
      // Runs 2 to 5: due each time; the baseline moves on, but 9001 was never seen together with 1270.
      for (let run = 2; run <= 5; run++) {
        const { details, warnings } = await sync(complete([site('9001')]));
        expect(details.sites, `run ${run}`).toMatchObject({ complete: true, retired: 0 });
        expect(warnings, `run ${run}`).toEqual([
          { code: 'site_retire_blocked', wouldRetire: 1, maxPerRun: 1, reason: 'no_overlap' },
        ]);
        expect(syncRunDetailsSchema.parse(details)).toEqual(details);
        expect((await record('1270'))!.retired, `run ${run}`).toBe(false);
      }
      const [link] = await q<{ retired: boolean }>(
        `SELECT retired_at IS NOT NULL AS retired FROM core.project_source WHERE external_id = '1270'`,
      );
      expect(link).toEqual({ retired: false });
    });

    it('a site retired in a run whose asset walk then fails stays on record: the failed sync_run keeps details.sites', async () => {
      await sync(complete([site('F1'), site('F2')]));
      await sync(complete([site('F1')])); // miss 1
      clock += 60 * 60_000;
      await expect(
        runCatalogueSync({
          connector: {
            sourceSystem: 'datoms',
            listAssets: () => Promise.reject(new Error('asset walk 5xx')),
            listSites: () => Promise.resolve(complete([site('F1')])),
          },
          repo,
          settings: (await loadCatalogueSettings(db)).retire,
          now: () => new Date(clock),
        }),
      ).rejects.toThrow('asset walk 5xx');
      expect((await record('F2'))!.retired).toBe(true);
      const [run] = await q<{ status: string; details: unknown; items_written: number }>(
        `SELECT status, details, items_written FROM integration.sync_run ORDER BY id DESC LIMIT 1`,
      );
      expect(run!.status).toBe('failed');
      expect(run!.items_written).toBe(1);
      expect(run!.details).toMatchObject({
        complete: false,
        seen: 0,
        sites: { state: 'read', complete: true, retired: 1 },
      });
      expect(syncRunDetailsSchema.parse(run!.details)).toEqual(run!.details);
    });

    it('L2: the retire UPDATE re-checks last_seen_at against the baseline; links follow the returned rows only', async () => {
      const projectId = (
        await q<{ id: string }>(
          `INSERT INTO core.project (name) VALUES ('D21-06e L2 project') RETURNING id`,
        )
      )[0]!.id;
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
         VALUES ($1, 'datoms', 'L2a', 'auto_name', false), ($1, 'datoms', 'L2b', 'auto_name', false)`,
        [projectId],
      );
      const seen = new Date('2026-12-08T09:00:00Z');
      await repo.upsertSites('datoms', [site('L2a')], new Date('2026-12-08T07:00:00Z'));
      await repo.upsertSites('datoms', [site('L2b')], seen); // seen since the baseline (a concurrent walk)
      const retired = await repo.retireSites(
        'datoms',
        ['L2a', 'L2b'],
        new Date('2026-12-08T10:00:00Z'),
        new Date('2026-12-08T08:00:00Z'),
      );
      expect(retired).toBe(1);
      expect((await record('L2a'))!.retired).toBe(true);
      expect((await record('L2b'))!.retired).toBe(false);
      const links = await q<{ external_id: string; retired: boolean }>(
        `SELECT external_id, retired_at IS NOT NULL AS retired FROM core.project_source
          WHERE project_id = $1 ORDER BY external_id`,
        [projectId],
      );
      expect(links).toEqual([
        { external_id: 'L2a', retired: true },
        { external_id: 'L2b', retired: false },
      ]);
      // last_seen_at equal to the baseline is "seen", not a miss.
      expect(await repo.retireSites('datoms', ['L2b'], new Date(), seen)).toBe(0);
    });

    it('non-prod live subset: only the subset assets’ sites are written, the walk is incomplete, nothing retired', async () => {
      const [original] = await q<{ value: unknown }>(
        `SELECT value FROM core.setting WHERE key = 'poll.subset_external_ids'`,
      );
      await admin.query(
        `UPDATE core.setting SET value = '["n1"]'::jsonb WHERE key = 'poll.subset_external_ids'`,
      );
      try {
        let siteCalls = 0;
        let assetCalls = 0;
        const fake: SourceConnector = {
          sourceSystem: 'datoms',
          listAssets: () => {
            assetCalls++;
            return Promise.resolve({
              assets: [asset('n1', 'NS1'), asset('n2', 'NS2')],
              total: 2,
              complete: true,
            });
          },
          listSites: (_o?: ListSitesOptions) => {
            siteCalls++;
            return Promise.resolve(complete([site('NS1'), site('NS2'), site('NS9')]));
          },
          readLatest: () => (async function* () {})(),
        };
        // `live` here only selects the subset path: the connector is in memory, no DATOMS call is made.
        const job = new CatalogueSyncJob(
          db,
          asWorker(fake),
          capturingMetrics().metrics,
          scheduler,
          'live',
          { appEnv: 'dev' } as WorkerConfig,
        );
        const details = await job.run();
        expect(details.sites).toMatchObject({ state: 'read', listed: 1, complete: false });
        expect(details.warnings).toContainEqual({ code: 'sites_incomplete', listed: 1, total: 1 });
        expect(
          (await q<{ external_id: string }>(`SELECT external_id FROM core.source_site`)).map(
            (r) => r.external_id,
          ),
        ).toEqual(['NS1']);
        expect({ siteCalls, assetCalls }).toEqual({ siteCalls: 1, assetCalls: 1 });
        // Twice more: still incomplete, nothing retired.
        await job.run();
        expect((await job.run()).sites).toMatchObject({ retired: 0, complete: false });
      } finally {
        await admin.query(
          `UPDATE core.setting SET value = $1::jsonb WHERE key = 'poll.subset_external_ids'`,
          [JSON.stringify(original?.value ?? null)],
        );
      }
    });

    it('catalogue.sites_enabled = false: no call, state disabled; an invalid value fails closed the same way', async () => {
      let siteCalls = 0;
      const fake: SourceConnector = {
        sourceSystem: 'datoms',
        listAssets: () => Promise.resolve({ assets: [], total: 0, complete: true }),
        listSites: () => {
          siteCalls++;
          return Promise.resolve(complete([]));
        },
        readLatest: () => (async function* () {})(),
      };
      const job = new CatalogueSyncJob(db, asWorker(fake), capturingMetrics().metrics, scheduler);
      for (const value of [`false`, `"yes"`]) {
        await admin.query(
          `UPDATE core.setting SET value = $1::jsonb WHERE key = 'catalogue.sites_enabled'`,
          [value],
        );
        expect((await job.run()).sites?.state).toBe('disabled');
      }
      expect(siteCalls).toBe(0);
    });
  },
);
