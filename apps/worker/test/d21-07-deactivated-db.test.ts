import { runCatalogueSync, type SourceAsset } from '@nexus/connectors-core';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';
import {
  batch,
  fakeConnector,
  makeDbRig,
  makePoller,
  reading,
  seedFixtureCatalogue,
  setSetting,
  type DbRig,
} from './poll-rig.js';

/**
 * D21-07 (Q80, Ahmed 2026-12-04): deactivated assets are kept (never retired for being deactivated) and the live poll
 * still covers what it should within budget. The lifecycle label stays display only (docs/06: using it for poll
 * scope would need an ADR): fleet mode is what DATOMS serves (active assets only, no credits for the deactivated
 * ones), and a deactivated asset Nexus asks for by id (a subset, or a type on its own interval) is served and
 * charged like any in-fleet row.
 */
const DG = '43512';
const AC = '42426';

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'D21-07 deactivated assets on PostgreSQL',
  { timeout: 180_000 },
  () => {
    let rig: DbRig;
    let base: number;
    const lifecycle = (externalId: string, label: string) =>
      rig.admin.query(`UPDATE core.asset SET source_lifecycle_status = $2 WHERE external_id = $1`, [
        externalId,
        label,
      ]);
    const run = (r: ReturnType<typeof makePoller>) => r.poller.run(new AbortController().signal);

    beforeAll(async () => {
      rig = await makeDbRig();
      await seedFixtureCatalogue(rig.db);
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      await rig.admin.query(
        'TRUNCATE telemetry.latest_packet, telemetry.packet, telemetry.asset_parameter, integration.sync_run RESTART IDENTITY',
      );
      await rig.admin.query(
        `UPDATE core.asset SET source_lifecycle_status = 'active', retired_at = NULL WHERE source_system = 'datoms'`,
      );
      await setSetting(rig.admin, 'poll.subset_external_ids', null);
      await rig.admin.query('UPDATE core.asset_type SET poll_interval_seconds = NULL');
      base = Date.now();
    });

    it('a deactivated asset stays known: the full poll is still fleet mode and F counts it, like DATOMS', async () => {
      await lifecycle(DG, 'inactive');
      const c = fakeConnector(() => [batch([])]);
      const fleetSizes: number[] = [];
      const r = makePoller(rig.db, c, { fleetSize: (n) => fleetSizes.push(n) }, { t: base });
      const res = await run(r);
      // The first page is estimated from the known assets (an over-estimate by the deactivated ones, never under).
      expect(c.scopes).toEqual([{ mode: 'fleet', expectedCount: 22 }]);
      expect(fleetSizes).toEqual([22]); // DATOMS's F counts active and deactivated assets too
      expect(res.details).toMatchObject({ requestMode: 'fleet', unknownIds: 0 });
    });

    it('a row that does come back for it (id mode, or reactivated before the next catalogue sync) is written', async () => {
      await lifecycle(DG, 'inactive');
      const c = fakeConnector(() => [batch([reading(DG, new Date(base - 10_000), { zz_a: 1 })])]);
      const res = await run(makePoller(rig.db, c, {}, { t: base }));
      expect(res.details).toMatchObject({ written: 1, unknownIds: 0, retiredSkipped: 0 });
    });

    it('an explicit subset asks for a deactivated id like any other (id mode serves it)', async () => {
      await lifecycle(DG, 'inactive');
      await setSetting(rig.admin, 'poll.subset_external_ids', [DG, AC]);
      const c = fakeConnector(() => [batch([])]);
      await run(makePoller(rig.db, c, {}, { t: base }));
      expect(c.scopes).toEqual([{ mode: 'ids', externalIds: [DG, AC] }]);
    });

    it('the catalogue keeps a deactivated asset over many complete walks and flips it back when reactivated', async () => {
      const ids = (
        await rig.admin.query<{ external_id: string }>(
          `SELECT external_id FROM core.asset WHERE source_system = 'datoms' ORDER BY external_id`,
        )
      ).rows.map((r) => r.external_id);
      let deactivated = true;
      const listing = (): SourceAsset[] =>
        ids.map((id) => ({
          externalId: id,
          lifecycleStatus: id === DG && deactivated ? 'inactive' : 'active',
        }));
      const sync = async () =>
        runCatalogueSync({
          connector: {
            sourceSystem: 'datoms',
            listAssets: () =>
              Promise.resolve({ assets: listing(), total: ids.length, complete: true }),
          },
          repo: new KyselyCatalogueRepository(rig.db),
          settings: (await loadCatalogueSettings(rig.db)).retire,
        });
      for (let n = 0; n < 3; n++) {
        expect((await sync()).details).toMatchObject({ complete: true, missed: 0, retired: 0 });
      }
      const row = async () =>
        (
          await rig.admin.query<{ lc: string; retired: boolean }>(
            `SELECT source_lifecycle_status AS lc, retired_at IS NOT NULL AS retired FROM core.asset WHERE external_id = $1`,
            [DG],
          )
        ).rows[0];
      expect(await row()).toEqual({ lc: 'inactive', retired: false });
      deactivated = false;
      await sync();
      expect(await row()).toEqual({ lc: 'active', retired: false });
    });
  },
);
