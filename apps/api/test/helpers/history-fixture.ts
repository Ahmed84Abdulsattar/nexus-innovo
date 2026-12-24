/* eslint-disable prefer-const -- the values are assigned once the database is built, below */
import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createTestDatabase, type TestDatabase } from '@nexus/db/testing';
import { DEV_USERS } from '@nexus/shared';
import pg from 'pg';
import { createAppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../../src/config/env.js';
import { usePerProjectAccess } from './per-project-access.js';

/**
 * Shared data of the trend and explorer tests (S5-03, S7-01): a test database with assets in P1 and P5, rollups
 * with known values (the value of a bucket says which day / hour / slot it is), assets that moved between
 * projects, and an app with a token for each dev user.
 */
const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
export const P1 = sample(1); // project manager: yes; site user: no; viewer: no
export const P2 = sample(2); // project manager: yes; site user: yes
export const P5 = sample(5); // project manager: no; site user: yes
export const NO_SUCH = '99999999-0000-4000-8000-000000000001';
export const DAY = 86_400_000;
/** privacy.location_reviewed_category_ids of the history tests (Q71). */
export const HISTORY_REVIEWED = ['1', '67'];

interface NewAsset {
  project: string | null;
  name: string;
  sourceTypeId?: string | null;
  kind?: 'physical' | 'site_metric';
  createdDaysAgo?: number;
}

export const days = (res: { points: { t: string }[] }): number[] =>
  res.points.map((p) => Date.parse(p.t));
export const mins = (res: { points: { min: number }[] }): number[] => res.points.map((p) => p.min);

type Injected = Awaited<ReturnType<NestFastifyApplication['inject']>>;

/** What the trend and explorer tests get from createHistoryFixture. */
export interface HistoryFixture {
  app: NestFastifyApplication;
  admin: pg.Client;
  get: (url: string, user?: string) => Promise<Injected>;
  post: (url: string, payload: unknown, user?: string) => Promise<Injected>;
  setSetting: (key: string, value: unknown) => Promise<void>;
  addAsset: (a: NewAsset) => Promise<string>;
  rollup1d: (assetId: string, daysAgo: number[], key?: string) => Promise<void>;
  rollup1h: (assetId: string, hoursAgo: number[], key?: string) => Promise<void>;
  rollup5m: (assetId: string, slotsAgo: number[], key?: string) => Promise<void>;
  dubaiMidnight: (daysAgo: number) => Promise<Date>;
  ids: Record<
    'dg' | 'dgLoc' | 'moved' | 'straddle' | 'unassigned' | 'siteMetric' | 'otherProject',
    string
  >;
  close: () => Promise<void>;
}

/**
 * `perProjectAccess`: put the database back to per-project access first (helpers/per-project-access.ts), for the
 * suites that test the scope rules. Without it the roles are as seeded: everyone sees every project (ADR 0024).
 */
export interface FixtureAccess {
  perProjectAccess?: boolean;
}

export async function createHistoryFixture(access: FixtureAccess = {}): Promise<HistoryFixture> {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let app: NestFastifyApplication;
  const tokens: Record<string, string> = {};
  let counter = 0;

  const auth = (user: string) => ({ authorization: `Bearer ${tokens[user]}` });
  const get = (url: string, user = 'admin') =>
    app.inject({ method: 'GET', url, headers: auth(user) });
  const post = (url: string, payload: unknown, user = 'admin') =>
    app.inject({ method: 'POST', url, headers: auth(user), payload: payload as never });

  async function setSetting(key: string, value: unknown): Promise<void> {
    await admin.query(
      `INSERT INTO core.setting (key, value) VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, JSON.stringify(value)],
    );
  }

  async function addAsset(a: NewAsset): Promise<string> {
    const n = ++counter;
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name,
                                 source_type_id, created_at)
         VALUES ($1, $2, $3, 'sample', $4, 'DGX', $5, now() - make_interval(days => $6::int))
         RETURNING id`,
      [
        a.project,
        a.kind ?? 'physical',
        a.name,
        `h-${n}`,
        a.sourceTypeId === undefined ? '1' : a.sourceTypeId,
        a.createdDaysAgo ?? 40,
      ],
    );
    return (rows[0] as { id: string }).id;
  }

  /** Daily rollup rows for the Dubai days `daysAgo` before today; `kw.min` = the offset, so tests can tell the days apart. */
  async function rollup1d(assetId: string, daysAgo: number[], key = 'kw'): Promise<void> {
    await admin.query(
      `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets)
         SELECT $1, (date_trunc('day', now() AT TIME ZONE 'Asia/Dubai') - make_interval(days => d)) AT TIME ZONE 'Asia/Dubai',
                jsonb_build_object($3::text, jsonb_build_object('min', d, 'max', d + 10, 'avg', d + 5.5, 'last', d + 6, 'n', 1000)),
                1300
           FROM unnest($2::int[]) d
         ON CONFLICT (asset_id, bucket) DO UPDATE SET stats = rollup_1d.stats || EXCLUDED.stats`,
      [assetId, daysAgo, key],
    );
  }
  /** Hourly rows `hoursAgo` hours before the current hour. */
  async function rollup1h(assetId: string, hoursAgo: number[], key = 'kw'): Promise<void> {
    await admin.query(
      `INSERT INTO telemetry.rollup_1h (asset_id, bucket, stats, packets)
         SELECT $1, date_trunc('hour', now()) - make_interval(hours => h),
                jsonb_build_object($3::text, jsonb_build_object('min', h, 'max', h + 10, 'avg', h + 5.5, 'last', h + 6, 'n', 58)),
                58
           FROM unnest($2::int[]) h
         ON CONFLICT (asset_id, bucket) DO UPDATE SET stats = rollup_1h.stats || EXCLUDED.stats`,
      [assetId, hoursAgo, key],
    );
  }
  /** 5-minute rows `slotsAgo` slots before the current slot. */
  async function rollup5m(assetId: string, slotsAgo: number[], key = 'kw'): Promise<void> {
    await admin.query(
      `INSERT INTO telemetry.rollup_5m (asset_id, bucket, stats, packets)
         SELECT $1, date_bin('5 minutes', now(), timestamptz '2000-01-01 00:00:00+00') - make_interval(mins => 5 * s),
                jsonb_build_object($3::text, jsonb_build_object('min', s, 'max', s + 10, 'avg', s + 5.5, 'last', s + 6, 'n', 5)),
                5
           FROM unnest($2::int[]) s
         ON CONFLICT (asset_id, bucket) DO UPDATE SET stats = rollup_5m.stats || EXCLUDED.stats`,
      [assetId, slotsAgo, key],
    );
  }

  async function dubaiMidnight(daysAgo: number): Promise<Date> {
    const { rows } = await admin.query<{ t: Date }>(
      `SELECT (date_trunc('day', now() AT TIME ZONE 'Asia/Dubai') - make_interval(days => $1::int)) AT TIME ZONE 'Asia/Dubai' AS t`,
      [daysAgo],
    );
    return new Date((rows[0] as { t: Date }).t);
  }

  /** Moves an asset from its project to `to`, then sets the move to `at` (the trigger stamps the move with the clock). */
  async function moveAsset(assetId: string, from: string, to: string, at: Date): Promise<void> {
    await admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [assetId, to]);
    await admin.query(
      `UPDATE core.asset_project_period SET valid_to = $3 WHERE asset_id = $1 AND project_id = $2`,
      [assetId, from, at],
    );
    await admin.query(
      `UPDATE core.asset_project_period SET valid_from = $3 WHERE asset_id = $1 AND project_id = $2`,
      [assetId, to, at],
    );
  }

  let dg: string; // P1, plenty of data
  let dgLoc: string; // P1, category 67 (withheld) with kw and lat
  let moved: string; // P1 until 10 Dubai days ago, then P5 (move at a midnight)
  let straddle: string; // P1 until 10 days ago + 12 h, then P5 (move inside a day)
  let unassigned: string;
  let siteMetric: string;
  let otherProject: string; // P5 only

  testDb = await createTestDatabase({ seed: true });
  if (access.perProjectAccess) await usePerProjectAccess(testDb.adminUrl);
  admin = new pg.Client({ connectionString: testDb.adminUrl });
  await admin.connect();
  // The initial partitions start at the current month; the tests write older rollups too.
  await admin.query(
    `SELECT core.create_range_partitions('telemetry.rollup_1h', 'month', current_date - 100, 6)`,
  );
  await admin.query(
    `SELECT core.create_range_partitions('telemetry.rollup_5m', 'month', current_date - 100, 6)`,
  );
  await admin.query(
    `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
         VALUES ('sample', 'DGX', 'kw', 'Active power', 'kW', 'energy'),
                ('sample', 'DGX', 'hz', 'Frequency', 'Hz', 'electrical'),
                ('sample', 'DGX', 'lat', 'Latitude', 'deg', NULL),
                ('sample', 'DGX', 'secret', 'Hidden one', 'kW', NULL)`,
  );
  await admin.query(`UPDATE telemetry.parameter SET is_hidden = true WHERE key = 'secret'`);
  await setSetting('privacy.location_withheld_category_ids', ['67', '132', '98']);
  // Q71: the history assets use category 1 (reviewed, shown) unless a test says otherwise; 67 is withheld.
  await setSetting('privacy.location_reviewed_category_ids', HISTORY_REVIEWED);

  dg = await addAsset({ project: P1, name: 'DG north', createdDaysAgo: 400 });
  dgLoc = await addAsset({ project: P1, name: 'Truck 7', sourceTypeId: '67' });
  moved = await addAsset({ project: P1, name: 'DG moved' });
  straddle = await addAsset({ project: P1, name: 'DG straddle' });
  unassigned = await addAsset({ project: null, name: 'DG nowhere' });
  siteMetric = await addAsset({ project: P1, name: 'Site solar', kind: 'site_metric' });
  otherProject = await addAsset({ project: P5, name: 'DG five' });

  for (const id of [dg, dgLoc, siteMetric, otherProject, unassigned]) {
    await admin.query(
      `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id)
           SELECT $1, id FROM telemetry.parameter WHERE source_type_name = 'DGX' AND key IN ('kw', 'lat', 'secret', 'hz')`,
      [id],
    );
  }

  // dg: 1d rows with day 3 missing (a gap), 1h rows with a hole, 5m rows with a hole.
  await rollup1d(dg, [1, 2, 4, 5, 6, 7, 40, 100, 200, 300]);
  await rollup1d(dg, [1, 2, 4], 'hz');
  await rollup1h(dg, [2, 3, 5, 6, 30, 100]);
  await rollup5m(dg, [3, 4, 6, 7, 50, 200]);
  await rollup1d(dgLoc, [1, 2]);
  await rollup1d(dgLoc, [1, 2], 'lat');
  await rollup1d(siteMetric, [1, 2]);
  await rollup1d(otherProject, [1, 2, 3]);
  await rollup1d(unassigned, [1, 2]);

  // moved: daily rows for 30 days; the move is at the Dubai midnight 10 days ago.
  await rollup1d(
    moved,
    Array.from({ length: 30 }, (_, i) => i + 1),
  );
  await moveAsset(moved, P1, P5, await dubaiMidnight(10));
  // straddle: the move is 12 h into that day, so the day's bucket belongs to neither project.
  await rollup1d(
    straddle,
    Array.from({ length: 30 }, (_, i) => i + 1),
  );
  await moveAsset(straddle, P1, P5, new Date((await dubaiMidnight(10)).getTime() + 12 * 3_600_000));

  const config = loadConfig({
    APP_ENV: 'local',
    AUTH_MODE: 'dev',
    DATABASE_URL: testDb.adminUrl,
  });
  const moduleRef = await Test.createTestingModule({ imports: [await createAppModule(config)] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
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
  return {
    app,
    admin,
    get,
    post,
    setSetting,
    addAsset,
    rollup1d,
    rollup1h,
    rollup5m,
    dubaiMidnight,
    ids: { dg, dgLoc, moved, straddle, unassigned, siteMetric, otherProject },
    close: async (): Promise<void> => {
      await app?.close();
      await admin?.end();
      await testDb?.drop();
    },
  };
}
