import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  buildingListSchema,
  MODEL_ACCESS_MAX_PER_USER_PER_MINUTE,
  modelAccessApsSchema,
  modelListSchema,
  type Building,
} from '@nexus/shared';
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  gunzipSync,
  gzipSync,
} from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BROTLI_QUALITY, GZIP_LEVEL } from '../src/common/http/compression.js';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { fakeAutodesk, fakeModelHost, type FakeAutodesk } from './helpers/fake-model-host.js';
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
 *
 * P2-48a: every building also has its shape, as the worker's shape job will store it: an outline, a height, the
 * version and the time. The whole file runs with outlines of 50 points (an ordinary building), and the buildings
 * read is then measured again with 500 points, the most the contract lets an outline have (the worst case: 20
 * buildings give 10,000 points in one answer). The same limit holds for both.
 *
 * P2-38: model access (`POST …/models/{modelId}/access`) for the models of the same project, against a fake
 * Autodesk that answers at once: within 100 ms at the 95th percentile (the route's own line). The token is made
 * once and shared, so the time is the API's own: the guards, one statement and the answer.
 */
const P95_LIMIT_MS = 200;
const ACCESS_P95_LIMIT_MS = 100;
/** The route allows 30 calls a minute per user, so the 100 runs are shared by the five demo users. */
const ACCESS_RUNS_PER_USER = 20;
const RUNS = 100;
/** Requests per encoding in the compression measurement: three encodings in turn, so 150 requests a case. */
const ENCODING_RUNS = 50;
const BUILDINGS = 20;
const LEVELS = 40;
const OTHER_PROJECTS = 250;
/** Points of an outline, the closing point included. 500 is the contract's limit (FOOTPRINT_RING_MAX_POINTS). */
const OUTLINE_POINTS = 50;
const WORST_OUTLINE_POINTS = 500;
/**
 * The most bytes the buildings answer may have, before compression. Measured on 2026-12-28: 253 kB with outlines of
 * 50 points and 467 kB with 500. An answer that grows past these is a change somebody must have meant.
 */
const MAX_ANSWER_BYTES = 300_000;
const MAX_WORST_ANSWER_BYTES = 600_000;
/** 8 kB pages one statement may touch. The 800 levels of one project fill about 16; a table scan reads over 3,000. */
const MAX_BUFFERS = 300;
/**
 * The plan-link statement's own budget (P2-50b, Q677). The statement is driven per model and per link (it has no
 * core.level node): each model's current version, file and source version, then each link's view and last-seen
 * version, all by index. Measured about 16 pages a model and 3 a link (504 at 20 models and 40 links, 2026-12-30), so
 * the budget is 30 a model, 4 a link and 50.
 */
const planLinkMaxBuffers = (models: number, links: number): number => 30 * models + 4 * links + 50;
const isPlanLinkStatement = (text: string): boolean => /floor_plan/.test(text);
/** The tables of the source catalogue and the model table behind the API's two views: never scanned whole. */
const CATALOGUE_SCAN =
  /Seq Scan on (floor_plan|source_item|source_view|source_version|source_project|model)\b/;
/** The largest "Rows Removed by Join Filter" of a plan: 0 when it has none. */
const joinFilterRowsRemoved = (plan: readonly string[]): number =>
  Math.max(
    0,
    ...plan.map((line) => Number(/Rows Removed by Join Filter: (\d+)/.exec(line)?.[1] ?? 0)),
  );

/**
 * The floors of each building with a plan link (P2-50b review L4): 2 of 40, so the 251 projects hold 10,038 live
 * links (all but the 2 of `UNLINKED_BUILDING`), the 10,000 of the design target (500 sites x 20 floors). Each model's file has 3 source versions (the
 * model's 3), each read, and 4 views: the 2 linked 2D sheets, a 2D view with no link and a 3D view.
 */
const PLAN_LEVELS = 2;
const TARGET_PROJECT = 'P2-09 perf project 025';
/**
 * The building of the target project whose model file has no live link yet (P2-50b re-check L2): its file is in
 * `bim.api_source_item` through its model alone, so the view's second EXISTS (the model) runs for it.
 */
const UNLINKED_BUILDING = `Building ${String(BUILDINGS).padStart(2, '0')}`;

/** The points of a building's outline, the closing one included. 0 when it has none. */
function outlinePoints(building: Building): number {
  const footprint = building.shape.footprint;
  if (footprint === null) return 0;
  const polygons = footprint.type === 'Polygon' ? [footprint.coordinates] : footprint.coordinates;
  return polygons.reduce((sum, rings) => sum + rings.reduce((n, ring) => n + ring.length, 0), 0);
}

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

/**
 * The source catalogue of the model source (P2-28, P2-39) for every performance model, written as the worker writes
 * it, in a few statements: a source project per Nexus project, a file per model (its external id is the model's),
 * the 3 versions the model's versions show, the views last seen in the newest one, and a plan link of each of the
 * first `PLAN_LEVELS` floors of every building. The plan-link statement of the buildings answer reads these.
 */
async function seedCatalogue(admin: pg.Client): Promise<void> {
  await admin.query(
    `INSERT INTO bim.source_project (source_system, external_id, hub_external_id, name, project_id)
     SELECT 'bim', 'perf-source-project-' || p.id, 'perf-hub', p.name, p.id
       FROM core.project p WHERE p.name LIKE 'P2-09 perf project %'`,
  );
  await admin.query(
    `INSERT INTO bim.source_item (source_project_id, external_id, kind, name, path, file_type, latest_version_no, tracked)
     SELECT sp.id, m.external_id, 'file', m.name || '.rvt', m.name || '.rvt', 'rvt', 3, true
       FROM bim.model m JOIN bim.source_project sp ON sp.project_id = m.project_id
      WHERE m.external_id LIKE 'perf-model-%'`,
  );
  await admin.query(
    `INSERT INTO bim.source_version (source_item_id, external_id, version_no, detail_read_at)
     SELECT i.id, 'perf-version-' || v, v, now()
       FROM bim.source_item i CROSS JOIN generate_series(1, 3) v
      WHERE i.external_id LIKE 'perf-model-%'`,
  );
  await admin.query(
    `INSERT INTO bim.source_view (source_item_id, external_id, name, kind, dimension, first_seen_version_id,
                                  last_seen_version_id)
     SELECT i.id, 'perf-view-' || n, 'A-' || lpad(n::text, 3, '0'), CASE WHEN n <= $1::int + 1 THEN 'sheet' ELSE 'view' END,
            CASE WHEN n <= $1::int + 1 THEN '2d' ELSE '3d' END, first.id, last.id
       FROM bim.source_item i
       JOIN bim.source_version first ON first.source_item_id = i.id AND first.version_no = 1
       JOIN bim.source_version last ON last.source_item_id = i.id AND last.version_no = 3
      CROSS JOIN generate_series(1, $1::int + 2) n
      WHERE i.external_id LIKE 'perf-model-%'`,
    [PLAN_LEVELS],
  );
  await admin.query(
    `INSERT INTO bim.floor_plan (project_id, level_id, source_view_id, source_item_id)
     SELECT b.project_id, l.id, v.id, v.source_item_id
       FROM core.level l
       JOIN core.building b ON b.id = l.building_id
       JOIN bim.model m ON m.building_id = b.id
       JOIN bim.source_item i ON i.external_id = m.external_id
       JOIN bim.source_view v ON v.source_item_id = i.id AND v.external_id = 'perf-view-' || l.sort_order
       JOIN core.project p ON p.id = b.project_id
      WHERE b.external_id LIKE 'perf-building-%' AND l.sort_order <= $1::int
        AND NOT (p.name = $2 AND b.name = $3)`,
    [PLAN_LEVELS, TARGET_PROJECT, UNLINKED_BUILDING],
  );
}

/**
 * Gives every building of the performance projects a shape, in one statement, as the shape job does: an outline of
 * `points` points (a closed ring around the building's own centre, counter-clockwise, 7 decimals), its kind and
 * source, the height of its 40 levels, the current version and the time.
 */
async function setOutlines(admin: pg.Client, points: number): Promise<void> {
  await admin.query(
    `UPDATE core.building b
        SET footprint = jsonb_build_object('type', 'Polygon', 'coordinates', jsonb_build_array((
              SELECT jsonb_agg(jsonb_build_array(
                       round((55.2 + substring(b.name FROM '[0-9]+$')::int * 0.001 + 0.0002 * cos(2 * pi() * (i % ($1::int - 1)) / ($1::int - 1)))::numeric, 7),
                       round((25.0 + 0.0002 * sin(2 * pi() * (i % ($1::int - 1)) / ($1::int - 1)))::numeric, 7))
                     ORDER BY i)
                FROM generate_series(0, $1::int - 1) i))),
            footprint_source = 'model', footprint_kind = 'outline', footprint_missing_reason = NULL,
            height_m = $2, shape_updated_at = now(), shape_source_version_id = v.id
       FROM bim.model m
       JOIN bim.model_version v ON v.model_id = m.id AND v.status = 'ready'
      WHERE m.building_id = b.id AND b.external_id LIKE 'perf-building-%'`,
    [points, LEVELS * 3.6],
  );
  await admin.query('ANALYZE');
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  `site layout reads at ${BUILDINGS} buildings x ${LEVELS} levels (P2-09)`,
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let t: DbApp;
    let target: string;
    let autodesk: FakeAutodesk;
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
         SELECT m.id, m.project_id, v, 'perf-version-' || v, 'aps_viewable',
                '{"urn":"dXJuOnRlc3Q","region":"EMEA"}'::jsonb,
                CASE WHEN v = 3 THEN 'ready' ELSE 'superseded' END, now() - (4 - v) * interval '1 day'
           FROM bim.model m CROSS JOIN generate_series(1, 3) v
          WHERE m.external_id LIKE 'perf-model-%'`,
      );
      await seedCatalogue(admin);
      await setOutlines(admin, OUTLINE_POINTS);
      target = (
        await admin.query<{ id: string }>(`SELECT id FROM core.project WHERE name = $1`, [
          TARGET_PROJECT,
        ])
      ).rows[0]!.id;
      autodesk = fakeAutodesk();
      t = await createDbApp(
        testDb.adminUrl,
        {
          // The per-user and per-address limiters are not under test here.
          RATE_LIMIT_USER_PER_MINUTE: '100000',
          RATE_LIMIT_IP_PER_MINUTE: '100000',
        },
        // Model access (P2-38): the API's own model host, on a fake Autodesk that answers at once.
        { modelHost: fakeModelHost(autodesk) },
      );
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
      // Each with its shape: the outline, drawn as slices, one slice a level.
      expect(buildings.map(outlinePoints)).toEqual(Array(BUILDINGS).fill(OUTLINE_POINTS));
      expect(buildings.every((b) => b.shape.display === 'slices' && b.shape.heightM === 144)).toBe(
        true,
      );
      expect(buildings.every((b) => b.levels.every((l) => l.slice !== null))).toBe(true);
      // The plan links (P2-50b): the first floors of each building have their sheet, the others none, read; the
      // building whose file has no link yet has none.
      expect(
        buildings.every((b) =>
          b.levels.every((l, i) =>
            i < PLAN_LEVELS && b.name !== UNLINKED_BUILDING
              ? l.plan?.viewableGuid === `perf-view-${i + 1}` && l.planMissing === null
              : l.plan === null && l.planMissing === 'no_2d_view_for_level',
          ),
        ),
      ).toBe(true);
      const links = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM bim.floor_plan WHERE retired_at IS NULL`,
      );
      expect(links.rows[0]!.n).toBe((OTHER_PROJECTS + 1) * BUILDINGS * PLAN_LEVELS - PLAN_LEVELS);
      const models = modelListSchema.parse(
        (await t.get(`/v1/projects/${target}/models`)).json(),
      ).items;
      expect(models).toHaveLength(BUILDINGS);
      expect(models.every((m) => m.levelCount === LEVELS && m.currentVersion.versionNo === 3)).toBe(
        true,
      );
    });

    /** Times one route `RUNS` times, writes the line of the report and gives the 95th percentile. */
    const measure = async (
      route: string,
      label: string,
    ): Promise<{ p95Ms: number; bytes: number }> => {
      const url = `/v1/projects/${target}/${route}`;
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

    /**
     * The statements the API sends for one request of a route: their number, and the plan of each (the pages read,
     * no scan once per row, the levels by index). `label` names the case in the report.
     */
    const checkPlans = async (route: string, statements: number, label: string): Promise<void> => {
      // The statements the API sends for one request, as its pool sends them: the text and the values.
      const query = vi.spyOn(pg.Client.prototype, 'query');
      let sent: SentStatement[] = [];
      let body: unknown;
      try {
        const res = await t.get(`/v1/projects/${target}/${route}`);
        expect(res.statusCode).toBe(200);
        body = res.json();
        sent = siteLayoutStatements(query.mock.calls);
      } finally {
        query.mockRestore();
      }
      expect(sent).toHaveLength(statements);
      // What the plan-link statement answers for: the models with a current version and the floors with a plan.
      const answered = route === 'buildings' ? buildingListSchema.parse(body).items : [];
      const models = answered.filter((b) => b.modelId !== null).length;
      const links = answered.reduce(
        (n, b) => n + b.levels.filter((l) => l.plan !== null).length,
        0,
      );

      for (const [i, statement] of sent.entries()) {
        const plan = (
          await admin.query<{ 'QUERY PLAN': string }>(
            `EXPLAIN (ANALYZE, BUFFERS) ${statement.text}`,
            statement.values,
          )
        ).rows.map((r) => r['QUERY PLAN']);
        const name = `${label}, statement ${i + 1}`;
        report.push(`EXPLAIN, ${name}:\n  ${plan.join('\n  ')}`);
        const buffers = sharedBuffers(plan);
        expect(buffers, `${name}: the plan has a Buffers line`).not.toBeNull();
        const planLinks = isPlanLinkStatement(statement.text);
        const budget = planLinks ? planLinkMaxBuffers(models, links) : MAX_BUFFERS;
        expect(buffers, `${name}: pages read`).toBeLessThan(budget);
        if (planLinks) {
          // The links are matched to the project's 2D views by a join filter: at most (links + models) x views
          // rows are tried, and the views are those of the project only (Q677).
          const views = (
            await admin.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM bim.api_source_view WHERE project_id = $1 AND dimension = '2d'`,
              [target],
            )
          ).rows[0]!.n;
          const removed = joinFilterRowsRemoved(plan);
          report.push(
            `  ${name}: ${models} models, ${links} links, ${views} 2D views, ${buffers} pages (budget ${budget}), at most ${removed} rows removed by a join filter`,
          );
          // A model with no link still brings one row (the left join), so the rows are the links and the models.
          expect(removed, `${name}: rows tried by a join filter`).toBeLessThanOrEqual(
            (links + models) * Math.max(views, models),
          );
        }
        expect(repeatedSeqScans(plan), `${name}: no table is scanned once per row`).toEqual([]);
        // The plan links (P2-50b review L4): the catalogue behind the API's two views is read by index, never by a
        // scan of a whole table (10,038 links, 20,080 views, 15,060 versions, 5,020 files).
        expect(
          plan.filter((line) => CATALOGUE_SCAN.test(line)),
          `${name}: the source catalogue is not read by a scan of a whole table`,
        ).toEqual([]);
        // The levels of one project are 0.4% of the table: they are reached by level_live_building_idx.
        expect(
          plan.filter((line) => /Seq Scan on level\b/.test(line)),
          `${name}: the levels are not read by a scan of the whole table`,
        ).toEqual([]);
      }
    };

    it.each(['buildings', 'models'])(`%s: p95 under ${P95_LIMIT_MS} ms`, async (route) => {
      const label = route === 'buildings' ? `buildings, ${OUTLINE_POINTS} points` : route;
      const { p95Ms, bytes } = await measure(route, label);
      expect(p95Ms).toBeLessThan(P95_LIMIT_MS);
      expect(bytes, `${label}: the size of the answer`).toBeLessThan(MAX_ANSWER_BYTES);
    });

    // P2-COMPRESS: what compression saves on the wire and what it costs, with the settings the API runs. Three
    // figures for each encoding: the bytes sent, the whole request (the three are taken in turn, so a slow moment of
    // the machine falls on all of them), and the compression alone on the same bytes, which is the processor time
    // it adds. Other Brotli qualities are not measured here: quality 11 alone took minutes of this run. The figures
    // that chose quality 4 were measured once and are in docs/14 "Response compression".
    const measureEncodings = async (route: string, label: string): Promise<void> => {
      const url = `/v1/projects/${target}/${route}`;
      const send = (encoding: string) =>
        t.app.inject({
          method: 'GET',
          url,
          headers: {
            authorization: `Bearer ${t.tokens['admin']}`,
            ...(encoding === 'identity' ? {} : { 'accept-encoding': encoding }),
          },
        });
      const encodings = ['identity', 'gzip', 'br'] as const;
      const decode = { identity: (b: Buffer) => b, gzip: gunzipSync, br: brotliDecompressSync };
      const plain = (await send('identity')).rawPayload;
      const bytes: Record<string, number> = {};
      const samples: Record<string, number[]> = { identity: [], gzip: [], br: [] };
      for (const encoding of encodings) for (let i = 0; i < 3; i++) await send(encoding); // warm up
      for (let i = 0; i < ENCODING_RUNS; i++) {
        for (const encoding of encodings) {
          const start = performance.now();
          const res = await send(encoding);
          samples[encoding]!.push(performance.now() - start);
          expect(res.statusCode).toBe(200);
          if (i > 0) continue;
          expect(res.headers['content-encoding']).toBe(
            encoding === 'identity' ? undefined : encoding,
          );
          expect(decode[encoding](res.rawPayload).equals(plain)).toBe(true);
          bytes[encoding] = res.rawPayload.length;
        }
      }

      const alone = (work: () => Buffer): number => {
        const times: number[] = [];
        for (let i = 0; i < ENCODING_RUNS; i++) {
          const start = performance.now();
          work();
          times.push(performance.now() - start);
        }
        return p95(times);
      };
      const cpu = {
        gzip: alone(() => gzipSync(plain, { level: GZIP_LEVEL })),
        br: alone(() =>
          brotliCompressSync(plain, {
            params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
          }),
        ),
      };

      const base = p95(samples['identity']!);
      const signed = (ms: number): string => (ms >= 0 ? '+' : '') + ms.toFixed(1);
      report.push(
        `  ${label}, bytes on the wire and time (ms) by encoding, ${ENCODING_RUNS} runs:`,
      );
      for (const encoding of encodings) {
        const sorted = [...samples[encoding]!].sort((x, y) => x - y);
        const share = ((100 * bytes[encoding]!) / plain.length).toFixed(1).padStart(5);
        const size = `${String(bytes[encoding]).padStart(7)} B (${share}%)`;
        const times = `p50 ${sorted[ENCODING_RUNS / 2]?.toFixed(1)}  p95 ${p95(sorted).toFixed(1)}`;
        const added =
          encoding === 'identity'
            ? ''
            : `  request p95 ${signed(p95(sorted) - base)}  compression alone p95 ${cpu[encoding].toFixed(1)}`;
        report.push(`    ${encoding.padEnd(9)} ${size}  ${times}${added}`);
      }

      for (const encoding of ['gzip', 'br'] as const) {
        expect(bytes[encoding], encoding).toBeLessThan(plain.length / 3);
        expect(p95(samples[encoding]!), encoding).toBeLessThan(P95_LIMIT_MS);
      }
      // Brotli is the smaller one on a large answer. On a small one (the models, under 7 kB) the two are within a
      // few bytes of each other and either may win, so it is not held there.
      if (route === 'buildings') expect(bytes['br']).toBeLessThanOrEqual(bytes['gzip']!);
    };

    it.each(['buildings', 'models'])(
      '%s: br and gzip send less than a third of the bytes, still within the limit',
      (route) =>
        measureEncodings(
          route,
          route === 'buildings' ? `buildings, ${OUTLINE_POINTS} points` : route,
        ),
      60_000,
    );

    // Buildings: the buildings, all their levels and all their plan links (P2-50b), whatever their number.
    it.each([
      ['buildings', 3],
      ['models', 1],
    ] as const)(
      '%s: %i statement(s) on the site layout tables, each by index and within the page budget',
      (route, statements) => checkPlans(route, statements, route),
    );

    it(`model access: p95 under ${ACCESS_P95_LIMIT_MS} ms, and one call to Autodesk for all of them`, async () => {
      const models = modelListSchema.parse(
        (await t.get(`/v1/projects/${target}/models`)).json(),
      ).items;
      const users = Object.keys(t.tokens);
      // One warm-up call a user, then the measured ones: under the route's own limit for each user.
      expect(ACCESS_RUNS_PER_USER + 1).toBeLessThan(MODEL_ACCESS_MAX_PER_USER_PER_MINUTE);
      expect(users.length * ACCESS_RUNS_PER_USER).toBe(RUNS);
      const urlOf = (i: number): string =>
        `/v1/projects/${target}/models/${models[i % models.length]?.id}/access`;
      for (const user of users) expect((await t.post(urlOf(0), user)).statusCode).toBe(200);

      const samples: number[] = [];
      let bytes = 0;
      for (let i = 0; i < RUNS; i++) {
        const user = users[i % users.length] as string;
        const start = performance.now();
        const res = await t.post(urlOf(i), user);
        samples.push(performance.now() - start);
        expect(res.statusCode, res.body).toBe(200);
        bytes = Buffer.byteLength(res.body);
        if (i === 0) modelAccessApsSchema.parse(res.json());
      }
      const sorted = [...samples].sort((a, b) => a - b);
      report.push(
        `  ${'model access'.padEnd(28)} p50 ${sorted[RUNS / 2]?.toFixed(1)}  p95 ${p95(samples).toFixed(1)}  max ${sorted[RUNS - 1]?.toFixed(1)}  answer ${bytes} bytes`,
      );
      expect(p95(samples)).toBeLessThan(ACCESS_P95_LIMIT_MS);
      // 105 calls by five users for 20 models: the token was asked of Autodesk once (rule 4 for this source).
      expect(autodesk.calls).toHaveLength(1);
    });

    // Declared last, so it runs last: it rewrites the outlines of every building.
    describe(`the worst case: outlines of ${WORST_OUTLINE_POINTS} points`, () => {
      beforeAll(async () => {
        await setOutlines(admin, WORST_OUTLINE_POINTS);
      }, 180_000);

      it('every building of the project has an outline of that size, still drawn as slices', async () => {
        const buildings = buildingListSchema.parse(
          (await t.get(`/v1/projects/${target}/buildings`)).json(),
        ).items;
        expect(buildings.map(outlinePoints)).toEqual(Array(BUILDINGS).fill(WORST_OUTLINE_POINTS));
        expect(buildings.every((b) => b.shape.display === 'slices')).toBe(true);
      });

      it(`buildings: p95 under ${P95_LIMIT_MS} ms`, async () => {
        const label = `buildings, ${WORST_OUTLINE_POINTS} points`;
        const { p95Ms, bytes } = await measure('buildings', label);
        expect(p95Ms).toBeLessThan(P95_LIMIT_MS);
        expect(bytes, `${label}: the size of the answer`).toBeLessThan(MAX_WORST_ANSWER_BYTES);
      });

      it(
        'buildings: br and gzip send less than a third of the bytes, still within the limit',
        () => measureEncodings('buildings', `buildings, ${WORST_OUTLINE_POINTS} points`),
        60_000,
      );

      it('buildings: still 3 statements, each by index and within the page budget', () =>
        checkPlans('buildings', 3, `buildings, ${WORST_OUTLINE_POINTS} points`));
    });

    // Declared after the worst case, so it runs last: every floor of the target project gets a plan link (Q677).
    describe(`every floor has a plan: ${BUILDINGS * LEVELS} links in the project`, () => {
      beforeAll(async () => {
        const unlinked = `SELECT l.id AS level_id, i.id AS item_id, last.id AS version_id, l.sort_order
            FROM core.level l
            JOIN core.building b ON b.id = l.building_id
            JOIN bim.model m ON m.building_id = b.id
            JOIN bim.source_item i ON i.external_id = m.external_id
            JOIN bim.source_version last ON last.source_item_id = i.id AND last.version_no = 3
           WHERE b.project_id = $1
             AND NOT EXISTS (SELECT 1 FROM bim.floor_plan f WHERE f.level_id = l.id AND f.retired_at IS NULL)`;
        await admin.query(
          `INSERT INTO bim.source_view (source_item_id, external_id, name, kind, dimension, first_seen_version_id,
                                        last_seen_version_id)
           SELECT u.item_id, 'perf-all-' || u.level_id, 'P-' || lpad(u.sort_order::text, 3, '0'), 'sheet', '2d',
                  u.version_id, u.version_id
             FROM (${unlinked}) u`,
          [target],
        );
        await admin.query(
          `INSERT INTO bim.floor_plan (project_id, level_id, source_view_id, source_item_id)
           SELECT $1, u.level_id, v.id, u.item_id
             FROM (${unlinked}) u
             JOIN bim.source_view v ON v.source_item_id = u.item_id AND v.external_id = 'perf-all-' || u.level_id`,
          [target],
        );
        await admin.query('ANALYZE');
      }, 180_000);

      it('every floor of the project answers its plan', async () => {
        const buildings = buildingListSchema.parse(
          (await t.get(`/v1/projects/${target}/buildings`)).json(),
        ).items;
        const plans = buildings.flatMap((b) => b.levels.map((l) => l.plan));
        expect(plans).toHaveLength(BUILDINGS * LEVELS);
        expect(plans.every((plan) => plan !== null)).toBe(true);
      });

      it(`buildings: p95 under ${P95_LIMIT_MS} ms`, async () => {
        const { p95Ms } = await measure('buildings', `buildings, every floor a plan`);
        expect(p95Ms).toBeLessThan(P95_LIMIT_MS);
      });

      it('buildings: still 3 statements, each by index and within the page budget', () =>
        checkPlans('buildings', 3, 'buildings, every floor a plan'));
    });
  },
);
