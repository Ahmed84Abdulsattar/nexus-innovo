import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { cpus, freemem, loadavg } from 'node:os';
import process from 'node:process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRig, type Rig } from './qa-d21-06j-fixture.js';

/**
 * Times of `GET /v1/admin/source-sites` with many sites (D21-06j, Q300). A measurement, so it runs only when asked:
 * `NEXUS_MEASURE=1 TEST_DATABASE_ADMIN_URL=... pnpm --filter @nexus/api exec vitest run test/qa-d21-06j-measure-db.test.ts`
 * 20,000 assets, 90 days of run history (one catalogue run an hour, one poll a minute). It prints p50, p95 and the
 * largest time per request, with how busy the machine was, and fails over 300 ms (docs/02 N-04) at p95.
 */
const ROUNDS = 100;
const TARGET_MS = 300;

/** The share of the processor in use, over the whole machine, since the last call. */
function cpuMeter() {
  const read = () =>
    cpus().reduce(
      (sum, { times }) => {
        const all = times.user + times.nice + times.sys + times.idle + times.irq;
        return { idle: sum.idle + times.idle, all: sum.all + all };
      },
      { idle: 0, all: 0 },
    );
  let last = read();
  return () => {
    const now = read();
    const busy = 1 - (now.idle - last.idle) / Math.max(1, now.all - last.all);
    last = now;
    return Math.round(busy * 100);
  };
}

describe.skipIf(testDatabaseAdminUrl === undefined || process.env['NEXUS_MEASURE'] !== '1')(
  'D21-06j: how long the site list takes',
  { timeout: 900_000 },
  () => {
    let rig: Rig;
    beforeAll(async () => {
      rig = await createRig({
        config: { RATE_LIMIT_USER_PER_MINUTE: '100000', RATE_LIMIT_IP_PER_MINUTE: '100000' },
      });
      await rig.reset();
      const details = (listed: number) =>
        JSON.stringify({
          job: 'catalogue_sync',
          sites: { state: 'read', listed, total: listed, complete: true },
          warnings: [],
        });
      await rig.q(
        `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status, details)
         SELECT 'datoms', 'catalogue_sync', now() - n * interval '1 hour', now() - n * interval '1 hour', 'ok', $1::jsonb
           FROM generate_series(0, 2159) n`,
        details(450),
      );
      await rig.q(
        `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status)
         SELECT 'datoms', 'live_poll', now() - n * interval '1 minute', now() - n * interval '1 minute', 'ok'
           FROM generate_series(0, 129599) n`,
      );
      await rig.q(
        `INSERT INTO core.asset (source_system, external_id, name, kind, source_site_id)
         SELECT 'datoms', 'm-' || n, 'Asset ' || n, 'physical', 'M' || (n % 5000)
           FROM generate_series(1, 20000) n`,
      );
    }, 300_000);
    afterAll(() => rig?.close(), 180_000);

    it.each([500, 5_000])('%i sites', async (count) => {
      await rig.q(`DELETE FROM core.project_source WHERE external_id LIKE 'M%'`);
      await rig.q(`TRUNCATE core.source_site CASCADE`);
      // One in ten is missing, one in twenty retired, one in forty has no name.
      await rig.q(
        `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at, retired_at)
         SELECT 'datoms', 'M' || n, CASE WHEN n % 40 = 7 THEN NULL ELSE 'Site ' || md5(n::text) END,
                now() - interval '80 days',
                now() - CASE WHEN n % 10 = 3 THEN interval '5 days' ELSE interval '1 second' END,
                CASE WHEN n % 20 = 1 THEN now() - interval '3 days' END
           FROM generate_series(0, $1::int - 1) n`,
        count,
      );
      await rig.q(
        `WITH p AS (INSERT INTO core.project (name, state, state_origin)
                    SELECT 'M ' || $1::int || ' ' || n, 'unknown', 'admin' FROM generate_series(1, 500) n RETURNING id)
         INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         SELECT id, 'datoms', 'M' || (row_number() OVER () - 1), 'auto_name' FROM p`,
        count,
      );
      await rig.q(
        `ANALYZE core.source_site, core.project_source, core.project, core.asset, integration.sync_run`,
      );

      const missing = await rig.list('&status=missing');
      const all = await rig.list('&status=all');
      expect(all).toHaveLength(count);
      expect(missing).toEqual(all.filter((s) => s.retirable));
      expect(missing).toHaveLength(count / 10);

      const last = async (query: string) => {
        // A cursor near the end of the list.
        let cursor = '';
        for (;;) {
          const res = await rig.call('GET', `/admin/source-sites?limit=100${query}${cursor}`);
          const next = res.json<{ nextCursor: string | null }>().nextCursor;
          if (!next) return cursor;
          cursor = `&cursor=${encodeURIComponent(next)}`;
        }
      };
      const queries: Record<string, string> = {
        'active, 25': '?limit=25',
        'active, 500': '?limit=500',
        'all, last page': `?limit=25&status=all${await last('&status=all')}`,
        'missing, 25': '?limit=25&status=missing',
        'missing, last page': `?limit=25&status=missing${await last('&status=missing')}`,
        'missing, q and linked': '?limit=25&status=missing&linked=true&q=site',
      };
      const meter = cpuMeter();
      const result: Record<string, object> = {};
      for (const [name, query] of Object.entries(queries)) {
        const times: number[] = [];
        for (let n = 0; n < ROUNDS; n += 1) {
          const start = performance.now();
          const res = await rig.call('GET', `/admin/source-sites${query}`);
          times.push(performance.now() - start);
          expect(res.statusCode, res.body).toBe(200);
        }
        times.sort((a, b) => a - b);
        const at = (share: number) => Math.round(times[Math.ceil(share * ROUNDS) - 1]! * 10) / 10;
        result[name] = { p50: at(0.5), p95: at(0.95), max: at(1), cpuBusyPercent: meter() };
        expect(at(0.95), `${count} sites, ${name}`).toBeLessThan(TARGET_MS);
      }
      console.log(
        `${count} sites, free memory ${Math.round(freemem() / 2 ** 20)} MB`,
        loadavg()[0],
      );
      console.table(result);
    });
  },
);
