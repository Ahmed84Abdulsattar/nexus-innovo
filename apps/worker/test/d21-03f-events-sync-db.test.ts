import 'reflect-metadata';
import { runCatalogueSync } from '@nexus/connectors-core';
import { createDatomsConnector, type DatomsConnectorHandle } from '@nexus/connectors-datoms';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { SYNC_WARNING_METRIC, eventsSyncDetailsSchema } from '@nexus/shared';
import { FakeConnector, eventPage, fakeSourceError, type FakeEventsScript } from '@nexus/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiCallLog } from '../src/budget/api-call-store.js';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';
import { WorkerConfigError, loadWorkerConfig, type WorkerConfig } from '../src/config/env.js';
import { loadEventPrivacy } from '../src/events/event-resolver.js';
import { EventsRunner } from '../src/events/events-runner.js';
import { loadEventsSettings } from '../src/events/events-settings.js';
import { EventsStateStore } from '../src/events/events-state.js';
import { EventsStore } from '../src/events/events-store.js';
import type { CatalogueSyncJob } from '../src/jobs/catalogue-sync.job.js';
import { DatomsAuthGate } from '../src/jobs/datoms-auth-gate.js';
import { EventsSyncJob } from '../src/jobs/events-sync.job.js';
import { WorkerConnector } from '../src/jobs/worker-connector.js';
import type { Metrics } from '../src/observability/metrics.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';
import {
  batch,
  fakeConnector,
  lastRun,
  makeDbRig,
  makePoller,
  reading,
  scalar,
  setSetting,
  type DbRig,
} from './poll-rig.js';

/**
 * D21-03f on PostgreSQL as the worker login: the events runner with the real store, cursor and run log, the real
 * connector in fixtures mode with the call log in `integration.api_call`, and the job's wiring (403 isolation, the
 * shared 401 pause, the non-prod opt-in).
 */
