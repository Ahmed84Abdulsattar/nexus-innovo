import 'reflect-metadata';
import { Logger, type LoggerService } from '@nestjs/common';
import { runCatalogueSync, type SourceEvent } from '@nexus/connectors-core';
import { createDatomsConnector } from '@nexus/connectors-datoms';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { eventsSyncDetailsSchema } from '@nexus/shared';
import { FakeConnector, eventPage, fakeEvent, type FakeEventsScript } from '@nexus/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';
import type { WorkerConfig } from '../src/config/env.js';
import { loadEventPrivacy } from '../src/events/event-resolver.js';
import { EventsRunner } from '../src/events/events-runner.js';
import { loadEventsSettings } from '../src/events/events-settings.js';
import { EventsStateStore } from '../src/events/events-state.js';
import { EventsStore } from '../src/events/events-store.js';
import { sql } from 'kysely';
import type { CatalogueSyncJob } from '../src/jobs/catalogue-sync.job.js';
import { runMaintenance } from '../src/maintenance/run-maintenance.js';
import { DatomsAuthGate } from '../src/jobs/datoms-auth-gate.js';
import { EVENTS_SYNC_JOB_NAME, EventsSyncJob } from '../src/jobs/events-sync.job.js';
import type { WorkerConnector } from '../src/jobs/worker-connector.js';
import type { Metrics } from '../src/observability/metrics.js';
import { Scheduler } from '../src/scheduler/scheduler.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';
import { makeDbRig, scalar, setSetting, type DbRig } from './poll-rig.js';

/**
 * QA for D21-03e/f on PostgreSQL as the worker login, through the real job (`EventsSyncJob`) with its Nest logger
 * captured:
 * - redaction on write: withheld (Car), unknown and unreviewed categories, a site, an unknown asset and an unknown
 *   entity type. No stored column, `payload`, `sync_run.details`, `sync_run.error`, warning metric or log line holds a
 *   position element, coordinate-like text, or a withheld message, rule name, operator or unit;
 * - the store: re-reading writes nothing, unresolved is counted once, a later link fills once and never relaxes the
 *   redaction;
 * - wiring: leader only (a replica that is not the leader makes no call), disabled -> one skipped run then nothing,
 *   a damaged cursor -> `cursor_invalid` and a safe restart, one log line per state change.
 */

const CAR = '46493'; // category 67 (withheld)
const DG = '43512'; // category 18 (reviewed)
const UNREVIEWED = '46568'; // set to category 999 (neither list)
const UNKNOWN_CAT = '46566'; // category set to NULL
const SITE = '1270';

/** Everything in here must never reach a log, `sync_run` or (for a location not shown) a stored row. */
const SECRET_TEXT = ['SECRETMSG', 'SECRETRULE', 'SECRETOP', 'SECRETUNIT', 'PRADO'];
const COORDS = ['25.2048', '55.2708', '25.20', '55.27'];

function hostile(id: string, entityType: string, entityExternalId: string, at: Date): SourceEvent {
  return fakeEvent({
    externalId: id,
    occurredAt: at,
    recordedAt: at,
    category: 'violation',
    triggerType: 'violation',
    entityType,
    entityExternalId,
    ruleName: 'Geofence SECRETRULE 25.2048 55.2708',
    message: 'PRADO left the geofence at 25.2048, 55.2708 SECRETMSG',
    ruleParams: [
      { param: 'lat', value: 25.2048, operator: 'gt', threshold: 25.1, unit: 'deg' },
      {
        param: 'long',
        value: '55.2708',
        operator: 'SECRETOP',
        threshold: null,
        unit: 'SECRETUNIT',
      },
      { param: 'temp', value: 4.8, operator: 'SECRETOP', threshold: 4, unit: 'SECRETUNIT' },
    ],
  });
}

/** Captures every Nest log line (all levels) of the job, as the worker would print it. */
class CaptureLogger implements LoggerService {
  lines: string[] = [];
  /** The same lines as values (not as text), for the leak checks. */
  values: unknown[][] = [];
  private push = (level: string, message: unknown, ...rest: unknown[]) => {
    this.values.push([level, message, ...rest]);
    this.lines.push(`${level} ${JSON.stringify([message, ...rest])}`);
  };
  log = (m: unknown, ...r: unknown[]) => this.push('log', m, ...r);
  warn = (m: unknown, ...r: unknown[]) => this.push('warn', m, ...r);
  error = (m: unknown, ...r: unknown[]) => this.push('error', m, ...r);
  debug = (m: unknown, ...r: unknown[]) => this.push('debug', m, ...r);
  verbose = (m: unknown, ...r: unknown[]) => this.push('verbose', m, ...r);
  fatal = (m: unknown, ...r: unknown[]) => this.push('fatal', m, ...r);
}

const TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g;
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;

/**
 * Every place a value could leak to: each key, each string and each number of `value`, as text. Timestamps and uuids
 * are cut out of the strings first. They are made by the clock and by chance, never from an event's content, and
 * they made this file fail at random: a time such as `…:25.204Z` holds the coordinate text `25.20`, and a uuid can
 * hold `99999`.
 */
function leakSurface(value: unknown): string[] {
  const out: string[] = [];
  const text = (t: string) => out.push(t.replace(TIMESTAMP, ' ').replace(UUID, ' '));
  const walk = (v: unknown): void => {
    if (typeof v === 'string') text(v);
    else if (typeof v === 'number') out.push(String(v));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') {
      for (const [key, inner] of Object.entries(v)) {
        text(key);
        walk(inner);
      }
    }
  };
  // Through JSON, so a Date, a Map or a class instance is seen as it would be written to a log or a row.
  walk(JSON.parse(JSON.stringify(value ?? null)));
  return out;
}

/**
 * `secrets` must be nowhere in `value`. A secret is looked for as a substring, so a rounded or cut coordinate is
 * caught too. With `whole`, a secret is an id and must stand alone: `99999` inside a longer number is not a leak.
 */
function expectNoLeak(
  value: unknown,
  what: string,
  secrets: readonly string[] = [...SECRET_TEXT, ...COORDS],
  whole = false,
) {
  const surface = leakSurface(value);
  for (const s of secrets) {
    const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const found = whole
      ? surface.filter((t) => new RegExp(`(?<![0-9A-Za-z])${escaped}(?![0-9A-Za-z])`).test(t))
      : surface.filter((t) => t.includes(s));
    expect(found, `${what} contains ${s}`).toEqual([]);
  }
}

