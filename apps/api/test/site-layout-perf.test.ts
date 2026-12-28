import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { buildingListSchema, modelListSchema } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { sharedBuffers } from './helpers/plan-checks.js';
import {
  setSiteLayoutFlag,
  siteLayoutStatements,
  type SentStatement,
} from './helpers/site-layout-fixture.js';

/**
 * P2-09: the site layout reads at the size the task names. One project with 20 buildings of 40 levels (800 levels,
 * each building with a model and a current version) answers within 200 ms at the 95th percentile, while 250 other
 * projects of the same size (200,000 more levels) sit in the same tables. The rows are laid out as a sync writes
 * them: the levels of one building together. Both matter to the plan: `core.level` has no project column, so when
 * one project is a large share of the table, or its levels are spread over every page, PostgreSQL rightly reads the
 * whole table (Q537).
 *
 * Two kinds of check. The time, which depends on the machine. And the plan of each statement the API really sent
 * (`EXPLAIN (ANALYZE, BUFFERS)` of the captured text and values), which does not: the levels are reached through
 * an index and never by a scan of the whole table, nothing is scanned once per building, and the pages read stay
 * few, so the cost follows the size of the project and not the size of the table.
 */
const P95_LIMIT_MS = 200;
const RUNS = 100;
const BUILDINGS = 20;
const LEVELS = 40;
const OTHER_PROJECTS = 250;
/** 8 kB pages one statement may touch. The 800 levels of one project fill about 16; a table scan reads over 3,000. */
const MAX_BUFFERS = 300;

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