const MIN = 60_000;
const silent = { log() {}, warn() {}, error() {} };

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'D21-03f events sync on PostgreSQL (worker login)',
  { timeout: 180_000 },
  () => {
    let rig: DbRig;

    beforeAll(async () => {
      rig = await makeDbRig();
      const { connector } = createDatomsConnector({
        env: { DATOMS_LIVE: 'false' },
        maxShare: 1,
        maxShareCeiling: 1,
        fixtures: { assetList: 'assets-list-page1.json' },
      });
      await runCatalogueSync({
        connector,
        repo: new KyselyCatalogueRepository(rig.db),
        settings: (await loadCatalogueSettings(rig.db)).retire,
      });
      for (const t of ['events.event', 'events.event_read']) {
        await rig.admin.query(`SELECT core.create_range_partitions($1, 'month', '2026-09-01', 3)`, [
          t,
        ]);
      }
    }, 120_000);

    afterAll(async () => {
      await rig?.close();
    }, 60_000);

    beforeEach(async () => {
      await rig.admin.query('TRUNCATE events.event, integration.sync_run, integration.api_call');
      await rig.admin.query(
        `DELETE FROM integration.cursor WHERE source_system = 'datoms' AND job = 'events_sync'`,
      );
      // The production values (the dev seed slows the job down: db/seeds/dev-datoms-scope.sql).
      await setSetting(rig.admin, 'events.enabled', true);
      await setSetting(rig.admin, 'events.max_calls_per_tick', 3);
      await setSetting(rig.admin, 'events.poll_interval_seconds', 60);
      await setSetting(rig.admin, 'events.sweep_interval_minutes', 60);
    });

    /** A worker as the job builds it, with a fixed clock: one connector handle, the call log in the database. */
    function worker(clock: { t: number }, early: number[] = []) {
      let handle: DatomsConnectorHandle | undefined;
      const connector = new WorkerConnector(
        () => Promise.resolve(1),
        (share) =>
          (handle = createDatomsConnector({
            env: {},
            maxShare: share,
            maxShareCeiling: 1,
            callStore: new ApiCallLog(rig.db),
            fixtures: { assetList: 'assets-list-page1.json' },
          })),
        { warn() {} },
        1,
      );
      const runner = new EventsRunner({
        connector,
        store: new EventsStore(rig.db, 'datoms'),
        state: new EventsStateStore(rig.db),
        settings: () => loadEventsSettings(rig.db),
        privacy: () => loadEventPrivacy(rig.db, () => undefined),
        now: () => Promise.resolve(clock.t),
        mode: 'fixtures',
        callsAllowed: true,
        slowdown: () => connector.slowdownFactor('events'),
        requestEarlyCatalogue: (n) => early.push(n),
        onWarning: () => undefined,
        log: silent,
      });
      return { connector, runner, handle: () => handle! };
    }

    const runs = async () =>
      (
        await rig.admin.query<{
          status: string;
          api_calls: number;
          items_read: number;
          lag_seconds: number | null;
          details: unknown;
        }>(
          `SELECT status, api_calls, items_read, lag_seconds, details FROM integration.sync_run
           WHERE job = 'events_sync' ORDER BY id`,
        )
      ).rows;

    it('first run to steady state, then a restart restores the cursor and the events budget', async () => {
      const clock = { t: Date.parse('2026-10-18T12:05:00.000Z') };
      const early: number[] = [];
      const a = worker(clock, early);
      await a.connector.refreshBudgetShare('events_sync');
      for (let i = 0; i < 3; i++) {
        await a.runner.run(new AbortController().signal);
        clock.t += MIN;
      }
      const saved = await scalar<{ readThrough: string }>(
        rig.admin,
        `SELECT value FROM integration.cursor WHERE source_system = 'datoms' AND job = 'events_sync'`,
      );
      // 7 windows of 24 h at 3 calls a tick: caught up in the third tick (the poll ends at that tick's now).
      expect(saved.readThrough).toBe(new Date(clock.t - MIN).toISOString());

      const rows = await runs();
      expect(rows).toHaveLength(3);
      for (const r of rows) expect(eventsSyncDetailsSchema.safeParse(r.details).success).toBe(true);
      const stored = Number(await scalar(rig.admin, 'SELECT count(*) FROM events.event'));
      expect(stored).toBeGreaterThan(0);
      // The fixture has an event of an asset Nexus does not know (99999): an early catalogue sync is asked for.
      expect(early.length).toBeGreaterThan(0);
      // api_calls is what the client recorded in integration.api_call (real attempts).
      const logged = Number(
        await scalar(
          rig.admin,
          `SELECT count(*) FROM integration.api_call WHERE rate_limit->>'mode' = 'events'`,
        ),
      );
      expect(rows.reduce((n, r) => n + r.api_calls, 0)).toBe(logged);
      expect(rows[2]!.lag_seconds).not.toBeNull();

      // Restart: a new connector restores the events usage from integration.api_call, the runner the cursor.
      const b = worker(clock);
      await b.connector.refreshBudgetShare('events_sync');
      await b.connector.listAssets(); // builds the handle, which restores the budget first
      const used = b
        .handle()
        .usage()
        .find((u) => u.name === 'events-requests-5m')!;
      expect(used.used).toBe(logged);
      await b.runner.run(new AbortController().signal);
      const last = eventsSyncDetailsSchema.parse((await runs()).at(-1)!.details);
      expect(last.windows[0]).toMatchObject({
        kind: 'poll',
        from: new Date(Date.parse(saved.readThrough) - 15 * MIN).toISOString(),
        to: new Date(clock.t).toISOString(),
      });
      // Re-reading the overlap stores nothing twice.
      expect(Number(await scalar(rig.admin, 'SELECT count(*) FROM events.event'))).toBe(stored);
    });

    /** The job with the given events script and environment, and a stub scheduler and catalogue. */
    function job(
      script: FakeEventsScript,
      config: Partial<WorkerConfig> = {},
      mode: 'live' | 'fixtures' = 'fixtures',
    ) {
      const gate = new DatomsAuthGate();
      const fake = new FakeConnector({ events: script });
      const connector = Object.assign(fake, {
        refreshBudgetShare: () => Promise.resolve(),
        slowdownFactor: () => Promise.resolve(1 as const),
      }) as unknown as WorkerConnector;
      const counted: unknown[] = [];
      const j = new EventsSyncJob(
        rig.db,
        connector,
        { increment: (...a: unknown[]) => void counted.push(a) } as unknown as Metrics,
        { register() {}, runNow() {} } as unknown as SchedulerService,
        { onCompleted() {}, requestEarlyRun() {} } as unknown as CatalogueSyncJob,
        { appEnv: 'local', eventsNonProd: false, ...config } as WorkerConfig,
        mode,
        gate,
      );
      return { job: j, gate, fake, counted };
    }

    it('403 from events: only the events job is off (skipped, events_forbidden); the live poll still polls', async () => {
      const { job: j, gate, fake } = job(() => fakeSourceError('forbidden'));
      await j.run(new AbortController().signal);
      expect(fake.eventCalls).toBe(1);
      expect(gate.paused).toBe(false);
      const run = await lastRun(rig.admin, 'events_sync');
      expect(run.status).toBe('skipped');
      expect(run.details).toMatchObject({
        state: 'forbidden',
        warnings: [{ code: 'events_forbidden' }],
      });

      // The same worker's live poll is not paused and polls.
      const poller = makePoller(
        rig.db,
        fakeConnector(() => [batch([reading('43512', new Date(), { fuel: 50 })])]),
      );
      await poller.poller.run(new AbortController().signal);
      expect((await lastRun(rig.admin, 'live_poll')).status).toBe('ok');

      // The next events tick within the hour makes no call.
      await j.run(new AbortController().signal);
      expect(fake.eventCalls).toBe(1);
    });

    it('401 from events: a failed run and the shared 15-minute pause of every DATOMS job', async () => {
      const { job: j, gate, counted } = job(() => fakeSourceError('unauthorized'));
      await j.run(new AbortController().signal);
      expect(gate.paused).toBe(true);
      expect((await lastRun(rig.admin, 'events_sync')).status).toBe('failed');
      expect(counted).toContainEqual([
        SYNC_WARNING_METRIC,
        { code: 'datoms_auth', job: 'events_sync' },
      ]);
    });

    it('429 on events stops the events tick only: no shared pause, the run is skipped', async () => {
      const { job: j, gate } = job(() => fakeSourceError('rate_limited'));
      await j.run(new AbortController().signal);
      expect(gate.paused).toBe(false);
      expect((await lastRun(rig.admin, 'events_sync')).status).toBe('skipped');
    });

    it('APP_ENV=dev, DATOMS_LIVE=true, events.enabled=true and no DATOMS_EVENTS_NONPROD: no events call', async () => {
      const off = job(() => [eventPage([])], { appEnv: 'dev', eventsNonProd: false }, 'live');
      await off.job.run(new AbortController().signal);
      expect(off.fake.eventCalls).toBe(0);
      const run = await lastRun(rig.admin, 'events_sync');
      expect(run.status).toBe('skipped');
      expect(run.details).toMatchObject({
        mode: 'live',
        state: 'disabled',
        warnings: [{ code: 'events_disabled' }],
      });

      const on = job(() => [eventPage([])], { appEnv: 'dev', eventsNonProd: true }, 'live');
      await on.job.run(new AbortController().signal);
      expect(on.fake.eventCalls).toBeGreaterThan(0);
    });
  },
);

describe('DATOMS_EVENTS_NONPROD (worker env)', () => {
  const base = {
    WORKER_DATABASE_URL: 'postgres://nexus_worker_local@127.0.0.1:1/nexus_unit_tests',
    APP_ENV: 'local',
    DATOMS_MAX_SHARE_CEILING: '0.1',
  };

  it("is a strict 'true' | 'false' (default false; blank = unset); anything else fails the boot", () => {
    expect(loadWorkerConfig(base).eventsNonProd).toBe(false);
    expect(loadWorkerConfig({ ...base, DATOMS_EVENTS_NONPROD: '' }).eventsNonProd).toBe(false);
    expect(loadWorkerConfig({ ...base, DATOMS_EVENTS_NONPROD: 'false' }).eventsNonProd).toBe(false);
    expect(loadWorkerConfig({ ...base, DATOMS_EVENTS_NONPROD: 'true' }).eventsNonProd).toBe(true);
    for (const bad of ['TRUE', '1', 'yes', ' true']) {
      expect(() => loadWorkerConfig({ ...base, DATOMS_EVENTS_NONPROD: bad })).toThrow(
        WorkerConfigError,
      );
    }
  });
});
