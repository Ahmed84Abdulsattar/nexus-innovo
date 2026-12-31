import {
  AutodeskOssConnector,
  AutodeskSignInClient,
  TRANSLATE_JOB_SCOPES,
  createAutodeskRequestBudget,
} from '@nexus/connectors-autodesk-forma';
import {
  OSS_FAKE_JOB_URL,
  OSS_FAKE_TOKEN_URL,
  OssShapedBuckets,
  ossFakeObjectId,
} from '@nexus/connectors-core/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { AUTODESK_OSS_SOURCE_SYSTEM, syncRunDetailsSchema } from '@nexus/shared';
import { generateKeyPairSync } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JobRunContext } from '../src/common/job-runner.js';
import type { WorkerConfig } from '../src/config/env.js';
import { ossModelSource } from '../src/jobs/bim-source-sync/autodesk-model-source.js';
import { OssBimSourceSyncJob } from '../src/jobs/bim-source-sync/bim-source-sync.job.js';
import {
  runBimSourceSync,
  type BimSourceSyncMemory,
  type BimSourceSyncOutcome,
} from '../src/jobs/bim-source-sync/bim-source-sync.js';
import { MODEL_TRANSLATE_STEP_NAME } from '../src/jobs/bim-source-sync/model-translate-step.js';
import { workerOssBimSourceSyncSteps } from '../src/jobs/jobs.module.js';
import type { Metrics } from '../src/observability/metrics.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';

/**
 * P2-OSS on PostgreSQL, as the role `nexus_worker`: the Forge bucket source (`autodesk_oss`, ADR 0027) through the
 * REAL worker steps (`workerOssBimSourceSyncSteps`: link, track, model-translate, levels-plans, model-sync), with the
 * real bucket connector against the kit's synthetic buckets (`OssShapedBuckets`; no network). Every bucket, key and
 * job number is made up.
 */

