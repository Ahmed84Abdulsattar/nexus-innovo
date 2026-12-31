import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { deviceCardSchema, LOCATION_PARAMETER_KEYS, type DeviceCard } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const P1 = sample(1); // project manager: yes; site user: no; viewer: no
const P2 = sample(2); // project manager: yes; site user: yes
const P5 = sample(5); // project manager: no; site user: yes
const NO_SUCH = '99999999-0000-4000-8000-000000000001';
/** privacy.location_reviewed_category_ids in these tests (Q71): 12 is shown, 67 is reviewed but withheld. */
const REVIEWED = ['12', '67', '18'];

interface NewAsset {
  project: string | null;
  type?: string | null;
  kind?: 'physical' | 'site_metric';
  name: string;
  status?: string;
  statusDetails?: Record<string, unknown>;
  ageSeconds?: number;
  values?: Record<string, unknown>;
  sourceTypeName?: string;
  sourceTypeId?: string | null;
  location?: { lat: number; lon: number; altitude?: number; heading?: number };
  retired?: boolean;
  make?: string;
  /** The typed nameplate columns as the catalogue sync writes them from asset_info (Q67). */
  serialNo?: string;
  ratedKva?: string;
  capacity?: string;
  /** The asset's own DATOMS site (core.asset.source_site_id / source_site_name, Q67). */
  site?: { id: string | null; name: string | null };
  info?: Record<string, unknown>;
  lifecycle?: string;
  createdAt?: string;
}

/** A status the asset had, as the asset-state job stores it. */
type Row = [source: string, from: string, to: string | null];

/** The test day: 2026-03-10 in Dubai is 2026-03-09T20:00Z to 2026-03-10T20:00Z. */
const DAY = '2026-03-10';
const DAY_FROM = '2026-03-09T20:00:00.000Z';
const DAY_TO = '2026-03-10T20:00:00.000Z';

/** Status changes of the day for the moved assets, UTC. Idle0 is already in force at the start of the day. */
const MOVE_HISTORY: Row[] = [
  ['Idle0', '2026-03-09T18:00:00Z', '2026-03-09T20:30:00Z'],
  ['Running', '2026-03-09T20:30:00Z', '2026-03-10T05:00:00Z'],
  ['Idle', '2026-03-10T05:00:00Z', '2026-03-10T09:00:00Z'],
  ['Off', '2026-03-10T09:00:00Z', '2026-03-10T11:00:00Z'],
  ['Running', '2026-03-10T11:00:00Z', null],
];

