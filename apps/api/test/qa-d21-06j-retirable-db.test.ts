import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  assetOf,
  complete,
  createRig,
  forbidden,
  HOUR,
  incomplete,
  type Rig,
} from './qa-d21-06j-fixture.js';

/**
 * QA of D21-06j: `retirable` in the list, the answer of the POST, a model of the written rule (docs/07 section 6) and what
 * the worker itself calls due must agree, over generated histories that the real catalogue sync writes. The generator is
 * seeded, so a failure repeats; its message names the history.
 */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const MISSES_KEY = 'catalogue.retire_after_misses';
const IDS = ['S1', 'S2', 'S3', 'S4'];
const SYSTEMS = ['datoms', 'sample'] as const;
const HISTORIES = 60;

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-06j: retirable agrees with the POST',
  { timeout: 600_000 },
  () => {
    let rig: Rig;
    beforeAll(async () => {
      rig = await createRig({
        // The 60 histories make more calls in a minute than one person may, on a machine that is fast enough.
        config: { RATE_LIMIT_USER_PER_MINUTE: '100000', RATE_LIMIT_IP_PER_MINUTE: '100000' },
      });
    }, 180_000);
    afterAll(() => rig?.close(), 180_000);
    beforeEach(() => rig.reset());

    const setMisses = async (value: unknown) => {
      await rig.q(`DELETE FROM core.setting WHERE key = $1`, MISSES_KEY);
      if (value !== undefined) {
        await rig.q(
          `INSERT INTO core.setting (key, value) VALUES ($1, $2::jsonb)`,
          MISSES_KEY,
          JSON.stringify(value),
        );
      }
    };
    /** The rows of the list, and the POST for each: the answer must be what `retirable` said. */
    async function compare(label: string, expected: (system: string, id: string) => boolean) {
      const items = await rig.list('&status=all');
      // Q300: the filter `status=missing` is the same rule, in the same order.
      expect(await rig.list('&status=missing'), `${label}: status=missing`).toEqual(
        items.filter((item) => item.retirable),
      );
      const seen = { yes: 0, no: 0, retired: 0 };
      for (const item of items) {
        const where = `${label}: ${item.sourceSystem} ${item.externalId}`;
        const res = await rig.retire(item.id);
        if (item.retiredAt !== null) {
          seen.retired++;
          expect(item.retirable, where).toBe(false);
          expect(res.statusCode, where).toBe(200);
          expect(res.json(), where).toEqual(item);
          continue;
        }
        const want = expected(item.sourceSystem, item.externalId);
        expect(item.retirable, `${where} (list)`).toBe(want);
        expect(res.statusCode, `${where} (POST) ${res.body}`).toBe(want ? 200 : 409);
        if (want) {
          seen.yes++;
          expect(res.json(), where).toMatchObject({ retirable: false });
        } else {
          seen.no++;
          expect(res.json(), where).toMatchObject({ code: 'source_site_not_missing' });
        }
      }
      return seen;
    }

    it(`${HISTORIES} generated histories`, async () => {
      const total = { yes: 0, no: 0, retired: 0, workerDue: 0, stale: 0, invalid: 0 };
      for (let h = 1; h <= HISTORIES; h++) {
        const rand = random(h);
        const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
        await rig.reset();
        let misses: number = pick([1, 2, 2, 2, 3]);
        await setMisses(misses);
        // With a cap of 0 the worker retires nothing by itself, so every site that is due stays for the admin.
        const cap = pick([0, 1]);
        await rig.q(
          `UPDATE core.setting SET value = $1::jsonb WHERE key = 'catalogue.retire_max_sites_per_run'`,
          String(cap),
        );
        const steps = 5 + Math.floor(rand() * 5);
        // Each site leaves the source at some step (or never); before it, and rarely after it, the site is listed.
        const leaves = new Map(IDS.map((id) => [id, pick([2, 3, 4, 99])]));
        // Most histories end within the last hours; some ended more than a day ago. Never near the 24 hours themselves.
        const endedHoursAgo = pick([1, 1, 1, 3, 20, 26, 60]);
        const gaps = Array.from({ length: steps }, () => pick([0.25, 1, 1, 7]));
        let at = Date.now() - endedHoursAgo * HOUR - gaps.reduce((a, b) => a + b, 0) * HOUR;
        const counted: Record<string, number[]> = { datoms: [], sample: [] };
        const lastSeen = new Map<string, number>();
        const log: string[] = [`misses=${misses} cap=${cap}`];

        for (const [step, gap] of gaps.entries()) {
          at += gap * HOUR;
          if (rand() < 0.1) {
            misses = pick([1, 2, 3]);
            await setMisses(misses);
            log.push(`misses=${misses}`);
          }
          const system = rand() < 0.8 ? 'datoms' : 'sample';
          const ids = IDS.filter((id) => rand() < (step < leaves.get(id)! ? 0.85 : 0.1));
          const kind = pick([
            'complete',
            'complete',
            'complete',
            'complete',
            'empty',
            'incomplete',
            'forbidden',
            'assets_fail',
          ]);
          log.push(`${system}:${kind}[${kind === 'empty' ? '' : ids.join(',')}]@${gap}h`);
          const walk =
            kind === 'empty'
              ? complete()
              : kind === 'incomplete'
                ? incomplete(...ids)
                : kind === 'forbidden'
                  ? forbidden()
                  : complete(...ids);
          const options = { at: new Date(at), sourceSystem: system };
          if (kind === 'assets_fail') {
            await expect(
              rig.sync(walk, { ...options, assets: new Error('HTTP 500') }),
            ).rejects.toThrow();
          } else {
            const run = await rig.sync(walk, { ...options, assets: [assetOf(`${system}-a`)] });
            if (kind === 'complete' && ids.length > 0) {
              counted[system]!.push(at);
              // What the worker found due and did not retire is exactly what an admin may retire after that run.
              const due = run.warnings.flatMap((w) =>
                w.code === 'site_retire_blocked' ? [w.wouldRetire] : [],
              );
              if (Date.now() - at < 23 * HOUR) {
                const open = (await rig.list()).filter(
                  (i) => i.sourceSystem === system && i.retirable,
                );
                expect(open.length, `history ${h} ${log.join(' ')}`).toBe(due[0] ?? 0);
                total.workerDue += open.length;
              }
            }
          }
          if (kind !== 'empty' && kind !== 'forbidden') {
            for (const id of ids) lastSeen.set(`${system} ${id}`, at);
          }
        }

        const last = pick([0, 1, 2, 3, 4, 5, 6]);
        const bad = [0, -1, 1.5, '2', null, true, undefined];
        const invalid = rand() < 0.15;
        if (invalid) {
          await setMisses(bad[last]);
          log.push(`misses=${String(bad[last])}`);
          total.invalid++;
        }
        const stale = SYSTEMS.some((s) => {
          const newest = counted[s]!.at(-1);
          return newest !== undefined && Date.now() - newest > 24 * HOUR;
        });
        if (stale) total.stale++;
        const seen = await compare(`history ${h} ${log.join(' ')}`, (system, id) => {
          const runs = counted[system]!;
          const newest = runs.at(-1);
          if (invalid || newest === undefined || runs.length < misses) return false;
          if (Date.now() - newest > 24 * HOUR) return false;
          return lastSeen.get(`${system} ${id}`)! < runs[runs.length - misses]!;
        });
        total.yes += seen.yes;
        total.no += seen.no;
        total.retired += seen.retired;
      }
      // The generator must reach every case, or the test proves nothing.
      console.info('D21-06j histories', total);
      expect(total.yes).toBeGreaterThan(15);
      expect(total.no).toBeGreaterThan(50);
      expect(total.retired).toBeGreaterThan(3);
      expect(total.workerDue).toBeGreaterThan(5);
      expect(total.stale).toBeGreaterThan(5);
      expect(total.invalid).toBeGreaterThan(3);
    });

    it.each([0, -1, 1.5, '2', null, true, [], {}, undefined].map((value) => ({ value })))(
      'retire_after_misses = $value: the worker refuses to run and nothing is retirable',
      async ({ value }) => {
        const t = Date.now() - 5 * HOUR;
        await rig.sync(complete('S1'), { at: new Date(t) });
        await rig.sync(complete('S2'), { at: new Date(t + HOUR) });
        await rig.sync(complete('S2'), { at: new Date(t + 2 * HOUR) });
        await setMisses(value);
        await expect(rig.sync(complete('S2'), { at: new Date(t + 3 * HOUR) })).rejects.toThrow(
          /Invalid catalogue settings/,
        );
        expect(await compare(String(value), () => false)).toEqual({ yes: 0, no: 2, retired: 0 });
        await setMisses(2);
        expect(await compare('valid again', (_s, id) => id === 'S1')).toMatchObject({ yes: 1 });
      },
    );

    it('each source system has its own history', async () => {
      const t = Date.now() - 9 * HOUR;
      const on = (sourceSystem: string, hours: number) => ({
        sourceSystem,
        at: new Date(t + hours * HOUR),
      });
      await rig.sync(complete('S1', 'S2'), on('datoms', 0));
      await rig.sync(complete('S1', 'S2'), on('sample', 0));
      await rig.sync(complete('S2'), on('sample', 1));
      await rig.sync(complete('S2'), on('datoms', 2));
      // Three lists without S1 in all, but one of datoms and one of sample: no one's S1 is missing.
      await rig.sync(complete(), on('datoms', 3));
      expect(await compare('one each', () => false)).toMatchObject({ yes: 0, no: 4 });
      await rig.q(
        `UPDATE core.setting SET value = '0' WHERE key = 'catalogue.retire_max_sites_per_run'`,
      );
      await rig.sync(complete('S2'), on('sample', 4));
      expect(
        await compare('sample twice', (system, id) => system === 'sample' && id === 'S1'),
      ).toMatchObject({ yes: 1, no: 3 });
      expect(
        await rig.q(
          `SELECT source_system, external_id FROM core.source_site WHERE retired_at IS NOT NULL`,
        ),
      ).toEqual([{ source_system: 'sample', external_id: 'S1' }]);
    });
  },
);