const SOURCE = AUTODESK_OSS_SOURCE_SYSTEM;
const BUCKET = 'synthetic-models';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'P2-OSS Forge bucket source (PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let db: Database;
    let clock: number;
    let fake: OssShapedBuckets;
    let connector: AutodeskOssConnector;
    let memory: BimSourceSyncMemory;

    const rows = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
      (await admin.query<T>(sql, params)).rows;
    const context = (): JobRunContext => {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        deadlineAt: clock + 3_000_000,
        remainingMs: () => 3_000_000,
        timedOut: false,
        call: async (fn) => fn(controller.signal),
      };
    };
    const config = { autodeskShapeReaderEnabled: false } as WorkerConfig;
    const steps = () => workerOssBimSourceSyncSteps(connector, config)!;
    const run = (): Promise<BimSourceSyncOutcome> =>
      runBimSourceSync(
        {
          db,
          source: ossModelSource(connector),
          steps: steps(),
          memory,
          now: () => new Date(clock),
        },
        context(),
      );
    const tick = (): void => void (clock += 15 * MINUTE);
    const objectId = (key: string): string => ossFakeObjectId(BUCKET, key);
    const translateStep = (outcome: BimSourceSyncOutcome) =>
      outcome.details.steps.find((s) => s.name === MODEL_TRANSLATE_STEP_NAME);
    const jobsFor = (key: string) => fake.jobs.filter((j) => j.objectId === objectId(key));
    const versionsOf = (key: string) =>
      rows<{ result: string | null; state: string | null; retired: boolean; requested: boolean }>(
        `SELECT v.translate_result AS result, v.translate_source_state AS state, v.retired_at IS NOT NULL AS retired,
              v.translate_requested_at IS NOT NULL AS requested
         FROM bim.source_version v JOIN bim.source_item i ON i.id = v.source_item_id
        WHERE i.external_id = $1 ORDER BY v.version_no`,
        [objectId(key)],
      );
    const modelOf = (key: string) =>
      rows<{ name: string; building: string | null; current: number | null; retired: boolean }>(
        `SELECT m.name, b.name AS building,
              (SELECT count(*)::int FROM bim.model_version mv WHERE mv.model_id = m.id AND mv.status = 'ready') AS current,
              m.retired_at IS NOT NULL AS retired
         FROM bim.model m LEFT JOIN core.building b ON b.id = m.building_id
        WHERE m.source_system = $1 AND m.external_id = $2`,
        [SOURCE, objectId(key)],
      );

    beforeAll(async () => {
      testDb = await createTestDatabase();
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      db = createDatabase({
        url: testDb.adminUrl,
        applicationName: 'test',
        sessionRole: 'nexus_worker',
        poolMax: 4,
      });
    });
    afterAll(async () => {
      await db?.destroy();
      await admin?.end();
      await testDb?.drop();
    });
    beforeEach(async () => {
      clock = Date.parse('2026-12-10T06:00:00Z');
      await admin.query(
        `TRUNCATE bim.source_project, bim.source_item, bim.source_version, bim.source_view, bim.source_level,
                bim.floor_plan, bim.model, bim.model_version, integration.sync_run, integration.cursor
         RESTART IDENTITY CASCADE`,
      );
      await admin.query(`TRUNCATE core.project RESTART IDENTITY CASCADE`);
      await admin.query(
        `UPDATE core.setting SET value = '1'::jsonb WHERE key = 'catalogue.retire_after_misses'`,
      );
      await admin.query(`INSERT INTO core.project (name, code) VALUES ('Synthetic A', 'JOB-A')`);
      fake = new OssShapedBuckets({ buckets: [BUCKET] });
      connector = new AutodeskOssConnector({
        signIn: new AutodeskSignInClient({
          serviceAccount: {
            clientId: 'synthetic-client-id',
            clientSecret: 'synthetic-client-secret',
            serviceAccountId: 'synthetic-service-account',
            keyId: 'synthetic-key-id',
            privateKey,
          },
          fetch: fake.fetch,
          jobScopes: TRANSLATE_JOB_SCOPES,
        }),
        buckets: [BUCKET],
        region: 'EMEA',
        fetch: fake.fetch,
        sleep: () => Promise.resolve(),
        // The budget on the test's clock: weeks of runs in a second must not wait for real minutes of room.
        budget: createAutodeskRequestBudget({ now: () => clock }),
      });
      memory = { budgetRestored: false };
    });

    it('an upload is linked by its job number, converted once, and shown with its building from the key', async () => {
      const key = 'JOB-A/Tower-North/Tower-North.rvt';
      fake.put(BUCKET, key, 'tower v1');
      const first = await run();
      expect(syncRunDetailsSchema.safeParse(first.details).success).toBe(true);
      // One order for the new version, counted in the run's calls; the copy is not read in the run that ordered it.
      expect(jobsFor(key)).toEqual([
        {
          objectId: objectId(key),
          force: false,
          region: 'EMEA',
          scopes: ['data:read', 'data:write'],
        },
      ]);
      expect(translateStep(first)).toMatchObject({ status: 'ok' });
      expect(first.details.calls).toBeGreaterThan(0);
      expect(await versionsOf(key)).toEqual([
        { result: 'ordered', state: null, retired: false, requested: true },
      ]);
      // The model is known, but nothing is shown yet: no version is converted, so no building (model-sync waits).
      expect(await modelOf(key)).toEqual([
        { name: 'Tower-North.rvt', building: null, current: 0, retired: false },
      ]);

      // The next run sees the conversion finished: ready, read, shown. No second order.
      tick();
      await run();
      expect(jobsFor(key)).toHaveLength(1);
      expect((await versionsOf(key))[0]!.result).toBe('ready');
      expect(await modelOf(key)).toEqual([
        { name: 'Tower-North.rvt', building: 'Tower-North', current: 1, retired: false },
      ]);

      // A run later: nothing is ordered again, and the manifest of a ready version is not read again.
      tick();
      const before = fake.calls.length;
      await run();
      expect(jobsFor(key)).toHaveLength(1);
      expect(fake.calls.slice(before).filter((c) => c.path.endsWith('/manifest'))).toHaveLength(0);
    });

    it('a model at the job top is a building by its file name', async () => {
      fake.put(BUCKET, 'JOB-A/Villa.rvt', 'villa');
      await run();
      tick();
      await run();
      expect(await modelOf('JOB-A/Villa.rvt')).toEqual([
        { name: 'Villa.rvt', building: 'Villa', current: 1, retired: false },
      ]);
    });

    it('a changed object is a new version, converted again replacing the old copy; the old version is kept, retired', async () => {
      const key = 'JOB-A/Villa.rvt';
      fake.put(BUCKET, key, 'villa v1');
      await run();
      tick();
      await run();
      fake.put(BUCKET, key, 'villa v2, changed');
      tick();
      await run();
      expect(jobsFor(key).map((j) => j.force)).toEqual([false, true]);
      const after = await versionsOf(key);
      expect(after).toHaveLength(2);
      expect(after[0]).toMatchObject({ result: 'ready', retired: true });
      expect(after[1]).toMatchObject({ result: 'ordered', retired: false });
      tick();
      await run();
      expect((await versionsOf(key))[1]!.result).toBe('ready');
      expect(jobsFor(key)).toHaveLength(2);
      expect(await modelOf(key)).toMatchObject([{ current: 1, retired: false }]);
    });

    it('a failed conversion is said with Autodesk status, and ordered again at most once a day', async () => {
      const key = 'JOB-A/Podium.rvt';
      fake.jobEnd = 'failed';
      fake.put(BUCKET, key, 'podium');
      await run();
      tick();
      const second = await run();
      expect(jobsFor(key)).toHaveLength(1);
      expect(await versionsOf(key)).toEqual([
        { result: 'failed', state: 'failed', retired: false, requested: true },
      ]);
      expect(second.details.notShown).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'model_version',
            name: 'Podium.rvt',
            reason: 'translation_failed',
            sourceState: 'failed',
          }),
        ]),
      );
      // Within the day: not looked at, not ordered.
      for (let i = 0; i < 4; i += 1) {
        tick();
        await run();
      }
      expect(jobsFor(key)).toHaveLength(1);
      // A day after the order: ordered again, replacing the failed copy.
      clock += DAY;
      fake.jobEnd = 'success';
      await run();
      expect(jobsFor(key).map((j) => j.force)).toEqual([false, true]);
      tick();
      await run();
      expect((await versionsOf(key))[0]!.result).toBe('ready');
    });

    it('a refused order is stored with its HTTP status and tried again a day later', async () => {
      const key = 'JOB-A/Refused.rvt';
      fake.put(BUCKET, key, 'refused');
      fake.respondOnce(
        (c) => c.url === OSS_FAKE_JOB_URL,
        () => new Response('{}', { status: 400 }),
      );
      const outcome = await run();
      expect(await versionsOf(key)).toEqual([
        { result: 'refused', state: 'http_400', retired: false, requested: true },
      ]);
      expect(outcome.details.notShown).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reason: 'translation_failed', sourceState: 'http_400' }),
        ]),
      );
      tick();
      await run();
      expect(fake.calls.filter((c) => c.url === OSS_FAKE_JOB_URL)).toHaveLength(1);
      clock += DAY;
      await run();
      expect(fake.calls.filter((c) => c.url === OSS_FAKE_JOB_URL)).toHaveLength(2);
    });

    /** v1 converted and ready; then the same key changes to v2. */
    const changedObject = async (key: string): Promise<void> => {
      fake.put(BUCKET, key, 'villa v1');
      await run();
      tick();
      await run();
      expect((await versionsOf(key))[0]!.result).toBe('ready');
      fake.put(BUCKET, key, 'villa v2, changed');
      tick();
    };
    const manifestReads = (from: number): number =>
      fake.calls.slice(from).filter((c) => c.path.endsWith('/manifest')).length;
    const jobCalls = () => fake.calls.filter((c) => c.url === OSS_FAKE_JOB_URL).length;

    it('review H1: a changed object whose order is refused (403) is never marked ready from the old manifest', async () => {
      const key = 'JOB-A/Villa.rvt';
      await changedObject(key);
      const from = fake.calls.length;
      fake.respondOnce(
        (c) => c.url === OSS_FAKE_JOB_URL,
        () => new Response('{}', { status: 403 }),
      );
      await run();
      expect((await versionsOf(key))[1]).toMatchObject({ result: 'refused', state: 'http_403' });
      // Every run of the next 24 h: no manifest read (it is v1's), no order, still not ready.
      for (let i = 0; i < 4; i += 1) {
        tick();
        await run();
      }
      clock += DAY - 5 * 15 * MINUTE;
      await run();
      expect(manifestReads(from)).toBe(0);
      expect((await versionsOf(key))[1]).toMatchObject({ result: 'refused', retired: false });
      // A day after the refusal: the forced order is sent again; this time the source takes it.
      clock += 5 * 15 * MINUTE;
      await run();
      expect(jobsFor(key).map((j) => j.force)).toEqual([false, true]);
      expect((await versionsOf(key))[1]).toMatchObject({ result: 'ordered' });
      expect(manifestReads(from)).toBe(0);
      tick();
      await run();
      expect((await versionsOf(key))[1]!.result).toBe('ready');
    });

    it('review H1: a changed object whose order has no known answer (5xx) is not ready on the next run', async () => {
      const key = 'JOB-A/Villa.rvt';
      await changedObject(key);
      const from = fake.calls.length;
      const ordersBefore = jobCalls();
      fake.respondOnce(
        (c) => c.url === OSS_FAKE_JOB_URL,
        () => new Response('{}', { status: 503 }),
      );
      await run();
      // A POST is sent once: no retry of an order whose arrival is unknown.
      expect(jobCalls()).toBe(ordersBefore + 1);
      expect((await versionsOf(key))[1]).toMatchObject({ result: 'unconfirmed', state: null });
      tick();
      const next = await run();
      expect(manifestReads(from)).toBe(0);
      expect((await versionsOf(key))[1]!.result).toBe('unconfirmed');
      expect(translateStep(next)).toMatchObject({ status: 'ok' });
      // Not a line yet: it is still being tried.
      expect(
        (next.details.notShown ?? []).filter((l) => l.reason === 'translation_failed'),
      ).toEqual([]);
    });

    it('review re-check: a changed object whose order is taken (200) with a body that cannot be read is ordered once', async () => {
      const key = 'JOB-A/Villa.rvt';
      await changedObject(key);
      const ordersBefore = jobCalls();
      fake.respondOnce(
        (c) => c.url === OSS_FAKE_JOB_URL,
        () => new Response('{"result": "created"', { status: 200 }),
      );
      await run();
      expect(jobCalls()).toBe(ordersBefore + 1);
      expect(
        await rows<{ result: string; tries: number }>(
          `SELECT v.translate_result AS result, v.translate_tries AS tries
             FROM bim.source_version v WHERE v.retired_at IS NULL`,
        ),
      ).toEqual([{ result: 'ordered', tries: 1 }]);
      // The source took it: never ordered again, whatever the next runs read.
      for (let i = 0; i < 4; i += 1) {
        tick();
        await run();
      }
      expect(jobCalls()).toBe(ordersBefore + 1);
    });

    it(
      'review M1: a conversion that keeps failing is ordered 4 times (waits of 1, 2, 4 days), then never again',
      { timeout: 60_000 },
      async () => {
        const key = 'JOB-A/Podium.rvt';
        fake.jobEnd = 'failed';
        fake.put(BUCKET, key, 'podium');
        // Sixteen days of runs, every 12 hours.
        let last: BimSourceSyncOutcome | undefined;
        for (let i = 0; i < 32; i += 1) {
          last = await run();
          clock += 12 * 60 * MINUTE;
        }
        expect(jobsFor(key)).toHaveLength(4);
        const times = await rows<{ tries: number; result: string }>(
          `SELECT translate_tries AS tries, translate_result AS result FROM bim.source_version`,
        );
        expect(times).toEqual([{ tries: 4, result: 'failed' }]);
        expect(last!.details.notShown).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'Podium.rvt', reason: 'translation_failed' }),
          ]),
        );
        // Given up: not read again either.
        const from = fake.calls.length;
        clock += 10 * DAY;
        await run();
        expect(manifestReads(from)).toBe(0);
        // Only a new upload starts again.
        fake.jobEnd = 'success';
        fake.put(BUCKET, key, 'podium v2, fixed');
        await run();
        expect(jobsFor(key)).toHaveLength(5);
      },
    );

    it(
      'review L1: a version that comes back starts its conversion afresh',
      { timeout: 60_000 },
      async () => {
        const key = 'JOB-A/Podium.rvt';
        fake.jobEnd = 'failed';
        fake.put(BUCKET, key, 'podium');
        for (let i = 0; i < 32; i += 1) {
          await run();
          clock += 12 * 60 * MINUTE;
        }
        expect(jobsFor(key)).toHaveLength(4);
        fake.remove(BUCKET, key);
        await run();
        tick();
        fake.jobEnd = 'success';
        fake.put(BUCKET, key, 'podium');
        await run();
        // The same bytes, so the same version, revived: its tries are reset, and it is ordered again.
        expect(jobsFor(key)).toHaveLength(5);
        expect(
          await rows(
            `SELECT translate_tries AS tries, translate_result AS result, retired_at IS NULL AS live
             FROM bim.source_version`,
          ),
        ).toEqual([{ tries: 1, result: 'ordered', live: true }]);
      },
    );

    it('review L7: an IFC is a model too, converted and shown with its building', async () => {
      const key = 'JOB-A/Annex.ifc';
      fake.put(BUCKET, key, 'an ifc');
      await run();
      expect(jobsFor(key).map((j) => j.force)).toEqual([false]);
      tick();
      await run();
      expect(await modelOf(key)).toEqual([
        { name: 'Annex.ifc', building: 'Annex', current: 1, retired: false },
      ]);
    });

    it('review L7: a Revit and an IFC in one building folder are several models: neither is shown', async () => {
      fake.put(BUCKET, 'JOB-A/Podium/Podium.rvt', 'rvt');
      fake.put(BUCKET, 'JOB-A/Podium/Podium.ifc', 'ifc');
      const outcome = await run();
      expect(outcome.details.notShown).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reason: 'several_models_for_building' }),
        ]),
      );
      expect(fake.jobs).toEqual([]);
    });

    it('review M3: a key with a space is said as not scopable and never ordered', async () => {
      fake.put(BUCKET, 'JOB-A/Tower North.rvt', 'a space');
      const outcome = await run();
      expect(outcome.details.notShown).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'model_file',
            name: 'JOB-A/Tower North.rvt',
            reason: 'object_key_not_scopable',
          }),
        ]),
      );
      expect(fake.jobs).toEqual([]);
    });

    it('says why a key is not shown, and an unknown job number is not linked', async () => {
      fake.put(BUCKET, 'Loose.rvt', 'no job number');
      fake.put(BUCKET, 'JOB-A/a/b/Deep.rvt', 'too deep');
      fake.put(BUCKET, 'JOB-ZZ/Other.rvt', 'unknown job number');
      const outcome = await run();
      expect(outcome.details.notShown).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'model_file',
            name: 'Loose.rvt',
            reason: 'object_key_no_job_number',
          }),
          expect.objectContaining({
            kind: 'model_file',
            name: 'JOB-A/a/b/Deep.rvt',
            reason: 'object_key_not_in_layout',
          }),
          expect.objectContaining({ kind: 'source_project', reason: 'no_project_code_match' }),
        ]),
      );
      expect(
        await rows(
          `SELECT name, project_id IS NOT NULL AS linked FROM bim.source_project ORDER BY name`,
        ),
      ).toEqual([
        // JOB-A has no key in the layout here, so it is no source project; JOB-ZZ is one, matching no Nexus project.
        { name: 'JOB-ZZ', linked: false },
      ]);
      expect(fake.jobs).toEqual([]);
    });

    it('a removed object is retired, never deleted', async () => {
      const key = 'JOB-A/Villa.rvt';
      fake.put(BUCKET, key, 'villa');
      await run();
      tick();
      await run();
      fake.remove(BUCKET, key);
      tick();
      await run();
      expect(
        await rows(
          `SELECT retired_at IS NOT NULL AS retired FROM bim.source_item WHERE external_id = $1`,
          [objectId(key)],
        ),
      ).toEqual([{ retired: true }]);
      expect(await versionsOf(key)).toHaveLength(1);
    });

    it('the kill switch: autodesk_oss switched off, a run calls nothing and writes nothing', async () => {
      fake.put(BUCKET, 'JOB-A/Villa.rvt', 'villa');
      const job = new OssBimSourceSyncJob(
        db,
        { increment: () => {} } as unknown as Metrics,
        { register: () => {} } as unknown as SchedulerService,
        ossModelSource(connector),
        steps(),
      );
      expect(
        await rows(`SELECT enabled FROM core.source_system WHERE code = $1`, [SOURCE]),
      ).toEqual([{ enabled: true }]);
      await admin.query(`UPDATE core.source_system SET enabled = false WHERE code = $1`, [SOURCE]);
      try {
        expect(await job.run(context())).toBeNull();
        expect(fake.calls).toEqual([]);
        expect(await rows(`SELECT 1 FROM integration.sync_run`)).toEqual([]);
      } finally {
        await admin.query(`UPDATE core.source_system SET enabled = true WHERE code = $1`, [SOURCE]);
      }
      const outcome = await job.run(context());
      expect(outcome).not.toBeNull();
      expect(await rows(`SELECT source_system FROM integration.sync_run`)).toEqual([
        { source_system: SOURCE },
      ]);
    });

    it('sends only GETs, the token exchange and the conversion orders: no bucket object is written', async () => {
      fake.put(BUCKET, 'JOB-A/Tower/Tower.rvt', 'tower');
      fake.put(BUCKET, 'JOB-A/Villa.rvt', 'villa v1');
      await run();
      tick();
      await run();
      fake.put(BUCKET, 'JOB-A/Villa.rvt', 'villa v2');
      tick();
      await run();
      tick();
      await run();
      const notGet = fake.calls.filter((c) => c.method !== 'GET');
      expect(new Set(notGet.map((c) => `${c.method} ${c.url}`))).toEqual(
        new Set([`POST ${OSS_FAKE_TOKEN_URL}`, `POST ${OSS_FAKE_JOB_URL}`]),
      );
      expect(fake.calls.filter((c) => c.path.includes('/buckets/') && c.method !== 'GET')).toEqual(
        [],
      );
      expect(
        fake.calls.filter((c) => /signeds3upload|\/copyto\/|batchsigned/.test(c.path)),
      ).toEqual([]);
      expect(fake.jobs).toHaveLength(3);
    });
  },
);