/** The plan lines of a sequential scan that ran more than once: a table read again for every row of another. */
function repeatedSeqScans(plan: readonly string[]): string[] {
  return plan
    .filter((line) => /Seq Scan on /.test(line) && Number(/loops=(\d+)/.exec(line)?.[1] ?? 0) > 1)
    .map((line) => line.trim());
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  `site layout reads at ${BUILDINGS} buildings x ${LEVELS} levels (P2-09)`,
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let t: DbApp;
    let target: string;
    const report: string[] = [];

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await setSiteLayoutFlag(admin, true);
      await admin.query(
        `INSERT INTO core.project (name)
         SELECT 'P2-09 perf project ' || lpad(n::text, 3, '0') FROM generate_series(0, $1::int) n`,
        [OTHER_PROJECTS],
      );
      await admin.query(
        `INSERT INTO core.building (project_id, name, source_system, external_id)
         SELECT p.id, 'Building ' || lpad(b::text, 2, '0'), 'bim', 'perf-building-' || p.id || '-' || b
           FROM core.project p CROSS JOIN generate_series(1, $1::int) b
          WHERE p.name LIKE 'P2-09 perf project %'`,
        [BUILDINGS],
      );
      await admin.query(
        `INSERT INTO core.level (building_id, name, sort_order, elevation_m, elevation_source, height_m,
                                 source_system, external_id)
         SELECT b.id, 'L' || lpad(l::text, 2, '0'), l, (l - 1) * 3.6, 'model', 3.6, 'bim',
                'perf-level-' || b.id || '-' || l
           FROM core.building b CROSS JOIN generate_series(1, $1::int) l
          WHERE b.external_id LIKE 'perf-building-%'
          ORDER BY b.project_id, b.name, l`,
        [LEVELS],
      );
      await admin.query(
        `INSERT INTO bim.model (project_id, building_id, kind, name, source_system, external_id)
         SELECT b.project_id, b.id, 'building', b.name || ' model', 'bim', 'perf-model-' || b.id
           FROM core.building b WHERE b.external_id LIKE 'perf-building-%'`,
      );
      // Three versions a model: two that were current, and the current one.
      await admin.query(
        `INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery, provider_ref,
                                        status, ready_at)
         SELECT m.id, m.project_id, v, 'perf-version-' || v, 'arcgis_scene_layer',
                '{"host":"online","itemId":"00000000000000000000000000000000","serviceUrl":"https://example.invalid/layer","credentialRef":"test-credential"}'::jsonb,
                CASE WHEN v = 3 THEN 'ready' ELSE 'superseded' END, now() - (4 - v) * interval '1 day'
           FROM bim.model m CROSS JOIN generate_series(1, 3) v
          WHERE m.external_id LIKE 'perf-model-%'`,
      );
      await admin.query('ANALYZE');
      target = (
        await admin.query<{ id: string }>(
          `SELECT id FROM core.project WHERE name = 'P2-09 perf project 025'`,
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
        `\nP2-09 site layout timings (ms, ${RUNS} runs each, local PostgreSQL) and plans:\n${report.join('\n')}`,
      );
      await t?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    it('the seeded project has the size the test names', async () => {
      const buildings = buildingListSchema.parse(
        (await t.get(`/v1/projects/${target}/buildings`)).json(),
      ).items;
      expect(buildings).toHaveLength(BUILDINGS);
      expect(buildings.every((b) => b.levels.length === LEVELS && b.modelId !== null)).toBe(true);
      const models = modelListSchema.parse(
        (await t.get(`/v1/projects/${target}/models`)).json(),
      ).items;
      expect(models).toHaveLength(BUILDINGS);
      expect(models.every((m) => m.levelCount === LEVELS && m.currentVersion.versionNo === 3)).toBe(
        true,
      );
    });

    it.each(['buildings', 'models'])(`%s: p95 under ${P95_LIMIT_MS} ms`, async (route) => {
      const url = `/v1/projects/${target}/${route}`;
      for (let i = 0; i < 5; i++) await t.get(url); // warm up
      const samples: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const start = performance.now();
        const res = await t.get(url);
        samples.push(performance.now() - start);
        expect(res.statusCode).toBe(200);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      report.push(
        `  ${route.padEnd(12)} p50 ${sorted[RUNS / 2]?.toFixed(1)}  p95 ${p95(samples).toFixed(1)}  max ${sorted[RUNS - 1]?.toFixed(1)}`,
      );
      expect(p95(samples)).toBeLessThan(P95_LIMIT_MS);
    });

    it.each([
      ['buildings', 2],
      ['models', 1],
    ] as const)(
      '%s: %i statement(s) on the site layout tables, each by index and within the page budget',
      async (route, statements) => {
        // The statements the API sends for one request, as its pool sends them: the text and the values.
        const query = vi.spyOn(pg.Client.prototype, 'query');
        let sent: SentStatement[] = [];
        try {
          expect((await t.get(`/v1/projects/${target}/${route}`)).statusCode).toBe(200);
          sent = siteLayoutStatements(query.mock.calls);
        } finally {
          query.mockRestore();
        }
        expect(sent).toHaveLength(statements);

        for (const [i, statement] of sent.entries()) {
          const plan = (
            await admin.query<{ 'QUERY PLAN': string }>(
              `EXPLAIN (ANALYZE, BUFFERS) ${statement.text}`,
              statement.values,
            )
          ).rows.map((r) => r['QUERY PLAN']);
          const name = `${route}, statement ${i + 1}`;
          report.push(`EXPLAIN, ${name}:\n  ${plan.join('\n  ')}`);
          const buffers = sharedBuffers(plan);
          expect(buffers, `${name}: the plan has a Buffers line`).not.toBeNull();
          expect(buffers, `${name}: pages read`).toBeLessThan(MAX_BUFFERS);
          expect(repeatedSeqScans(plan), `${name}: no table is scanned once per row`).toEqual([]);
          // The levels of one project are 0.4% of the table: they are reached by level_live_building_idx.
          expect(
            plan.filter((line) => /Seq Scan on level\b/.test(line)),
            `${name}: the levels are not read by a scan of the whole table`,
          ).toEqual([]);
        }
      },
    );
  },
);
