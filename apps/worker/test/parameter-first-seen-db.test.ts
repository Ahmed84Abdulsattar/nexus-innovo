import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  batch,
  fakeConnector,
  makeDbRig,
  makePoller,
  reading,
  seedFixtureCatalogue,
  type DbRig,
} from './poll-rig.js';

const DG = '43512'; // a DG Set in the legacy 22-asset fixture
const MIN = 60_000;

/** Q70: `asset_parameter.first_seen_at` and `last_seen_at` are the times of the readings, as the live poll writes them. */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'first and last time an asset reported a parameter (Q70)',
  { timeout: 60_000 },
  () => {
    let rig: DbRig;
    const base = Math.floor(Date.now() / 1000) * 1000;
    const at = (minutesAgo: number) => new Date(base - minutesAgo * MIN);
    const seen = async () =>
      Object.fromEntries(
        (
          await rig.admin.query<{ key: string; first_seen_at: Date; last_seen_at: Date }>(
            `SELECT p.key, ap.first_seen_at, ap.last_seen_at FROM telemetry.asset_parameter ap
               JOIN telemetry.parameter p ON p.id = ap.parameter_id`,
          )
        ).rows.map((r) => [r.key, [r.first_seen_at, r.last_seen_at]]),
      );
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
        'TRUNCATE telemetry.latest_packet, telemetry.packet, telemetry.asset_parameter, integration.sync_run',
      );
    });

    it('is the time of the first reading (nulls too), and newer readings and a restart never move it', async () => {
      const c = fakeConnector((call) => [
        batch([
          call === 1
            ? reading(DG, at(90), { zz_a: 1 }, ['zz_null'])
            : reading(DG, at(90 - 10 * call), { zz_a: call, zz_b: 1 }),
        ]),
      ]);
      const first = makePoller(rig.db, c, {}, { t: base });
      await run(first);
      expect(await seen()).toEqual({ zz_a: [at(90), at(90)], zz_null: [at(90), at(90)] });
      first.clock.t += MIN;
      await run(first);
      await run(makePoller(rig.db, c, {}, { t: base + 2 * MIN })); // a new process: empty caches
      expect(await seen()).toEqual({
        zz_a: [at(90), at(90)],
        zz_null: [at(90), at(90)],
        zz_b: [at(70), at(70)],
      });
    });

    it('an older late reading moves first_seen_at earlier and is not counted as a new pair', async () => {
      const r = makePoller(
        rig.db,
        fakeConnector(() => [batch([reading(DG, at(5), { zz_a: 1 })])]),
        {},
        { t: base },
      );
      await run(r);
      const { active } = await r.store.loadAssets();
      const range = await r.store.loadPartitionRange();
      const late = async (minutesAgo: number) =>
        r.store.writeBatch(
          [{ asset: active.get(DG)!, reading: reading(DG, at(minutesAgo), { zz_a: 2 }) }],
          range,
        );
      expect((await late(40)).newAssetParameters).toBe(0);
      expect(await seen()).toEqual({ zz_a: [at(40), at(5)] });
      await late(20); // older than the newest, newer than the first: nothing moves
      expect(await seen()).toEqual({ zz_a: [at(40), at(5)] });
    });

    it('the daily refresh stores the newest reading time, not the time of the refresh', async () => {
      const c = fakeConnector((call) => [
        batch([reading(DG, at(60 - call), call === 3 ? { zz_b: 1 } : { zz_a: call })]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      r.clock.t += MIN;
      await run(r);
      r.clock.t = base + 25 * 60 * MIN;
      await run(r); // zz_a was last reported by the second poll
      expect(await seen()).toEqual({ zz_a: [at(59), at(58)], zz_b: [at(57), at(57)] });
    });

    it('a worker that restarts more often than daily refreshes what is a day behind, and only that', async () => {
      const DAY = 24 * 60;
      const c = fakeConnector((call) =>
        call === 1
          ? [batch([reading(DG, at(5), { zz_a: 1 })])]
          : [batch([reading(DG, at(5 - DAY - call), { zz_a: 1, zz_b: 1 })])],
      );
      await run(makePoller(rig.db, c, {}, { t: base }));
      // The next process starts a day later. Its own daily refresh would be another day away.
      await run(makePoller(rig.db, c, {}, { t: base + (DAY + 10) * MIN }));
      const second = at(5 - DAY - 2);
      expect(await seen()).toEqual({ zz_a: [at(5), second], zz_b: [second, second] });
      // And once more: nothing is a day behind, so nothing is written.
      await run(makePoller(rig.db, c, {}, { t: base + (DAY + 11) * MIN }));
      expect(await seen()).toEqual({ zz_a: [at(5), second], zz_b: [second, second] });
    });
  },
);
