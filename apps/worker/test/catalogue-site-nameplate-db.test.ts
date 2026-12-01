import {
  runCatalogueSync,
  type AssetPatch,
  type NewAssetRow,
  type SourceConnector,
} from '@nexus/connectors-core';
import { createDatomsConnector } from '@nexus/connectors-datoms';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';
import { makeDbRig, type DbRig } from './poll-rig.js';

/**
 * Q67 (ADR 0014) on a real PostgreSQL as nexus_worker: the catalogue sync stores each asset's own DATOMS site
 * (`core.asset.source_site_id`, `source_site_name`) and fills the typed nameplate columns (`make`, `model`,
 * `serial_no`, `rated_kva`, `capacity`) from the recorded Asset Lists, through the real connector and mapping.
 */
interface Row {
  external_id: string;
  source_site_id: string | null;
  source_site_name: string | null;
  make: string | null;
  model: string | null;
  serial_no: string | null;
  rated_kva: string | null;
  capacity: string | null;
  project_id: string | null;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'catalogue sync: asset site and typed nameplate on PostgreSQL (Q67)',
  { timeout: 120_000 },
  () => {
    let rig: DbRig;
    let clock = 0;

    const connectorFor = (assetList: string): SourceConnector =>
      createDatomsConnector({
        env: { DATOMS_LIVE: 'false' },
        maxShare: 0.1,
        maxShareCeiling: 0.1,
        fixtures: { assetList },
      }).connector;
    /** The 2026-10-22 recording: 74 assets, 11 of them on site 1270 GHAFWOODS. */
    const RECORDED = 'assets-list-page1.json';
    /** The 2026-10-12 recording: 22 of the same assets, with no site fields at all. */
    const LEGACY = 'assets-list-legacy-22.json';

    /** Every insert and update the sync hands to the repository (markSeen's last_seen_at aside). */
    let written: { inserts: NewAssetRow[]; patches: AssetPatch[] };
    class SpyRepository extends KyselyCatalogueRepository {
      override async insertAssets(sys: string, rows: NewAssetRow[]): Promise<void> {
        written.inserts.push(...rows);
        return super.insertAssets(sys, rows);
      }
      override async updateAssets(patches: AssetPatch[]): Promise<void> {
        written.patches.push(...patches);
        return super.updateAssets(patches);
      }
    }
    const sync = async (assetList: string) => {
      clock += 3_600_000;
      let tick = 0;
      written = { inserts: [], patches: [] };
      return runCatalogueSync({
        connector: connectorFor(assetList),
        repo: new SpyRepository(rig.db),
        settings: (await loadCatalogueSettings(rig.db)).retire,
        now: () => new Date(clock + 1_000 * tick++),
      });
    };
    const rows = async (): Promise<Map<string, Row>> =>
      new Map(
        (
          await rig.admin.query<Row>(
            `SELECT external_id, source_site_id, source_site_name, make, model, serial_no,
                    rated_kva::text AS rated_kva, capacity, project_id
               FROM core.asset WHERE source_system = 'datoms'`,
          )
        ).rows.map((r) => [r.external_id, r]),
      );

    beforeAll(async () => {
      rig = await makeDbRig();
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      clock = Date.parse('2026-11-30T06:00:00Z');
      await rig.admin.query(
        'TRUNCATE core.asset, integration.sync_run, integration.link_todo RESTART IDENTITY CASCADE',
      );
    });

    it('stores the site exactly as reported: 11 assets on 1270 GHAFWOODS, the rest null', async () => {
      const { details } = await sync(RECORDED);
      expect(details).toMatchObject({ seen: 74, inserted: 74, complete: true });
      const all = await rows();
      expect(all.size).toBe(74);
      const onSite = [...all.values()].filter((r) => r.source_site_id !== null);
      expect(onSite).toHaveLength(11);
      for (const r of onSite) {
        expect(r).toMatchObject({ source_site_id: '1270', source_site_name: 'GHAFWOODS' });
      }
      for (const r of all.values()) {
        if (r.source_site_id === null) expect(r.source_site_name).toBeNull();
      }
      // Display only: the reported site never places an asset (the site is not linked to a project here).
      expect(onSite.every((r) => r.project_id === null)).toBe(true);
    });

    it('fills the typed nameplate columns from asset_info, numbers only when reported, never 0 for missing', async () => {
      await sync(RECORDED);
      const all = await rows();
      expect(all.get('42485')).toMatchObject({
        make: 'cummins',
        model: null,
        serial_no: null,
        rated_kva: '650',
        capacity: '20000',
      });
      expect(all.get('43510')).toMatchObject({
        make: null,
        serial_no: 'SGCC3020',
        rated_kva: '1000',
        capacity: '0', // DATOMS reports 0: kept as reported
      });
      // Solar Inverter: system_capacity_kwp is not the capacity column.
      expect(all.get('43514')).toMatchObject({
        serial_no: 'ABCD',
        rated_kva: null,
        capacity: null,
      });
      // Fuel Tank: capacity, and no kva key.
      expect(all.get('43644')).toMatchObject({ rated_kva: null, capacity: '20000' });
      const rated = [...all.values()].filter((r) => r.rated_kva !== null);
      expect(rated).toHaveLength(8);
      // Tower cranes and construction equipment report every key as null.
      expect(all.get('46568')).toMatchObject({
        make: null,
        model: null,
        serial_no: null,
        rated_kva: null,
        capacity: null,
      });
    });

    it('is idempotent: the same walk again writes no row (L3: numbers read back from numeric compare equal)', async () => {
      await sync(RECORDED);
      expect(written.inserts).toHaveLength(74);
      const before = await rows();
      const { details } = await sync(RECORDED);
      expect(details).toMatchObject({ updated: 0, unchanged: 74, inserted: 0 });
      expect(written).toEqual({ inserts: [], patches: [] });
      expect(await rows()).toEqual(before);
      // And once more on the older list, which has the same nameplates: only the site fields change.
      await sync(LEGACY);
      expect(
        written.patches.every((p) => Object.keys(p).sort().join() === 'externalId,id,reportedSite'),
      ).toBe(true);
    });

    it('clears the site to null when DATOMS stops sending it, and fills it again when it comes back', async () => {
      await sync(RECORDED);
      expect((await rows()).get('43512')).toMatchObject({
        source_site_id: '1270',
        source_site_name: 'GHAFWOODS',
      });
      // The older list has no site fields: all 11 assets of site 1270 are in it, and each is cleared.
      const legacy = await sync(LEGACY);
      expect(legacy.details.updated).toBe(11);
      const cleared = await rows();
      expect(cleared.get('43512')).toMatchObject({ source_site_id: null, source_site_name: null });
      // The nameplate of the same assets is unchanged (both recordings carry the same asset_info).
      expect(cleared.get('43512')).toMatchObject({ serial_no: 'SGKP3062', rated_kva: '650' });
      await sync(RECORDED);
      expect((await rows()).get('43512')).toMatchObject({
        source_site_id: '1270',
        source_site_name: 'GHAFWOODS',
      });
    });

    it('a nameplate value that changes or disappears is followed; the numeric column is never set to 0', async () => {
      await sync(RECORDED);
      // An earlier write left values that DATOMS does not report: the next walk puts back exactly what it sends.
      await rig.admin.query(
        `UPDATE core.asset SET rated_kva = 999, make = 'old', capacity = '5' WHERE external_id IN ('42485', '46568')`,
      );
      const { details } = await sync(RECORDED);
      expect(details.updated).toBe(2);
      const all = await rows();
      expect(all.get('42485')).toMatchObject({
        make: 'cummins',
        rated_kva: '650',
        capacity: '20000',
      });
      expect(all.get('46568')).toMatchObject({ make: null, rated_kva: null, capacity: null });
    });
  },
);
