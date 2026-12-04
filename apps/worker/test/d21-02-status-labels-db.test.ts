import { createDatomsConnector } from '@nexus/connectors-datoms';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadAssetListSeconds } from '../src/poll/poll-settings.js';
import { runAssetStateSync } from '../src/state/asset-state.js';
import { makeDbRig, scalar, seedFixtureCatalogue, type DbRig } from './poll-rig.js';

/**
 * D21-02: the fixture Asset List (synthetic status values from the 21 Oct 2026 reference) through the real
 * asset-state path. The five documented labels are mapped by DATA (migration 0014), so none becomes a linking
 * to-do, and each is stored exactly as reported.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'D21-02 status labels on PostgreSQL',
  { timeout: 120_000 },
  () => {
    let rig: DbRig;

    beforeAll(async () => {
      rig = await makeDbRig();
      await seedFixtureCatalogue(rig.db);
    });
    afterAll(async () => {
      await rig?.close();
    });

    it('the setting says 60 s', async () => {
      expect(await loadAssetListSeconds(rig.db)).toBe(60);
    });

    it('stores every fixture status as reported, with a colour bucket for each and no to-do', async () => {
      const { connector } = createDatomsConnector({
        env: { DATOMS_LIVE: 'false' },
        maxShare: 0.1,
        maxShareCeiling: 0.1,
      });
      const r = await runAssetStateSync({ db: rig.db, connector, mode: 'fixtures' });
      expect(r.details).toMatchObject({
        seen: 22,
        complete: true,
        statusChanged: 22,
        newStatusLabels: 0,
      });
      expect(
        Number(
          await scalar<string>(
            rig.admin,
            `SELECT count(*) FROM integration.link_todo WHERE entity_type = 'status_value'`,
          ),
        ),
      ).toBe(0);
      const rows = await rig.admin.query<{ label: string; bucket: string | null; n: number }>(
        `SELECT s.source_value AS label, m.display_status AS bucket, count(*)::int AS n
           FROM telemetry.asset_status_current s
           JOIN core.asset a ON a.id = s.asset_id
           LEFT JOIN telemetry.status_map m ON m.source_system = a.source_system AND m.source_value = s.source_value
          GROUP BY 1, 2 ORDER BY 1`,
      );
      expect(rows.rows).toEqual([
        { label: 'connected', bucket: 'running', n: 12 },
        { label: 'disconnected', bucket: 'unknown', n: 2 },
        { label: 'offline', bucket: 'off', n: 3 },
        { label: 'running', bucket: 'running', n: 3 },
        { label: 'stopped', bucket: 'idle', n: 2 },
      ]);
      // A second walk of the same list writes nothing (on change only).
      const again = await runAssetStateSync({ db: rig.db, connector, mode: 'fixtures' });
      expect(again.details).toMatchObject({ statusChanged: 0, newStatusLabels: 0 });
    });
  },
);
