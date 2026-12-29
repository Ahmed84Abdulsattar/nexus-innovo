import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { zoneListSchema } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { setSiteLayoutFlag } from './helpers/site-layout-fixture.js';

/**
 * P2-51, the size acceptance of the zones read (P2-31 review N1): a tower with 2,000 rooms, each with an outline
 * of a real size, as the zone sync stores them (`source_system = 'bim'`, clean RFC 7946 geometry, 7 decimals).
 * 40 levels of 50 rooms. 50 other projects of the same size (100,000 more zones) sit in the same table.
 *
 * The rule of the task: if `GET …/zones?scope=all` is over 1 MB or over 200 ms at the 95th percentile, the web
 * must ask per level, and the frontend guide says so. So:
 *   - the read of ONE LEVEL (`scope=level&levelId=`) is the one the web uses, and it must be far inside both;
 *   - the read of the whole tower is measured and printed, and held to a ceiling, so a change is noticed.
 */
const RUNS = 100;
const LEVELS = 40;
const ROOMS_PER_LEVEL = 50;
const OTHER_PROJECTS = 50;
/** Points of a room's outline, the closing one included: a room with a few corners and a recess. */
const OUTLINE_POINTS = 9;
const P95_LIMIT_MS = 200;
const MAX_BYTES = 1_000_000;
/** One level is a fortieth of the tower. */
const MAX_LEVEL_BYTES = 50_000;
/** The whole tower: measured (839 kB and a p95 of 39 ms in CI on 2026-12-29), and never more than this. */
const MAX_ALL_BYTES = 1_500_000;
const ALL_P95_CEILING_MS = 600;

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  `zones read at ${LEVELS * ROOMS_PER_LEVEL} rooms with outlines (P2-51)`,
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let t: DbApp;
    let target: string;
    let level: string;
    const report: string[] = [];

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await setSiteLayoutFlag(admin, true);
      await admin.query(
        `INSERT INTO core.project (name)
         SELECT 'P2-51 perf project ' || lpad(n::text, 3, '0') FROM generate_series(0, $1::int) n`,
        [OTHER_PROJECTS],
      );
      await admin.query(
        `INSERT INTO core.building (project_id, name, source_system, external_id)
         SELECT p.id, 'Tower', 'bim', 'perf-file-' || p.id FROM core.project p
          WHERE p.name LIKE 'P2-51 perf project %'`,
      );
      await admin.query(
        `INSERT INTO core.level (building_id, name, sort_order, source_system, external_id, model_level_guid)
         SELECT b.id, 'L' || lpad(l::text, 2, '0'), l, 'bim', b.external_id || ':guid-' || l, 'guid-' || l
           FROM core.building b CROSS JOIN generate_series(1, $1::int) l
          WHERE b.external_id LIKE 'perf-file-%'
          ORDER BY b.project_id, l`,
        [LEVELS],
      );
      // As the zone sync writes them: the rooms of one model together, a closed ring of 7-decimal positions.
      await admin.query(
        `INSERT INTO core.zone (project_id, level_id, name, kind, boundary, bim_ref, source_system, external_id)
         SELECT b.project_id, l.id, 'Room ' || l.sort_order || '.' || lpad(r::text, 2, '0'), 'Room',
                jsonb_build_object('type', 'Polygon', 'coordinates', jsonb_build_array((
                  SELECT jsonb_agg(jsonb_build_array(
                           round((55.2 + r * 0.0001 + 0.00004 * cos(2 * pi() * (i % ($2::int - 1)) / ($2::int - 1)))::numeric, 7),
                           round((25.0 + l.sort_order * 0.0001 + 0.00004 * sin(2 * pi() * (i % ($2::int - 1)) / ($2::int - 1)))::numeric, 7))
                         ORDER BY i)
                    FROM generate_series(0, $2::int - 1) i))),
                jsonb_build_object('modelId', b.id, 'roomId', 'room-' || l.sort_order || '-' || r,
                                   'number', l.sort_order || '.' || lpad(r::text, 2, '0')),
                'bim', b.external_id || ':room-' || l.sort_order || '-' || r
           FROM core.building b
           JOIN core.level l ON l.building_id = b.id
          CROSS JOIN generate_series(1, $1::int) r
          WHERE b.external_id LIKE 'perf-file-%'
          ORDER BY b.project_id, l.sort_order, r`,
        [ROOMS_PER_LEVEL, OUTLINE_POINTS],
      );
      await admin.query('ANALYZE');
      target = (
        await admin.query<{ id: string }>(
          `SELECT id FROM core.project WHERE name = 'P2-51 perf project 025'`,
        )
      ).rows[0]!.id;
      level = (
        await admin.query<{ id: string }>(
          `SELECT l.id FROM core.level l JOIN core.building b ON b.id = l.building_id
            WHERE b.project_id = $1 AND l.sort_order = 20`,
          [target],
        )
      ).rows[0]!.id;
      t = await createDbApp(testDb.adminUrl, {
        // The per-user and per-address limiters are not under test here.
        RATE_LIMIT_USER_PER_MINUTE: '100000',
        RATE_LIMIT_IP_PER_MINUTE: '100000',
      });
    }, 180_000);

    afterAll(async () => {
      console.log(
        `\nP2-51 zones timings (ms, ${RUNS} runs each, local PostgreSQL):\n${report.join('\n')}`,
      );
      await t?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    const measure = async (
      query: string,
      label: string,
    ): Promise<{ p95Ms: number; bytes: number }> => {
      const url = `/v1/projects/${target}/zones${query}`;
      let bytes = 0;
      for (let i = 0; i < 5; i++) await t.get(url); // warm up
      const samples: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const start = performance.now();
        const res = await t.get(url);
        samples.push(performance.now() - start);
        expect(res.statusCode).toBe(200);
        bytes = Buffer.byteLength(res.body);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      report.push(
        `  ${label.padEnd(28)} p50 ${sorted[RUNS / 2]?.toFixed(1)}  p95 ${p95(samples).toFixed(1)}  max ${sorted[RUNS - 1]?.toFixed(1)}  answer ${bytes} bytes`,
      );
      return { p95Ms: p95(samples), bytes };
    };

    it('the tower has the size the test names', async () => {
      const all = zoneListSchema.parse((await t.get(`/v1/projects/${target}/zones`)).json()).items;
      expect(all).toHaveLength(LEVELS * ROOMS_PER_LEVEL);
      expect(
        all.every((z) => z.boundary !== null && z.levelId !== null && z.buildingId !== null),
      ).toBe(true);
      const one = zoneListSchema.parse(
        (await t.get(`/v1/projects/${target}/zones?scope=level&levelId=${level}`)).json(),
      ).items;
      expect(one).toHaveLength(ROOMS_PER_LEVEL);
      expect(one.every((z) => z.levelId === level)).toBe(true);
    });

    it(`one level (what the web asks): under ${MAX_LEVEL_BYTES} bytes and ${P95_LIMIT_MS} ms at the 95th percentile`, async () => {
      const { p95Ms, bytes } = await measure(`?scope=level&levelId=${level}`, 'zones of one level');
      expect(bytes).toBeLessThan(MAX_LEVEL_BYTES);
      expect(bytes).toBeLessThan(MAX_BYTES);
      expect(p95Ms).toBeLessThan(P95_LIMIT_MS);
    });

    it('the whole tower (scope=all): measured, and held to a ceiling', async () => {
      const { p95Ms, bytes } = await measure('', 'zones of the whole tower');
      report.push(
        `  the rule of P2-51: over ${MAX_BYTES} bytes or ${P95_LIMIT_MS} ms means the web asks per level: ` +
          `${bytes > MAX_BYTES || p95Ms > P95_LIMIT_MS ? 'OVER' : 'within'} (the guide tells the web to ask per level either way)`,
      );
      expect(bytes).toBeLessThan(MAX_ALL_BYTES);
      expect(p95Ms).toBeLessThan(ALL_P95_CEILING_MS);
    });
  },
);