describe('QA D21-03e/f: the leak check of this file', () => {
  it('finds a secret in a string, a number or a key, also rounded or cut', () => {
    const leaks = (value: unknown, secret: string, whole = false): boolean => {
      try {
        expectNoLeak(value, 'probe', [secret], whole);
        return false;
      } catch {
        return true;
      }
    };
    expect(leaks({ message: 'left the geofence at 25.2048, 55.2708' }, '25.20')).toBe(true);
    expect(leaks({ payload: { ruleParams: [{ param: 'lat', value: 25.2048 }] } }, '25.2048')).toBe(
      true,
    );
    expect(leaks({ payload: { ruleParams: [{ param: 'lat', value: 25.204 }] } }, '25.20')).toBe(
      true,
    );
    expect(leaks([{ value: 25.2 }], '25.2')).toBe(true);
    expect(leaks({ 'PRADO 3': 1 }, 'PRADO')).toBe(true);
    expect(leaks(['log', 'unresolved entity 99999'], '99999', true)).toBe(true);
    expect(leaks(['log', { entity: 'GW-1' }], 'GW-1', true)).toBe(true);
    expect(
      leaks({ at: new Date('2026-12-28T10:11:25.204Z'), text: 'SECRETMSG' }, 'SECRETMSG'),
    ).toBe(true);
  });

  it('does not take a timestamp or a uuid for a secret', () => {
    const clean = {
      occurred_at: '2026-12-28T10:11:25.204Z',
      created_at: '2026-12-28T10:55:27.2048+00:00',
      at: new Date('2026-12-28T10:11:25.2Z'),
      line: 'run at 2026-12-28 10:11:55.27+00 took 12 ms',
      id: '6994f7ce-88e3-432f-b811-07797a999995',
      ms: 1798499999123,
    };
    expect(() => expectNoLeak(clean, 'clean', ['25.2', '25.20', '55.27', '25.2048'])).not.toThrow();
    expect(() => expectNoLeak(clean, 'clean', ['99999'], true)).not.toThrow();
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-03e/f: redaction on write, store and job wiring through EventsSyncJob (PostgreSQL, worker login)',
  { timeout: 180_000 },
  () => {
    let rig: DbRig;
    let capture: CaptureLogger;
    let now: number;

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
      // The job reads the database clock: partitions around today (the maintenance job makes them in production).
      await rig.admin.query(
        `SELECT core.create_range_partitions('events.event', 'month', (date_trunc('month', now() - interval '10 days'))::date, 3)`,
      );
    }, 120_000);

    afterAll(async () => {
      await rig?.close();
    }, 60_000);

    beforeEach(async () => {
      capture = new CaptureLogger();
      Logger.overrideLogger(capture);
      now = Number(await scalar(rig.admin, `SELECT extract(epoch FROM now()) * 1000`));
      await rig.admin.query('TRUNCATE events.event, integration.sync_run');
      await rig.admin.query(`DELETE FROM integration.cursor WHERE job = 'events_sync'`);
      await rig.admin.query(`DELETE FROM core.project_source WHERE external_id = $1`, [SITE]);
      await rig.admin.query(`UPDATE core.asset SET source_type_id = '67' WHERE external_id = $1`, [
        CAR,
      ]);
      await rig.admin.query(`UPDATE core.asset SET source_type_id = '18' WHERE external_id = $1`, [
        DG,
      ]);
      await rig.admin.query(`UPDATE core.asset SET source_type_id = '999' WHERE external_id = $1`, [
        UNREVIEWED,
      ]);
      await rig.admin.query(`UPDATE core.asset SET source_type_id = NULL WHERE external_id = $1`, [
        UNKNOWN_CAT,
      ]);
      await setSetting(rig.admin, 'privacy.location_reviewed_category_ids', [
        '18',
        '71',
        '79',
        '93',
        '133',
        '135',
      ]);
      await setSetting(rig.admin, 'privacy.location_withheld_category_ids', ['67', '132', '98']);
      await setSetting(rig.admin, 'events.enabled', true);
      await setSetting(rig.admin, 'events.max_calls_per_tick', 3);
      await setSetting(rig.admin, 'events.poll_interval_seconds', 60);
      await setSetting(rig.admin, 'events.sweep_interval_minutes', 60);
    });

    afterEach(() => {
      Logger.overrideLogger(false);
      Logger.overrideLogger(['log', 'warn', 'error']);
    });

    function job(
      script: FakeEventsScript,
      opts: { leader?: boolean; config?: Partial<WorkerConfig>; mode?: 'live' | 'fixtures' } = {},
    ) {
      const gate = new DatomsAuthGate();
      const fake = new FakeConnector({ events: script });
      const connector = Object.assign(fake, {
        refreshBudgetShare: () => Promise.resolve(),
        slowdownFactor: () => Promise.resolve(1 as const),
      }) as unknown as WorkerConnector;
      const metrics: unknown[] = [];
      const scheduler = new Scheduler({
        ensureLeader: () => Promise.resolve(opts.leader ?? true),
        logger: { log() {}, warn() {}, error() {} },
      });
      const j = new EventsSyncJob(
        rig.db,
        connector,
        { increment: (...a: unknown[]) => void metrics.push(a) } as unknown as Metrics,
        scheduler as unknown as SchedulerService,
        { onCompleted() {}, requestEarlyRun() {} } as unknown as CatalogueSyncJob,
        { appEnv: 'local', eventsNonProd: false, ...opts.config } as WorkerConfig,
        opts.mode ?? 'fixtures',
        gate,
      );
      j.onModuleInit(); // registers with the scheduler and logs the boot line
      return { job: j, fake, metrics, tick: () => scheduler.runNow(EVENTS_SYNC_JOB_NAME) };
    }

    /** Events inside the window, newest first, one page (inclusive ends). */
    const over =
      (events: () => SourceEvent[]): FakeEventsScript =>
      (w) => [
        eventPage(
          events()
            .filter(
              (e) =>
                e.occurredAt.getTime() >= w.from.getTime() &&
                e.occurredAt.getTime() <= w.to.getTime(),
            )
            .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime()),
        ),
      ];

    const storedRows = async () =>
      (
        await rig.admin.query<{
          external_id: string;
          asset_id: string | null;
          project_id: string | null;
          title: string;
          message: string | null;
          payload: { ruleParams: { param: string; operator: unknown; unit: unknown }[] };
          row: unknown;
        }>(
          `SELECT external_id, asset_id, project_id, title, message, payload, to_jsonb(e) AS row
           FROM events.event e ORDER BY external_id`,
        )
      ).rows;
    const runRows = async () =>
      (
        await rig.admin.query<{ status: string; details: unknown; error: unknown }>(
          `SELECT status, details, error FROM integration.sync_run WHERE job = 'events_sync' ORDER BY id`,
        )
      ).rows;

    it(
      'redaction on write: no position, coordinate text or withheld text reaches a row, sync_run, a metric or a log line',
      { repeats: 15 },
      async () => {
        const at = new Date(now - 30 * 60_000);
        const events = [
          hostile('car', 'asset', CAR, at),
          hostile('dg', 'asset', DG, at),
          hostile('unreviewed', 'asset', UNREVIEWED, at),
          hostile('unknowncat', 'asset', UNKNOWN_CAT, at),
          hostile('unknownasset', 'asset', '99999', at),
          hostile('site', 'site', SITE, at),
          hostile('gateway', 'gateway', 'GW-1', at),
        ];
        const { tick, metrics } = job(over(() => events));
        for (let i = 0; i < 4; i++) expect(await tick()).toBe('ran');

        const rows = await storedRows();
        expect(rows.map((r) => r.external_id)).toEqual([
          'car',
          'dg',
          'gateway',
          'site',
          'unknownasset',
          'unknowncat',
          'unreviewed',
        ]);
        for (const r of rows) {
          if (r.external_id === 'dg') {
            // Reviewed category: everything as reported (ADR 0015 section 7).
            expect(r.payload.ruleParams.map((p) => p.param)).toEqual(['lat', 'long', 'temp']);
            expect(r.message).toContain('SECRETMSG');
            continue;
          }
          // Location not shown: no position element, no coordinate text, message and rule name withheld (a position
          // element was removed), anywhere in the row. An unreviewed but KNOWN category and a resolved site keep an
          // operator and unit that hold no coordinates (ADR 0015 section 7, Q87 interim rule); every other case loses
          // them too.
          const keepsOpUnit = r.external_id === 'unreviewed' || r.external_id === 'site';
          expectNoLeak(r.row, `row ${r.external_id}`, [
            'SECRETMSG',
            'SECRETRULE',
            'PRADO',
            ...COORDS,
          ]);
          if (!keepsOpUnit) expectNoLeak(r.row, `row ${r.external_id}`);
          expect(r.payload.ruleParams.map((p) => p.param)).toEqual(['temp']);
          expect(r.message).toBeNull();
          expect(r.title).toBe('');
          expect(r.payload).toMatchObject({ redaction: { positionParamsRemoved: 2 } });
        }
        // Withheld, unknown category and unresolved: operator and unit of every element are null too (Q87).
        for (const id of ['car', 'unknowncat', 'unknownasset', 'gateway']) {
          const temp = rows.find((r) => r.external_id === id)!.payload.ruleParams[0]!;
          expect([id, temp.operator, temp.unit]).toEqual([id, null, null]);
        }

        // sync_run (details and error), the warning metrics and every log line: counts and codes only.
        const runs = await runRows();
        expect(runs.length).toBeGreaterThan(0);
        for (const r of runs)
          expect(eventsSyncDetailsSchema.safeParse(r.details).success).toBe(true);
        expectNoLeak(runs, 'sync_run');
        expectNoLeak(metrics, 'metrics');
        expect(capture.lines.length).toBeGreaterThan(0);
        expectNoLeak(capture.values, 'logs');
        // The ids of the events and entities are not logged either (counts only).
        expectNoLeak(capture.values, 'logs', ['99999', 'GW-1'], true);
      },
    );

    it(
      'the synthetic fixtures through the job: Car 46493 and DG 43512 (unreviewed) `lat` elements stored redacted, nothing in logs',
      { repeats: 15 },
      async () => {
        // The DG's category is not reviewed in this test: its `lat` element must go too.
        await rig.admin.query(
          `UPDATE core.asset SET source_type_id = '999' WHERE external_id = $1`,
          [DG],
        );
        const { connector } = createDatomsConnector({
          env: { DATOMS_LIVE: 'false' },
          maxShare: 1,
          maxShareCeiling: 1,
        });
        const pages: SourceEvent[] = [];
        for await (const p of connector.readEvents!({
          from: new Date('2026-10-18T00:00:00.000Z'),
          to: new Date('2026-10-18T12:00:00.000Z'),
        })) {
          pages.push(...p.events);
        }
        // Move the fixture events to the last hour so the job's own windows read them.
        const shift = now - 60 * 60_000 - Date.parse('2026-10-18T12:00:00.000Z');
        const moved = pages.map((e) => ({
          ...e,
          occurredAt: new Date(e.occurredAt.getTime() + shift),
        }));
        const withLat = moved.filter((e) => e.ruleParams.some((p) => p.param === 'lat'));
        expect(new Set(withLat.map((e) => e.entityExternalId))).toEqual(new Set([CAR, DG]));
        const { tick } = job(over(() => moved));
        for (let i = 0; i < 4; i++) await tick();
        const rows = await storedRows();
        for (const e of withLat) {
          const r = rows.find((x) => x.external_id === e.externalId)!;
          expect(r.payload.ruleParams.some((p) => p.param === 'lat')).toBe(false);
          expect(r.payload).toHaveProperty('redaction');
        }
        const latText = withLat.flatMap((e) =>
          e.ruleParams.filter((p) => p.param === 'lat').map((p) => String(p.value)),
        );
        expect(latText.length).toBeGreaterThan(0);
        // The fixture values are short (25.2), so a timestamp would hold them by chance: see leakSurface.
        expectNoLeak(
          rows.map((r) => r.row),
          'rows',
          latText,
        );
        expectNoLeak(capture.values, 'logs', latText);
        expectNoLeak(await runRows(), 'sync_run', latText);
      },
    );

    it('store through the job: a re-read writes nothing, unresolved is counted once, a later link fills once and keeps the redaction', async () => {
      // Inside the 15-minute lookback, so every poll reads them again.
      const at = new Date(now - 5 * 60_000);
      const events = [hostile('site', 'site', SITE, at), hostile('u', 'asset', 'LATE-1', at)];
      const { tick } = job(over(() => events));
      for (let i = 0; i < 4; i++) await tick();
      const first = eventsSyncDetailsSchema.parse((await runRows()).at(-1)!.details);
      const all = (await runRows()).map((r) => eventsSyncDetailsSchema.parse(r.details));
      // Unresolved counted once over all runs (the poll re-reads the lookback every tick).
      expect(all.reduce((n, d) => n + d.unresolved, 0)).toBe(2);
      expect(first.inserted).toBe(0);
      const count = Number(await scalar(rig.admin, 'SELECT count(*) FROM events.event'));
      expect(count).toBe(2);

      // The site gets an active link, the asset appears: the next re-read fills the links once.
      const project = await scalar<string>(
        rig.admin,
        `INSERT INTO core.project (name) VALUES ('QA events site') RETURNING id`,
      );
      // The link must already stand when the event occurred (security review L4, d3afd00: a site event is linked only
      // if it occurred while the site's link stood; N6 is open with Ahmed). Linked an hour before the event.
      await rig.admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, linked_at)
         VALUES ($1, 'datoms', $2, 'created', $3)`,
        [project, SITE, new Date(at.getTime() - 60 * 60_000)],
      );
      await rig.admin.query(
        `INSERT INTO core.asset (source_system, external_id, name, source_type_id) VALUES ('datoms', 'LATE-1', 'Late', '18')`,
      );
      await tick();
      const last = eventsSyncDetailsSchema.parse((await runRows()).at(-1)!.details);
      expect(last).toMatchObject({ inserted: 0, linked: 2, unresolved: 0 });
      const rows = await storedRows();
      expect(rows.find((r) => r.external_id === 'site')!.project_id).toBe(project);
      expect(rows.find((r) => r.external_id === 'u')!.asset_id).not.toBeNull();
      // The asset is now of a reviewed category, but the stored row stays as it was written (redacted).
      for (const r of rows) {
        expect(r.message).toBeNull();
        expect(r.payload.ruleParams.map((p) => p.param)).toEqual(['temp']);
        expectNoLeak(r.row, r.external_id);
      }
      // Nothing more is written by later re-reads.
      await tick();
      expect(Number(await scalar(rig.admin, 'SELECT count(*) FROM events.event'))).toBe(2);
      expect(eventsSyncDetailsSchema.parse((await runRows()).at(-1)!.details)).toMatchObject({
        inserted: 0,
        linked: 0,
      });
      await rig.admin.query(`DELETE FROM core.asset WHERE external_id = 'LATE-1'`);
    });

    it('an event older than the oldest partition is skipped and counted (history_skipped), never inserted', async () => {
      const oldest = Number(
        await scalar(
          rig.admin,
          `SELECT min(extract(epoch FROM (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'FROM \\(''([^'']+)''\\)'))[1]::timestamptz)) * 1000
           FROM pg_partition_tree('events.event'::regclass) t JOIN pg_class c ON c.oid = t.relid
           WHERE t.isleaf AND t.relid <> 'events.event'::regclass`,
        ),
      );
      // The runner with the real store, cursor and run log, on a clock 2 days after the oldest partition starts: the
      // first run's 7-day catch-up reads across the partition boundary.
      const clock = { t: oldest + 2 * 86_400_000 };
      const fake = new FakeConnector({
        events: over(() => [
          fakeEvent({
            externalId: 'too-old',
            occurredAt: new Date(oldest - 1),
            entityExternalId: DG,
          }),
          fakeEvent({ externalId: 'edge', occurredAt: new Date(oldest), entityExternalId: DG }),
          fakeEvent({
            externalId: 'fits',
            occurredAt: new Date(oldest + 86_400_000),
            entityExternalId: DG,
          }),
        ]),
      });
      const runner = new EventsRunner({
        connector: fake,
        store: new EventsStore(rig.db, 'datoms'),
        state: new EventsStateStore(rig.db),
        settings: () => loadEventsSettings(rig.db),
        privacy: () => loadEventPrivacy(rig.db),
        now: () => Promise.resolve(clock.t),
        mode: 'fixtures',
        callsAllowed: true,
        slowdown: () => Promise.resolve(1),
        requestEarlyCatalogue: () => undefined,
        onWarning: () => undefined,
        log: { log() {}, warn() {}, error() {} },
      });
      for (let i = 0; i < 4; i++) {
        await runner.run(new AbortController().signal);
        clock.t += 60_000;
      }
      expect((await storedRows()).map((r) => r.external_id)).toEqual(['edge', 'fits']);
      const all = (await runRows()).map((r) => eventsSyncDetailsSchema.parse(r.details));
      expect(all.reduce((n, d) => n + d.historySkipped, 0)).toBe(1);
      expect(all.flatMap((d) => d.warnings)).toContainEqual({ code: 'history_skipped', count: 1 });
      // A skipped event does not hold the read mark back (older than the oldest partition = not kept, documented).
      expect(all.at(-1)!.readThrough).toBe(new Date(clock.t - 60_000).toISOString());
    });

    it('leader only: a replica that is not the leader makes no events call and writes nothing', async () => {
      const follower = job(
        over(() => [fakeEvent({ occurredAt: new Date(now - 60_000) })]),
        {
          leader: false,
        },
      );
      for (let i = 0; i < 3; i++) expect(await follower.tick()).toBe('skipped_not_leader');
      expect(follower.fake.eventCalls).toBe(0);
      expect(await runRows()).toHaveLength(0);
      const leader = job(
        over(() => []),
        { leader: true },
      );
      expect(await leader.tick()).toBe('ran');
      expect(leader.fake.eventCalls).toBeGreaterThan(0);
    });

    it('disabled: one skipped run (events_disabled) then nothing; live outside prod without the opt-in: no call', async () => {
      await setSetting(rig.admin, 'events.enabled', false);
      const { tick, fake } = job(over(() => []));
      for (let i = 0; i < 5; i++) await tick();
      expect(fake.eventCalls).toBe(0);
      const runs = await runRows();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        status: 'skipped',
        details: { warnings: [{ code: 'events_disabled' }] },
      });
      // One log line for the state change, not one per tick.
      expect(capture.lines.filter((l) => l.includes('nexus.datoms.events_disabled'))).toHaveLength(
        1,
      );

      // Enabled again, but a LIVE worker in dev without DATOMS_EVENTS_NONPROD: still no call.
      await setSetting(rig.admin, 'events.enabled', true);
      const dev = job(
        over(() => []),
        { mode: 'live', config: { appEnv: 'dev', eventsNonProd: false } },
      );
      for (let i = 0; i < 3; i++) await dev.tick();
      expect(dev.fake.eventCalls).toBe(0);
      // In prod the same live worker calls (the opt-in only matters outside prod).
      const prod = job(
        over(() => []),
        { mode: 'live', config: { appEnv: 'prod', eventsNonProd: false } },
      );
      await prod.tick();
      expect(prod.fake.eventCalls).toBeGreaterThan(0);
    });

    it('a damaged cursor: cursor_invalid, replaced by a valid one, and a safe restart (catch-up, nothing lost or doubled)', async () => {
      const at = new Date(now - 2 * 3_600_000);
      const events = [fakeEvent({ externalId: 'kept', occurredAt: at, entityExternalId: DG })];
      const a = job(over(() => events));
      for (let i = 0; i < 4; i++) await a.tick();
      expect((await storedRows()).map((r) => r.external_id)).toEqual(['kept']);
      for (const bad of ['"not an object"', '{"v":1,"readThrough":"yesterday"}', '{"v":2}']) {
        await rig.admin.query(
          `UPDATE integration.cursor SET value = $1::jsonb WHERE source_system = 'datoms' AND job = 'events_sync'`,
          [bad],
        );
        const b = job(over(() => events));
        await b.tick();
        const run = (await runRows()).at(-1)!;
        expect(run.details).toMatchObject({
          warnings: expect.arrayContaining([{ code: 'cursor_invalid' }]),
        });
        // The cursor is valid again and restarted from the backfill floor (re-reads, never skips).
        const saved = await scalar<{ v: number; readThrough: string | null }>(
          rig.admin,
          `SELECT value FROM integration.cursor WHERE source_system = 'datoms' AND job = 'events_sync'`,
        );
        expect(saved.v).toBe(1);
        for (let i = 0; i < 4; i++) await b.tick();
        expect((await storedRows()).map((r) => r.external_id)).toEqual(['kept']);
      }
      // Logged once per change of status and warnings, never once per tick.
      const syncLines = capture.lines.filter((l) => l.includes('nexus.datoms.events_sync'));
      expect(syncLines.length).toBeLessThan((await runRows()).length);
    });

    it('back-month partitions made by maintenance: the worker still cannot read or write event_read partitions', async () => {
      // Mid-month with a 31-day backfill: maintenance creates last month's partitions (after they are dropped here).
      const real = new Date();
      const mid = new Date(Date.UTC(real.getUTCFullYear(), real.getUTCMonth(), 15, 12));
      const prev = new Date(Date.UTC(mid.getUTCFullYear(), mid.getUTCMonth() - 1, 1));
      const ym = `${prev.getUTCFullYear()}${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
      for (const t of ['event', 'event_read']) {
        await rig.admin.query(`DROP TABLE IF EXISTS events.${t}_p${ym}`);
      }
      await setSetting(rig.admin, 'events.backfill_days', 31);
      try {
        await runMaintenance({ db: rig.db, now: () => mid });
      } finally {
        await setSetting(rig.admin, 'events.backfill_days', 7);
      }
      const exists = async (name: string) =>
        Number(
          await scalar(
            rig.admin,
            `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'events' AND c.relname = $1`,
            [name],
          ),
        ) === 1;
      expect(await exists(`event_read_p${ym}`)).toBe(true);
      expect(await exists(`event_p${ym}`)).toBe(true);
      const code = async (q: string) =>
        sql
          .raw(q)
          .execute(rig.db)
          .then(
            () => 'ok',
            (e: unknown) => (e as { code?: string }).code,
          );
      // As the worker login (nexus_worker): no access to the per-user read state, old or new partitions.
      expect(await code(`SELECT 1 FROM events.event_read_p${ym} LIMIT 1`)).toBe('42501');
      expect(await code(`SELECT 1 FROM events.event_read LIMIT 1`)).toBe('42501');
      expect(
        await code(
          `INSERT INTO events.event_read_p${ym} (user_id, event_id, occurred_at) VALUES (gen_random_uuid(), gen_random_uuid(), '${prev.toISOString()}')`,
        ),
      ).toBe('42501');
      // The worker can still write an event into the new back month through the parent (catch-up).
      await rig.db
        .insertInto('events.event')
        .values({
          source_system: 'datoms',
          external_id: 'back-month',
          occurred_at: new Date(prev.getTime() + 3_600_000),
          category: 'fault',
          message: '',
          title: '',
          payload: JSON.stringify({}),
        } as never)
        .execute();
      expect(
        Number(
          await scalar(
            rig.admin,
            `SELECT count(*) FROM events.event_p${ym} WHERE external_id = 'back-month'`,
          ),
        ),
      ).toBe(1);
    });
  },
);