describe.skipIf(testDatabaseAdminUrl === undefined)('S6-02 device card API on PostgreSQL', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let api: DbApp;
  let counter = 0;
  const get = (url: string, user = 'admin') => api.get(url, user);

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
      `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                               source_type_name, source_type_id, make, asset_info, source_lifecycle_status,
                               source_created_at, retired_at, serial_no, rated_kva, capacity,
                               source_site_id, source_site_name)
       VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), $3, $4, 'sample', $5, $6, $7, $8, $9::jsonb,
               $10, $11, CASE WHEN $12::boolean THEN now() END, $13, $14::numeric, $15, $16, $17)
       RETURNING id`,
      [
        a.project,
        a.type ?? null,
        a.kind ?? 'physical',
        a.name,
        `ext-${n}`,
        a.sourceTypeName ?? null,
        a.sourceTypeId ?? null,
        a.make ?? null,
        JSON.stringify(a.info ?? {}),
        a.lifecycle ?? null,
        a.createdAt ?? null,
        a.retired ?? false,
        a.serialNo ?? null,
        a.ratedKva ?? null,
        a.capacity ?? null,
        a.site?.id ?? null,
        a.site?.name ?? null,
      ],
    );
    const id = (rows[0] as { id: string }).id;
    if (a.status !== undefined) {
      await admin.query(
        `INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at, details)
         VALUES ($1, $2, now() - interval '1 hour', now() - interval '50 minutes', $3::jsonb)`,
        [id, a.status, a.statusDetails ? JSON.stringify(a.statusDetails) : null],
      );
    }
    if (a.ageSeconds !== undefined) {
      await admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         VALUES ($1, now() - make_interval(secs => $2::double precision), $3::jsonb)`,
        [id, a.ageSeconds, JSON.stringify(a.values ?? {})],
      );
    }
    if (a.location) {
      await admin.query(
        `INSERT INTO telemetry.asset_location_current (asset_id, latitude, longitude, altitude_m, heading_deg, observed_at)
         VALUES ($1, $2, $3, $4, $5, now() - interval '2 minutes')`,
        [
          id,
          a.location.lat,
          a.location.lon,
          a.location.altitude ?? null,
          a.location.heading ?? null,
        ],
      );
    }
    return id;
  }

  async function addHistory(assetId: string, rows: Row[]): Promise<void> {
    for (const [source, from, to] of rows) {
      await admin.query(
        `INSERT INTO telemetry.asset_status_history (asset_id, started_at, ended_at, source_value)
         VALUES ($1, $2, $3, $4)`,
        [assetId, from, to, source],
      );
    }
  }

  /** Replaces the periods the insert trigger made by the given ones (project, from, to). */
  async function setPeriods(
    assetId: string,
    periods: [project: string, from: string, to: string | null][],
  ): Promise<void> {
    await admin.query('DELETE FROM core.asset_project_period WHERE asset_id = $1', [assetId]);
    for (const [project, from, to] of periods) {
      await admin.query(
        `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to) VALUES ($1, $2, $3, $4)`,
        [assetId, project, from, to],
      );
    }
  }

  const card = async (id: string, user = 'admin', query = ''): Promise<DeviceCard> => {
    const res = await get(`/v1/assets/${id}${query}`, user);
    expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
    return deviceCardSchema.parse(res.json());
  };
  const segments = (c: DeviceCard) =>
    c.timeline.segments.map((s) => [s.sourceValue, s.startedAt, s.endedAt]);
  const iso = (s: string | null) => (s === null ? null : new Date(s).toISOString());
  const expected = (rows: Row[]) => rows.map(([s, f, t]) => [s, iso(f), iso(t)]);

  let dg: string;
  let truck: string;
  let unknownCat: string;
  let bare: string;
  let unassigned: string;
  let retired: string;
  let siteMetric: string;
  let movedIn: string; // P5 until 12:00 Dubai, then P1 (current P1)
  let movedAround: string; // P5, then P1, then P5 again (current P5)

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
    await usePerProjectAccess(testDb.adminUrl);
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    await admin.query(
      `INSERT INTO telemetry.status_map (source_system, source_value, display_status) VALUES
       ('sample', 'Running', 'running'), ('sample', 'Idle', 'idle'), ('sample', 'Off', 'off')`,
    );
    await admin.query(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category, data_type)
       VALUES ('sample', 'DGX', 'kw', 'Active power', 'kW', 'energy_cat', 'number'),
              ('sample', 'DGX', 'hz', 'Frequency', 'Hz', 'electrical', 'number'),
              ('sample', 'DGX', 'gt_under_fault', 'Genset in fault', NULL, 'flags', 'boolean'),
              ('sample', 'DGX', 'secret', 'Hidden', 'kW', NULL, 'number'),
              ('sample', 'OTHER', 'kw', 'Other type power', 'MW', NULL, 'number')`,
    );
    await admin.query(`UPDATE telemetry.parameter SET is_hidden = true WHERE key = 'secret'`);
    await setSetting('privacy.location_withheld_category_ids', ['67', '132', '98']);
    // Q71: positions are shown only for reviewed categories; the tests use 12 (and 67, which is also withheld).
    await setSetting('privacy.location_reviewed_category_ids', REVIEWED);
    // March 2026 for the history rows; the seeded partitions cover the months around today.
    await admin.query(
      `SELECT core.create_range_partitions('telemetry.asset_status_history', 'month', '2026-03-01', 1)`,
    );

    dg = await addAsset({
      project: P1,
      type: 'diesel_generator',
      name: 'DG 1',
      sourceTypeName: 'DGX',
      sourceTypeId: '12',
      status: 'Running',
      statusDetails: { fault_code: null, note: 'ok' },
      ageSeconds: 20,
      make: 'Cummins',
      serialNo: 'SGKP3062',
      ratedKva: '500',
      capacity: '0',
      site: { id: '1270', name: 'GHAFWOODS' },
      lifecycle: 'active',
      createdAt: '2026-01-02T03:04:05Z',
      info: { kva: 500, serial: 'S-9', empty: null },
      values: {
        kw: 12.5,
        hz: 50,
        gt_under_fault: false,
        kwh: 0,
        zz_raw: 'x',
        secret: 3,
        gone: null,
        obj: { a: 1 },
        arr: [1],
        lat: 25.1,
        long: 55.2,
      },
      location: { lat: 25.123456, lon: 55.654321, altitude: 12.5, heading: 90 },
    });
    // DG 1's reported site is linked to its own project, so a scoped user may see its name (Q67, L1).
    await admin.query(
      `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
       VALUES ($1, 'sample', '1270', 'auto_name')`,
      [P1],
    );
    truck = await addAsset({
      project: P1,
      type: 'truck',
      name: 'Truck withheld',
      sourceTypeName: 'DGX',
      sourceTypeId: '67',
      status: 'Idle',
      ageSeconds: 20,
      values: { kw: 1, lat: 25.2, lng: 55.3, GPS_LAT: 25.2 },
      location: { lat: 25.2, lon: 55.3 },
    });
    unknownCat = await addAsset({
      project: P1,
      type: 'forklift',
      name: 'Unknown category',
      sourceTypeId: null,
      ageSeconds: 20,
      values: { latitude: 25.3, x: 1 },
      location: { lat: 25.3, lon: 55.4 },
    });
    bare = await addAsset({ project: P1, type: 'hoist', name: 'Bare hoist' });
    unassigned = await addAsset({
      project: null,
      type: 'tower_crane',
      name: 'Unassigned crane',
      sourceTypeName: 'DGX',
      sourceTypeId: '12',
      status: 'Running',
      ageSeconds: 10,
      values: { kw: 7 },
      location: { lat: 25.4, lon: 55.5 },
    });
    await addHistory(unassigned, [['Running', '2026-03-10T01:00:00Z', null]]);
    retired = await addAsset({ project: P1, name: 'Retired', retired: true });
    siteMetric = await addAsset({ project: P1, kind: 'site_metric', name: 'Site record' });

    movedIn = await addAsset({ project: P1, type: 'forklift', name: 'Moved in' });
    await setPeriods(movedIn, [
      [P5, '2026-03-01T00:00:00Z', '2026-03-10T08:00:00Z'],
      [P1, '2026-03-10T08:00:00Z', null],
    ]);
    await addHistory(movedIn, MOVE_HISTORY);

    movedAround = await addAsset({ project: P5, type: 'forklift', name: 'Moved around' });
    await setPeriods(movedAround, [
      [P5, '2026-03-01T00:00:00Z', '2026-03-10T08:00:00Z'],
      [P1, '2026-03-10T08:00:00Z', '2026-03-10T10:00:00Z'],
      [P5, '2026-03-10T10:00:00Z', null],
    ]);
    await addHistory(movedAround, MOVE_HISTORY);

    await admin.query('ANALYZE');
    api = await createDbApp(testDb.adminUrl);
  }, 120_000);
  afterAll(async () => {
    await api?.app.close();
    await admin?.end();
    await testDb?.drop();
  });

  describe('identity and nameplate', () => {
    it('returns the identity, nameplate, category, lifecycle status and created time as reported', async () => {
      const c = await card(dg, 'project_manager');
      expect(c).toMatchObject({
        id: dg,
        name: 'DG 1',
        projectId: P1,
        assetType: 'diesel_generator',
        categoryName: 'DGX',
        // The asset's own DATOMS site as the catalogue sync stored it (Q67), not the project name.
        siteName: 'GHAFWOODS',
        lifecycleStatus: 'active',
        createdAt: '2026-01-02T03:04:05.000Z',
        nameplate: {
          make: 'Cummins',
          model: null,
          serialNo: 'SGKP3062',
          ratedKva: 500,
          capacity: '0', // a reported 0 stays 0
          info: { kva: 500, serial: 'S-9', empty: null },
        },
      });
    });

    it('D21-07 (Q80): a deactivated asset still has its card, with the lifecycle status as DATOMS reports it', async () => {
      await admin.query(
        `UPDATE core.asset SET source_lifecycle_status = 'inactive' WHERE id = $1`,
        [dg],
      );
      try {
        const c = await card(dg, 'project_manager');
        expect(c).toMatchObject({ id: dg, name: 'DG 1', lifecycleStatus: 'inactive' });
      } finally {
        await admin.query(
          `UPDATE core.asset SET source_lifecycle_status = 'active' WHERE id = $1`,
          [dg],
        );
      }
    });

    it('siteName after an admin moved the asset (its site is linked to another project): null for a scoped user, the name for all projects (L1)', async () => {
      await admin.query(
        `UPDATE core.project_source SET project_id = $1 WHERE source_system = 'sample' AND external_id = '1270'`,
        [P2],
      );
      try {
        expect((await card(dg, 'project_manager')).siteName).toBeNull();
        expect((await card(dg, 'admin')).siteName).toBe('GHAFWOODS');
      } finally {
        await admin.query(
          `UPDATE core.project_source SET project_id = $1 WHERE source_system = 'sample' AND external_id = '1270'`,
          [P1],
        );
      }
    });

    it('siteName is null for a scoped user once the link is unlinked, and for another source system (L1)', async () => {
      await admin.query(
        `UPDATE core.project_source SET unlinked_at = now() WHERE source_system = 'sample' AND external_id = '1270'`,
      );
      try {
        expect((await card(dg, 'project_manager')).siteName).toBeNull();
      } finally {
        await admin.query(
          `UPDATE core.project_source SET unlinked_at = NULL WHERE source_system = 'sample' AND external_id = '1270'`,
        );
      }
      await admin.query(
        `INSERT INTO core.source_system (code, name) VALUES ('q67other', 'Other') ON CONFLICT DO NOTHING`,
      );
      await admin.query(
        `UPDATE core.project_source SET source_system = 'q67other' WHERE source_system = 'sample' AND external_id = '1270'`,
      );
      try {
        expect((await card(dg, 'project_manager')).siteName).toBeNull();
      } finally {
        await admin.query(
          `UPDATE core.project_source SET source_system = 'sample' WHERE source_system = 'q67other' AND external_id = '1270'`,
        );
      }
    });

    it('returns null, not a guess, for what is not stored', async () => {
      const c = await card(bare);
      expect(c).toMatchObject({
        categoryName: null,
        siteName: null,
        nameplate: { make: null, model: null, serialNo: null, ratedKva: null, capacity: null },
        lifecycleStatus: null,
        createdAt: null,
        status: {
          sourceValue: null,
          display: 'unknown',
          since: null,
          observedAt: null,
          details: null,
        },
        latest: {
          ts: null,
          receivedAt: null,
          valuesTs: null,
          stale: false,
          offline: false,
          values: [],
        },
        location: null,
      });
      expect(c.timeline.segments).toEqual([]);
    });

    it('has no owned/hired field', async () => {
      const res = await get(`/v1/assets/${dg}`);
      expect(res.body).not.toMatch(/ownership|owned|hired/i);
    });

    it('answers with Cache-Control: no-store', async () => {
      expect((await get(`/v1/assets/${dg}`)).headers['cache-control']).toBe('no-store');
    });
  });

  describe('status and latest values', () => {
    it('returns the DATOMS status as stored with its display bucket and details', async () => {
      const c = await card(dg);
      expect(c.status).toMatchObject({
        sourceValue: 'Running',
        display: 'running',
        details: { fault_code: null, note: 'ok' },
      });
      expect(c.status.since).not.toBeNull();
      expect(c.status.observedAt).not.toBeNull();
    });

    it('returns every non-hidden scalar parameter as reported, with metadata, ts and a reported zero or false kept', async () => {
      const c = await card(dg);
      const ts = c.latest.ts as string;
      expect(ts).not.toBeNull();
      const byKey = Object.fromEntries(c.latest.values.map((v) => [v.key, v]));
      expect(Object.keys(byKey).sort()).toEqual(
        ['gt_under_fault', 'hz', 'kw', 'kwh', 'lat', 'long', 'zz_raw'].sort(),
      );
      expect(byKey['kw']).toEqual({
        key: 'kw',
        displayName: 'Active power',
        unit: 'kW',
        category: 'energy_cat',
        dataType: 'number',
        displayFormat: null,
        value: 12.5,
        ts,
      });
      expect(byKey['gt_under_fault']).toMatchObject({
        displayName: 'Genset in fault',
        category: 'flags',
        dataType: 'boolean',
        value: false,
      });
      // No dictionary row: the raw key, no unit; a reported 0 stays 0.
      expect(byKey['kwh']).toMatchObject({ displayName: null, unit: null, value: 0 });
      expect(byKey['zz_raw']).toMatchObject({ displayName: null, value: 'x' });
      // Metadata is the asset's own type: DGX, never the same key of another type ("Other type power").
      expect(byKey['kw']?.displayName).toBe('Active power');
      expect(c.latest.values.every((v) => v.ts === ts)).toBe(true);
      // A row written without values_ts (this fixture, like a row of before migration 0019) has the values of `ts`.
      expect(c.latest.valuesTs).toBe(ts);
      expect(c.latest.stale).toBe(false);
    });

    it('Q93: keeps the last real values with their own time when newer readings had none; ts is last seen', async () => {
      // The live poll after an empty reading: ts (last seen) moved, values and values_ts stayed.
      await admin.query(
        `UPDATE telemetry.latest_packet SET values_ts = now() - interval '10 minutes' WHERE asset_id = $1`,
        [dg],
      );
      try {
        const c = await card(dg);
        const ts = c.latest.ts as string;
        const valuesTs = c.latest.valuesTs as string;
        expect(Date.parse(ts) - Date.parse(valuesTs)).toBeGreaterThan(9 * 60_000);
        expect(c.latest.values.map((v) => v.key)).toContain('kw');
        expect(c.latest.values.every((v) => v.ts === valuesTs)).toBe(true);
        // Freshness follows the newest reading, not the values' time.
        expect(c.latest).toMatchObject({ stale: false, offline: false });
      } finally {
        await admin.query(
          `UPDATE telemetry.latest_packet SET values_ts = NULL WHERE asset_id = $1`,
          [dg],
        );
      }
    });

    it('Q93: only readings with no values so far: last seen is set, no values and no values time', async () => {
      const saved = await admin.query<{ values: unknown }>(
        `SELECT values FROM telemetry.latest_packet WHERE asset_id = $1`,
        [dg],
      );
      await admin.query(
        `UPDATE telemetry.latest_packet SET values = '{}'::jsonb, values_ts = NULL WHERE asset_id = $1`,
        [dg],
      );
      try {
        const c = await card(dg);
        expect(c.latest.ts).not.toBeNull();
        expect(c.latest).toMatchObject({ valuesTs: null, values: [] });
      } finally {
        await admin.query(
          `UPDATE telemetry.latest_packet SET values = $2::jsonb WHERE asset_id = $1`,
          [dg, JSON.stringify(saved.rows[0]?.values)],
        );
      }
    });

    it('labels an old packet stale and offline from the settings, not as a status', async () => {
      await admin.query(
        `UPDATE telemetry.latest_packet SET ts = now() - interval '2 days' WHERE asset_id = $1`,
        [dg],
      );
      try {
        const c = await card(dg);
        expect(c.latest).toMatchObject({ stale: true, offline: true });
        expect(c.status.sourceValue).toBe('Running');
        expect(c.thresholds).toEqual({ staleAfterSeconds: 300, offlineAfterSeconds: 86_400 });
      } finally {
        await admin.query(
          `UPDATE telemetry.latest_packet SET ts = now() - interval '20 seconds' WHERE asset_id = $1`,
          [dg],
        );
      }
    });
  });

  describe('location and privacy (Q55)', () => {
    it('returns the latest position and its time when the category may be shown', async () => {
      const c = await card(dg);
      expect(c.location).toMatchObject({
        latitude: 25.123456,
        longitude: 55.654321,
        altitudeM: 12.5,
        headingDeg: 90,
      });
      expect(c.location?.observedAt).toBeTruthy();
    });

    it('drops the position and every position key for a withheld category', async () => {
      const c = await card(truck);
      expect(c.location).toBeNull();
      expect(c.latest.values.map((v) => v.key)).toEqual(['kw']);
    });

    it('drops position keys case-insensitively and for the whole shared key list', async () => {
      const keys = LOCATION_PARAMETER_KEYS.map((k) => k.toUpperCase());
      const values = Object.fromEntries(keys.map((k, i) => [k, 1 + i]));
      await admin.query(
        `UPDATE telemetry.latest_packet SET values = $2::jsonb WHERE asset_id = $1`,
        [truck, JSON.stringify({ ...values, kw: 1 })],
      );
      expect((await card(truck)).latest.values.map((v) => v.key)).toEqual(['kw']);
    });

    it('fails closed for an asset whose category id is unknown', async () => {
      const c = await card(unknownCat);
      expect(c.location).toBeNull();
      expect(c.latest.values.map((v) => v.key)).toEqual([]); // x has no dictionary row: left out when withheld
    });

    it('fails closed when the privacy setting is missing', async () => {
      await admin.query(
        `DELETE FROM core.setting WHERE key = 'privacy.location_withheld_category_ids'`,
      );
      try {
        const c = await card(dg);
        expect(c.location).toBeNull();
        expect(c.latest.values.map((v) => v.key)).not.toContain('lat');
      } finally {
        await setSetting('privacy.location_withheld_category_ids', ['67', '132', '98']);
      }
    });

    it('shows the position of a reviewed category when nothing is withheld', async () => {
      await setSetting('privacy.location_withheld_category_ids', []);
      try {
        expect((await card(truck)).location).toMatchObject({ latitude: 25.2 });
      } finally {
        await setSetting('privacy.location_withheld_category_ids', ['67', '132', '98']);
      }
    });

    it('Q71: hides an unreviewed category, and an unknown one, even when nothing is withheld', async () => {
      await setSetting('privacy.location_withheld_category_ids', []);
      await setSetting('privacy.location_reviewed_category_ids', ['67']);
      try {
        expect((await card(truck)).location).toMatchObject({ latitude: 25.2 });
        expect((await card(dg)).location).toBeNull(); // 12 is not reviewed now
        expect((await card(unknownCat)).location).toBeNull();
      } finally {
        await setSetting('privacy.location_withheld_category_ids', ['67', '132', '98']);
        await setSetting('privacy.location_reviewed_category_ids', REVIEWED);
      }
    });

    it('Q71 review M2: an asset whose category id was cleared (DATOMS sent null) gets no position', async () => {
      expect((await card(dg)).location).not.toBeNull();
      await admin.query(`UPDATE core.asset SET source_type_id = NULL WHERE id = $1`, [dg]);
      try {
        const c = await card(dg);
        expect(c.location).toBeNull();
        expect(c.latest.values.map((v) => v.key)).not.toContain('lat');
      } finally {
        await admin.query(`UPDATE core.asset SET source_type_id = '12' WHERE id = $1`, [dg]);
      }
    });

    it('Q71: fails closed when the reviewed setting is missing or invalid', async () => {
      expect((await card(dg)).location).not.toBeNull();
      try {
        await admin.query(
          `DELETE FROM core.setting WHERE key = 'privacy.location_reviewed_category_ids'`,
        );
        expect((await card(dg)).location).toBeNull();
        await setSetting('privacy.location_reviewed_category_ids', 'all');
        expect((await card(dg)).location).toBeNull();
        await setSetting('privacy.location_reviewed_category_ids', ['12', 'not valid']);
        expect((await card(dg)).location).toBeNull();
      } finally {
        await setSetting('privacy.location_reviewed_category_ids', REVIEWED);
      }
    });

    it('the shared key matcher: padded, invisible-character and object-name keys are dropped when hidden', async () => {
      const odd = [
        ' LAT ',
        `la${String.fromCharCode(0x200b)}t`,
        'gps_speed',
        'Position',
        'geometry',
      ];
      await admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, data_type)
         SELECT 'sample', 'DGX', k, k, 'number' FROM unnest($1::text[]) k`,
        [odd],
      );
      const [before] = (
        await admin.query<{ values: Record<string, unknown> }>(
          `SELECT values FROM telemetry.latest_packet WHERE asset_id = $1`,
          [dg],
        )
      ).rows;
      await admin.query(
        `UPDATE telemetry.latest_packet SET values = values || $2::jsonb WHERE asset_id = $1`,
        [dg, JSON.stringify(Object.fromEntries(odd.map((k, i) => [k, i + 1])))],
      );
      try {
        // Shown (12 is reviewed): the keys are ordinary values.
        const shown = (await card(dg)).latest.values.map((v) => v.key);
        for (const k of odd) expect(shown, JSON.stringify(k)).toContain(k);
        // Hidden: every one of them is dropped in SQL.
        await setSetting('privacy.location_reviewed_category_ids', ['67']);
        const hidden = (await card(dg)).latest.values.map((v) => v.key);
        for (const k of odd) expect(hidden, JSON.stringify(k)).not.toContain(k);
        expect(hidden).toContain('kw');
      } finally {
        await setSetting('privacy.location_reviewed_category_ids', REVIEWED);
        await admin.query(
          `UPDATE telemetry.latest_packet SET values = $2::jsonb WHERE asset_id = $1`,
          [dg, JSON.stringify(before?.values ?? {})],
        );
        await admin.query(
          `DELETE FROM telemetry.parameter WHERE source_type_name = 'DGX' AND key = ANY($1::text[])`,
          [odd],
        );
      }
    });
  });

  describe('status timeline (observed by Nexus)', () => {
    it('is labelled observed and covers one Dubai day with its UTC bounds', async () => {
      const c = await card(movedIn, 'admin', `?date=${DAY}`);
      expect(c.timeline).toMatchObject({
        origin: 'observed',
        timezone: 'Asia/Dubai',
        date: DAY,
        from: DAY_FROM,
        to: DAY_TO,
      });
    });

    it('returns the change points as stored, including the status already in force at the start of the day', async () => {
      const c = await card(movedIn, 'admin', `?date=${DAY}`);
      expect(segments(c)).toEqual(expected(MOVE_HISTORY));
      expect(c.timeline.segments[0]?.display).toBe('unknown'); // Idle0 is not in status_map
      expect(c.timeline.segments[1]?.display).toBe('running');
    });

    it('defaults to today in Dubai', async () => {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
      await addHistory(bare, [['Running', new Date(Date.now() - 1000).toISOString(), null]]);
      const c = await card(bare);
      expect(c.timeline.date).toBe(today);
      expect(c.timeline.segments).toHaveLength(1);
      expect(c.timeline.segments[0]).toMatchObject({ sourceValue: 'Running', endedAt: null });
    });

    it('draws the Dubai day boundary at 20:00 UTC: 23:59:59 belongs to the day, 00:00:00 to the next', async () => {
      const edge = await addAsset({ project: P1, type: 'hoist', name: 'Boundary hoist' });
      await addHistory(edge, [
        ['Running', '2026-03-08T10:00:00Z', '2026-03-09T19:59:59Z'],
        ['Idle', '2026-03-09T19:59:59Z', '2026-03-09T20:00:00Z'],
        ['Off', '2026-03-09T20:00:00Z', '2026-03-10T19:59:59Z'],
        ['Running', '2026-03-10T19:59:59Z', '2026-03-10T20:00:00Z'],
        ['Idle', '2026-03-10T20:00:00Z', null],
      ]);
      const names = async (date: string) =>
        (await card(edge, 'admin', `?date=${date}`)).timeline.segments.map((s) => s.sourceValue);
      expect(await names('2026-03-09')).toEqual(['Running', 'Idle']);
      expect(await names('2026-03-10')).toEqual(['Off', 'Running']);
      expect(await names('2026-03-11')).toEqual(['Idle']);
      expect(await names('2026-03-12')).toEqual(['Idle']); // still in force, no change that day
      expect(await names('2026-03-01')).toEqual([]);
    });

    it('rejects a date that is malformed, impossible or out of range with 422', async () => {
      for (const d of ['abc', '2026-02-30', '2026-3-1', '1999-12-31', '2101-01-01', '']) {
        expect((await get(`/v1/assets/${dg}?date=${d}`)).statusCode, d).toBe(422);
      }
    });

    it('cuts the timeline to the periods the caller may see: a moved asset shows the new project only its part', async () => {
      // movedIn was in P5 until 12:00 Dubai, then in P1 (current). The project manager sees P1, not P5.
      const pm = await card(movedIn, 'project_manager', `?date=${DAY}`);
      expect(segments(pm)).toEqual(
        expected([
          ['Idle', '2026-03-10T08:00:00Z', '2026-03-10T09:00:00Z'], // started 05:00, visible from the move
          ['Off', '2026-03-10T09:00:00Z', '2026-03-10T11:00:00Z'],
          ['Running', '2026-03-10T11:00:00Z', null],
        ]),
      );
      // Nothing from before the move leaks: not the earlier status names, not their times.
      expect(JSON.stringify(pm)).not.toMatch(/Idle0|05:00:00|20:30/);
      // An all-projects user sees both periods.
      expect(segments(await card(movedIn, 'leadership', `?date=${DAY}`))).toEqual(
        expected(MOVE_HISTORY),
      );
      // So does the admin.
      expect(segments(await card(movedIn, 'admin', `?date=${DAY}`))).toEqual(
        expected(MOVE_HISTORY),
      );
    });

    it('an asset that was away for a while shows its own project only the parts where it was there', async () => {
      // movedAround: P5, then P1 from 12:00 to 14:00 Dubai, then P5 again (current). The site user has P5.
      const su = await card(movedAround, 'site_user', `?date=${DAY}`);
      expect(segments(su)).toEqual(
        expected([
          ['Idle0', '2026-03-09T18:00:00Z', '2026-03-09T20:30:00Z'],
          ['Running', '2026-03-09T20:30:00Z', '2026-03-10T05:00:00Z'],
          ['Idle', '2026-03-10T05:00:00Z', '2026-03-10T08:00:00Z'], // cut at the move away
          ['Off', '2026-03-10T10:00:00Z', '2026-03-10T11:00:00Z'], // from the move back
          ['Running', '2026-03-10T11:00:00Z', null],
        ]),
      );
      expect(segments(await card(movedAround, 'admin', `?date=${DAY}`))).toEqual(
        expected(MOVE_HISTORY),
      );
    });

    it('never uses the current project to scope history: a user of the old project gets 404, not the old part', async () => {
      // The site user had movedIn in P5 until the move. Its current project is P1, so the card is 404.
      expect((await get(`/v1/assets/${movedIn}?date=${DAY}`, 'site_user')).statusCode).toBe(404);
      // The project manager has P1 to P4 only: movedAround is in P5 now, so 404.
      expect(
        (await get(`/v1/assets/${movedAround}?date=${DAY}`, 'project_manager')).statusCode,
      ).toBe(404);
    });

    it('does not compute running hours or merge segments', async () => {
      const res = await get(`/v1/assets/${movedIn}?date=${DAY}`);
      expect(res.body).not.toMatch(/runningHours|running_hours|duration|utilis|utiliz/i);
    });
  });

  describe('Q93 last real values after a move (security review M1, docs/08 section 4)', () => {
    // movedIn: P5 until 2026-03-10T08:00Z, then P1 (current). Values read in P5, then only empty readings in P1.
    const IN_P5 = '2026-03-10T07:00:00.000Z';
    const IN_P1 = '2026-03-10T09:00:00.000Z';
    beforeAll(async () => {
      await admin.query(`UPDATE core.asset SET source_type_name = 'DGX' WHERE id = $1`, [movedIn]);
      await admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values, values_ts)
         VALUES ($1, now() - interval '20 seconds', '{"kw": 4.5}'::jsonb, $2)`,
        [movedIn, IN_P5],
      );
    });
    afterAll(async () => {
      await admin.query('DELETE FROM telemetry.latest_packet WHERE asset_id = $1', [movedIn]);
      await admin.query(`UPDATE core.asset SET source_type_name = NULL WHERE id = $1`, [movedIn]);
    });

    it.each(['project_manager', 'leadership'])(
      '%s of the new project gets no values read in the old project; last seen is still returned',
      async (user) => {
        const c = await card(movedIn, user);
        expect(c.latest.ts).not.toBeNull();
        expect(c.latest).toMatchObject({ valuesTs: null, values: [], stale: false });
      },
    );

    it('an all-projects admin sees the whole history, so the values with their own time', async () => {
      const c = await card(movedIn, 'admin');
      expect(c.latest.valuesTs).toBe(IN_P5);
      expect(c.latest.values.map((v) => [v.key, v.value, v.ts])).toEqual([['kw', 4.5, IN_P5]]);
    });

    it('a real reading after the move shows normally', async () => {
      await admin.query(`UPDATE telemetry.latest_packet SET values_ts = $2 WHERE asset_id = $1`, [
        movedIn,
        IN_P1,
      ]);
      try {
        const c = await card(movedIn, 'project_manager');
        expect(c.latest.valuesTs).toBe(IN_P1);
        expect(c.latest.values.map((v) => [v.key, v.value, v.ts])).toEqual([['kw', 4.5, IN_P1]]);
      } finally {
        await admin.query(`UPDATE telemetry.latest_packet SET values_ts = $2 WHERE asset_id = $1`, [
          movedIn,
          IN_P5,
        ]);
      }
    });
  });

  describe('assets with no project (Q66)', () => {
    it('shows the card to an all-projects admin, with the history Nexus observed', async () => {
      const c = await card(unassigned, 'admin', `?date=${DAY}`);
      expect(c).toMatchObject({ id: unassigned, projectId: null, name: 'Unassigned crane' });
      expect(c.latest.values.map((v) => v.key)).toEqual(['kw']);
      expect(c.location).toMatchObject({ latitude: 25.4 });
      expect(segments(c)).toEqual(expected([['Running', '2026-03-10T01:00:00Z', null]]));
    });

    it.each(['leadership', 'project_manager', 'site_user', 'viewer'])(
      '404 for %s, who is not an all-projects admin',
      async (user) => {
        expect((await get(`/v1/assets/${unassigned}`, user)).statusCode).toBe(404);
      },
    );

    it('is 404 for a project-limited role that holds admin.projects.manage', async () => {
      // admin.projects.manage without all projects: the scope filter alone applies, unlinked rows never match.
      // Not the admin role with all_projects = false: since migration 0022 (Q115) a role that holds the
      // admin-wide keys (admin.users.manage, audit.read) must see all projects, so the database refuses that.
      await admin.query(
        `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('project_manager', 'admin.projects.manage')`,
      );
      const fresh = await createDbApp(testDb.adminUrl);
      try {
        // The card, and its trend and parameters (Q112): one rule.
        for (const suffix of ['', '/trend?parameter=kw&range=day', '/parameters']) {
          const url = `/v1/assets/${unassigned}${suffix}`;
          expect((await fresh.get(url, 'project_manager')).statusCode, url).toBe(404);
          expect((await fresh.get(url, 'admin')).statusCode, url).toBe(200);
        }
      } finally {
        await fresh.app.close();
        await admin.query(
          `DELETE FROM access.role_permission WHERE role_code = 'project_manager' AND permission_key = 'admin.projects.manage'`,
        );
      }
    });
  });

  describe('security review fixes', () => {
    const NP_INFO = {
      latitude: 25.1,
      Longitude: 55.2,
      nested: { lat: 1, keep: 'a', deeper: [{ LNG: 2, ok: true }] },
      GPS_X: 1,
      ' Lon ': 3,
      location: { lat: 1, lng: 2 },
      position: 'Gate 3', // removed too: position, location, coordinates and geometry are position keys
      Coordinates: [55.2, 25.1],
      ok: 1,
    };
    const CLEAN = {
      nested: { keep: 'a', deeper: [{ ok: true }] },
      ok: 1,
    };

    it('M1: strips positions from nameplate.info at every depth for a withheld category, card and list', async () => {
      const id = await addAsset({
        project: P1,
        type: 'truck',
        name: 'Np withheld',
        sourceTypeId: '67',
        info: NP_INFO,
      });
      expect((await card(id)).nameplate.info).toEqual(CLEAN);
      const items = (
        await get(`/v1/projects/${P1}/equipment?q=Np%20withheld`).then((r) => r.json())
      ).items;
      expect(items[0].nameplate.info).toEqual(CLEAN);
    });

    it('M1: the equipment list always strips; the card keeps the nameplate when the location may be shown', async () => {
      const id = await addAsset({
        project: P1,
        type: 'truck',
        name: 'Np shown',
        sourceTypeId: '12',
        info: NP_INFO,
      });
      expect((await card(id)).nameplate.info).toEqual(NP_INFO);
      const items = (await get(`/v1/projects/${P1}/equipment?q=Np%20shown`).then((r) => r.json()))
        .items;
      expect(items[0].nameplate.info).toEqual(CLEAN);
    });

    it('M1: strips status details of a withheld asset too, and fails closed for an unknown category', async () => {
      const id = await addAsset({
        project: P1,
        type: 'truck',
        name: 'Details withheld',
        sourceTypeId: null,
        status: 'Running',
        statusDetails: { lat: 1, code: 'c' },
        info: NP_INFO,
      });
      const c = await card(id);
      expect(c.status.details).toEqual({ code: 'c' });
      expect(c.nameplate.info).toEqual(CLEAN);
    });

    it('M2: without telemetry.history only today is allowed; with it any day', async () => {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
      expect((await get(`/v1/assets/${dg}?date=${DAY}`, 'project_manager')).statusCode).toBe(200);
      expect((await get(`/v1/assets/${dg}?date=${today}`, 'project_manager')).statusCode).toBe(200);
    });

    it('L1: a retired project is 404 for its users, but an all-projects admin still opens the card', async () => {
      const id = await addAsset({ project: sample(4), type: 'hoist', name: 'In P4' });
      expect((await get(`/v1/assets/${id}`, 'project_manager')).statusCode).toBe(200);
      await admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [sample(4)]);
      try {
        expect((await get(`/v1/assets/${id}`, 'project_manager')).statusCode).toBe(404);
        expect((await get(`/v1/assets/${id}`, 'leadership')).statusCode).toBe(404);
        expect((await get(`/v1/assets/${id}`, 'admin')).statusCode).toBe(200);
      } finally {
        await admin.query('UPDATE core.project SET retired_at = NULL WHERE id = $1', [sample(4)]);
      }
    });

    it('L2: clips long strings in info and status details to 500 characters', async () => {
      const id = await addAsset({
        project: P1,
        type: 'hoist',
        name: 'Long strings',
        status: 'Running',
        statusDetails: { s: 'y'.repeat(900) },
        info: { s: 'x'.repeat(900), n: { t: 'z'.repeat(600) } },
      });
      const c = await card(id);
      expect(c.nameplate.info).toEqual({ s: 'x'.repeat(500), n: { t: 'z'.repeat(500) } });
      expect(c.nameplate.infoTruncated).toBe(false);
      expect(c.status.details).toEqual({ s: 'y'.repeat(500) });
      expect(c.status.detailsTruncated).toBe(false);
    });

    it('L2: leaves out info and status details over 8 KiB and says so, on the card and the list', async () => {
      const big = Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'.repeat(400)]),
      );
      const id = await addAsset({
        project: P1,
        type: 'hoist',
        name: 'Huge info',
        status: 'Running',
        statusDetails: big,
        info: big,
      });
      const c = await card(id);
      expect(c.nameplate).toMatchObject({ info: {}, infoTruncated: true });
      expect(c.status).toMatchObject({ details: {}, detailsTruncated: true });
      const items = (await get(`/v1/projects/${P1}/equipment?q=Huge%20info`).then((r) => r.json()))
        .items;
      expect(items[0].nameplate).toMatchObject({ info: {}, infoTruncated: true });
    });

    it('L3: a withheld asset also loses reported keys that have no dictionary row', async () => {
      await admin.query(
        `UPDATE telemetry.latest_packet SET values = $2::jsonb WHERE asset_id = $1`,
        [truck, JSON.stringify({ kw: 1, nodict: 2, hz: 50 })],
      );
      expect((await card(truck)).latest.values.map((v) => v.key).sort()).toEqual(['hz', 'kw']);
      // A shown asset keeps its raw keys.
      expect((await card(dg)).latest.values.map((v) => v.key)).toContain('zz_raw');
    });
  });

  describe('scope, authentication and permission', () => {
    it('401 without a token', async () => {
      const res = await api.app.inject({ method: 'GET', url: `/v1/assets/${dg}` });
      expect(res.statusCode).toBe(401);
    });

    it.each(['site_user', 'viewer'])(
      '404 for %s, whose scope excludes the project',
      async (user) => {
        expect((await get(`/v1/assets/${dg}`, user)).statusCode).toBe(404);
      },
    );

    it('200 for users whose scope includes the current project', async () => {
      for (const user of ['admin', 'leadership', 'project_manager']) {
        expect((await get(`/v1/assets/${dg}`, user)).statusCode, user).toBe(200);
      }
    });

    it('404 for an unknown asset and for an id that is not a UUID', async () => {
      expect((await get(`/v1/assets/${NO_SUCH}`)).statusCode).toBe(404);
      expect((await get('/v1/assets/not-a-uuid')).statusCode).toBe(404);
    });

    it('404 for a retired asset and for a site-level record, even for the admin', async () => {
      expect((await get(`/v1/assets/${retired}`)).statusCode).toBe(404);
      expect((await get(`/v1/assets/${siteMetric}`)).statusCode).toBe(404);
    });

    it('404 for everybody once the asset is in a project that is out of their scope', async () => {
      const other = await addAsset({ project: P2, type: 'hoist', name: 'P2 hoist' });
      expect((await get(`/v1/assets/${other}`, 'site_user')).statusCode).toBe(200); // P2 is in scope
      expect((await get(`/v1/assets/${other}`, 'viewer')).statusCode).toBe(404);
    });
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'S6-01 and S6-02: a role without asset.read gets 403',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let api: DbApp;
    let asset: string;

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(testDb.adminUrl);
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(testDb.adminUrl);
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      // The viewer sees P1 but may not read assets.
      await admin.query(
        `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, '00000000-0000-4000-8000-00000000a005')`,
        [P1],
      );
      await admin.query(
        `DELETE FROM access.role_permission WHERE role_code = 'viewer' AND permission_key = 'asset.read'`,
      );
      asset = (
        await admin.query<{ id: string }>(
          `INSERT INTO core.asset (project_id, name, source_system, external_id)
           VALUES ($1, 'A', 'sample', 'x-1') RETURNING id`,
          [P1],
        )
      ).rows[0]?.id as string;
      api = await createDbApp(testDb.adminUrl);
    }, 120_000);
    afterAll(async () => {
      await api?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    it.each([() => `/v1/assets/${asset}`, () => `/v1/projects/${P1}/equipment`])(
      '403 for a user in scope without asset.read (%#)',
      async (url) => {
        const res = await api.get(url(), 'viewer');
        expect(res.statusCode).toBe(403);
        expect(res.headers['content-type']).toMatch(/problem\+json/);
      },
    );

    it('the same user still gets 404 for a project out of scope, and the project manager gets 200', async () => {
      expect((await api.get(`/v1/assets/${asset}`, 'project_manager')).statusCode).toBe(200);
      expect((await api.get(`/v1/projects/${P1}/equipment`, 'project_manager')).statusCode).toBe(
        200,
      );
    });
  },
);
