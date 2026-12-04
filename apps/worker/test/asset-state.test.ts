import type { SourceAsset, SourceCatalogue } from '@nexus/connectors-core';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { syncRunDetailsSchema } from '@nexus/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runAssetStateSync } from '../src/state/asset-state.js';
import { lastRun, makeDbRig, scalar, seedFixtureCatalogue, type DbRig } from './poll-rig.js';

const DG = '43512';
const AC = '42426';
const FUEL = '43644';

/**
 * Status and location from the asset list (decided by Ahmed, ADR 0013): written on change only,
 * exactly as DATOMS reports them, on a real PostgreSQL as nexus_worker.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'asset state sync on PostgreSQL',
  { timeout: 120_000 },
  () => {
    let rig: DbRig;
    let clock: number;

    const walk = (assets: SourceAsset[], complete = true): SourceCatalogue => ({
      assets,
      total: assets.length,
      complete,
    });
    const sync = (assets: SourceAsset[], complete = true) => {
      clock += 300_000;
      return runAssetStateSync({
        db: rig.db,
        connector: {
          sourceSystem: 'datoms',
          // A category id that is not withheld (Q55); without one the position is not stored (fail closed).
          listAssets: () =>
            Promise.resolve(
              walk(
                assets.map((a) => ({ sourceTypeId: '18', ...a })),
                complete,
              ),
            ),
        },
        mode: 'fixtures',
        now: () => new Date(clock),
      });
    };
    const count = (table: string, where = 'true') =>
      scalar<string>(rig.admin, `SELECT count(*) FROM ${table} WHERE ${where}`).then(Number);

    beforeAll(async () => {
      rig = await makeDbRig();
      await seedFixtureCatalogue(rig.db);
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      clock = Date.now() - 3_600_000;
      await rig.admin.query(
        `TRUNCATE telemetry.asset_status_current, telemetry.asset_status_history,
       telemetry.asset_location_current, telemetry.asset_location_history, integration.sync_run, integration.link_todo`,
      );
    });

    it('writes status and location the first time, exactly as reported', async () => {
      const r = await sync([
        { externalId: DG, sourceStatus: 'running', location: { lat: 25.077, lon: 55.31 } },
        { externalId: AC, sourceStatus: 'Some Odd  Label', location: null },
        { externalId: FUEL, sourceStatus: null, location: null },
      ]);
      expect(r.details).toMatchObject({
        seen: 3,
        statusChanged: 2,
        locationChanged: 1,
        unknown: 0,
        complete: true,
      });
      const st = await rig.admin.query(
        `SELECT a.external_id, s.source_value FROM telemetry.asset_status_current s JOIN core.asset a ON a.id = s.asset_id ORDER BY 1`,
      );
      expect(st.rows).toEqual([
        { external_id: AC, source_value: 'Some Odd  Label' }, // not trimmed, translated or defaulted
        { external_id: DG, source_value: 'running' },
      ]);
      expect(await count('telemetry.asset_status_history', 'ended_at IS NULL')).toBe(2);
      const loc = await rig.admin.query(
        `SELECT latitude::float8 AS lat, longitude::float8 AS lon FROM telemetry.asset_location_current`,
      );
      expect(loc.rows).toEqual([{ lat: 25.077, lon: 55.31 }]);
      expect(await count('telemetry.asset_location_history')).toBe(1);
      // Null status or location writes nothing (never 0, never a guess).
      expect(
        await count(
          'telemetry.asset_status_current',
          `asset_id = (SELECT id FROM core.asset WHERE external_id = '${FUEL}')`,
        ),
      ).toBe(0);
      const run = await lastRun(rig.admin, 'asset_state');
      expect(syncRunDetailsSchema.parse(run.details).job).toBe('asset_state');
    });

    it('writes on change only: an unchanged poll touches no row (xmin and observed_at stay)', async () => {
      const assets: SourceAsset[] = [
        { externalId: DG, sourceStatus: 'running', location: { lat: 25.077, lon: 55.31 } },
      ];
      await sync(assets);
      const snap = () =>
        scalar(
          rig.admin,
          `SELECT (SELECT xmin::text FROM telemetry.asset_status_current) || '/' || (SELECT xmin::text FROM telemetry.asset_location_current) || '/' || (SELECT observed_at::text FROM telemetry.asset_status_current)`,
        );
      const before = await snap();
      const again = await sync(assets);
      expect(again.details).toMatchObject({ statusChanged: 0, locationChanged: 0 });
      expect(await snap()).toBe(before);
      expect(await count('telemetry.asset_status_history')).toBe(1);
      expect(await count('telemetry.asset_location_history')).toBe(1);
    });

    it('a status change closes the open history row, opens a new one and moves observed_at', async () => {
      await sync([{ externalId: DG, sourceStatus: 'running' }]);
      await sync([{ externalId: DG, sourceStatus: 'stopped' }]);
      const h = await rig.admin.query<{ source_value: string; open: boolean }>(
        `SELECT source_value, ended_at IS NULL AS open FROM telemetry.asset_status_history ORDER BY started_at`,
      );
      expect(h.rows).toEqual([
        { source_value: 'running', open: false },
        { source_value: 'stopped', open: true },
      ]);
      const cur = await rig.admin.query<{ source_value: string; observed_at: Date; since: Date }>(
        `SELECT source_value, observed_at, since FROM telemetry.asset_status_current`,
      );
      expect(cur.rows[0]!.source_value).toBe('stopped');
      expect(cur.rows[0]!.observed_at.getTime()).toBe(clock); // the time Nexus read the list
      expect(cur.rows[0]!.since.getTime()).toBe(clock);
    });

    it('a moved position writes the current row and one history row; a sub-6-decimal wobble does not', async () => {
      await sync([{ externalId: DG, location: { lat: 25.077, lon: 55.31 } }]);
      await sync([{ externalId: DG, location: { lat: 25.0770000004, lon: 55.31 } }]);
      expect(await count('telemetry.asset_location_history')).toBe(1);
      await sync([{ externalId: DG, location: { lat: 25.08, lon: 55.31 } }]);
      expect(await count('telemetry.asset_location_history')).toBe(2);
      expect(
        await scalar<number>(
          rig.admin,
          `SELECT latitude::float8 FROM telemetry.asset_location_current`,
        ),
      ).toBe(25.08);
    });

    it('a value that DATOMS leaves out never clears what is stored', async () => {
      await sync([
        { externalId: DG, sourceStatus: 'running', location: { lat: 25.077, lon: 55.31 } },
      ]);
      const r = await sync([{ externalId: DG, sourceStatus: null, location: null }]);
      expect(r.details).toMatchObject({ statusChanged: 0, locationChanged: 0 });
      expect(await count('telemetry.asset_status_current')).toBe(1);
      expect(await count('telemetry.asset_location_current')).toBe(1);
    });

    it('a new status label gets one status_value to-do; labels in status_map do not; never reopened', async () => {
      await rig.admin.query(
        `INSERT INTO telemetry.status_map (source_system, source_value, display_status) VALUES ('datoms', 'mapped-label', 'running') ON CONFLICT DO NOTHING`,
      );
      const a = await sync([
        { externalId: DG, sourceStatus: 'brand-new' },
        { externalId: AC, sourceStatus: 'mapped-label' },
      ]);
      expect(a.details.newStatusLabels).toBe(1);
      const todos = await rig.admin.query(
        `SELECT entity_type, external_id, status FROM integration.link_todo`,
      );
      expect(todos.rows).toEqual([
        { entity_type: 'status_value', external_id: 'brand-new', status: 'open' },
      ]);
      await rig.admin.query(`UPDATE integration.link_todo SET status = 'ignored'`);
      const b = await sync([{ externalId: DG, sourceStatus: 'brand-new' }]);
      expect(b.details.newStatusLabels).toBe(0);
      expect(await count('integration.link_todo', `status = 'open'`)).toBe(0);
    });

    it('ids the catalogue does not know are counted and skipped; retired assets are not touched', async () => {
      await rig.admin.query(`UPDATE core.asset SET retired_at = now() WHERE external_id = $1`, [
        AC,
      ]);
      const r = await sync([
        { externalId: '888888', sourceStatus: 'running' },
        { externalId: AC, sourceStatus: 'running' },
        { externalId: DG, sourceStatus: 'running' },
      ]);
      await rig.admin.query(`UPDATE core.asset SET retired_at = NULL WHERE external_id = $1`, [AC]);
      expect(r.details).toMatchObject({ unknown: 2, statusChanged: 1 });
      expect(await count('core.asset', `external_id = '888888'`)).toBe(0);
    });

    it('an incomplete walk is recorded as partial but still writes what it saw', async () => {
      const r = await sync([{ externalId: DG, sourceStatus: 'running' }], false);
      expect(r.status).toBe('partial');
      expect(await count('telemetry.asset_status_current')).toBe(1);
    });

    it('a vehicle position never reaches the database (the mapping gives null; Q55)', async () => {
      // The connector hands over `location: null` for Car, Bus and Truck; the sync stores nothing for null.
      await sync([{ externalId: DG, sourceStatus: 'running', location: null }]);
      expect(await count('telemetry.asset_location_current')).toBe(0);
      expect(await count('telemetry.asset_location_history')).toBe(0);
    });

    it('Q71: only a reviewed, not withheld category stores its position; an unreviewed or unknown one does not', async () => {
      const at = { lat: 25.1, lon: 55.1 };
      await sync([
        { externalId: DG, location: at }, // 18: reviewed (the seed of migration 0013)
        { externalId: AC, sourceTypeId: '999', location: at }, // nobody has reviewed 999
        { externalId: FUEL, sourceTypeId: '67', location: at }, // Car: withheld
      ]);
      const stored = await rig.admin.query<{ external_id: string }>(
        `SELECT a.external_id FROM telemetry.asset_location_current l JOIN core.asset a ON a.id = l.asset_id`,
      );
      expect(stored.rows).toEqual([{ external_id: DG }]);
    });

    it('Q71: an unreadable reviewed list stores no position, reports it and does not stop the job', async () => {
      const saved = await rig.admin.query<{ value: unknown }>(
        `SELECT value FROM core.setting WHERE key = 'privacy.location_reviewed_category_ids'`,
      );
      await rig.admin.query(
        `UPDATE core.setting SET value = '"all"' WHERE key = 'privacy.location_reviewed_category_ids'`,
      );
      try {
        const invalid: string[] = [];
        clock += 300_000;
        const r = await runAssetStateSync({
          db: rig.db,
          connector: {
            sourceSystem: 'datoms',
            listAssets: () =>
              Promise.resolve(
                walk([
                  {
                    externalId: DG,
                    sourceTypeId: '18',
                    sourceStatus: 'running',
                    location: { lat: 25.1, lon: 55.1 },
                  },
                ]),
              ),
          },
          mode: 'fixtures',
          now: () => new Date(clock),
          onSettingInvalid: (s) => invalid.push(s),
        });
        expect(invalid).toEqual(['privacy.location_reviewed_category_ids']);
        expect(r.details).toMatchObject({ statusChanged: 1, locationChanged: 0 });
        expect(await count('telemetry.asset_location_current')).toBe(0);
      } finally {
        await rig.admin.query(
          `UPDATE core.setting SET value = $1::jsonb WHERE key = 'privacy.location_reviewed_category_ids'`,
          [JSON.stringify(saved.rows[0]?.value)],
        );
      }
    });
  },
);
