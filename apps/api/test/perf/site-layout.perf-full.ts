import { mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from '../helpers/db-app.js';
import { setSiteLayoutFlag } from '../helpers/site-layout-fixture.js';
import {
  type CacheState,
  FIRST_VIEW_MAX_API_REQUESTS,
  FIRST_VIEW_MAX_BYTES,
  FIRST_VIEW_MAX_PREFLIGHTS,
  FULL_RUNS_PER_CASE,
  type NetworkProfile,
  PROFILES,
  REPEAT_MAX_BYTES_PER_ANSWER,
} from './budgets.js';
import {
  Checks,
  gated,
  n,
  percentile,
  REPORT_DIR,
  reportCommit,
  reported,
  writeReport,
} from './report.js';
import {
  LARGE_SITE,
  LAYOUT_SEED,
  layoutFingerprint,
  makeSiteLayout,
  OTHER_PROJECTS,
  writeOtherProjects,
  writeSiteLayout,
} from './site-layout-data.js';

/**
 * `pnpm perf:full` (P2-36a, stage 1; `06` section 8.3, trimmed by ADR 0026, Q713). On demand: on the demo laptop
 * before the freeze, at each rehearsal and before a release that touches the site layout reads; in CI only when the
 * workflow is started by hand.
 *
 * Chromium, driven by Playwright, opens a bare page with no ArcGIS (hard rule 7) on an origin of its own (a small
 * server on another loopback port: the web app is on another origin than the API; a page answered by Playwright
 * itself has no address, so Chromium's local network rule would block its calls to the loopback), and fetches the first view of the made-up large site from the real API on
 * a loopback port: the buildings and the zones of the level the page opens on. Through the browser's debugging
 * protocol each case sets a network profile of `06` section 2.1 and the processor slow-down. 20 runs per case, cold
 * (a new browser context, so an empty cache) and warm (the same context, so every answer is revalidated), on the
 * office, site 4G and weak site profiles.
 *
 * **Stage 1 gates bytes, requests and 304 answers only.** Transfer times are reported (75th and 95th percentile);
 * nothing draws a model yet, so the headline rows of `06` section 2.3 wait for stage 2. A Playwright trace is kept
 * for every failed case. Writes `apps/api/test/perf/out/perf-full.md` and `.json`.
 */
if (testDatabaseAdminUrl === undefined) {
  throw new Error('pnpm perf:full needs TEST_DATABASE_ADMIN_URL (docs/14 "Loading performance").');
}

const PAGE = '<!doctype html><meta charset="utf-8"><title>P2-36a bare page</title>';
const RUNS = Number(process.env['PERF_RUNS'] ?? FULL_RUNS_PER_CASE);
/** How long a run waits for the last network events of its answers (review L2). */
const SETTLE_MS = 2_000;

/** One run of a case: what the browser's network layer saw, and the time the page waited. */
interface Run {
  ms: number;
  bytes: number;
  apiRequests: number;
  preflights: number;
  /** Answers whose bytes on the wire are more than a 304's: a body travelled. */
  bodies: number;
  /**
   * The status of each API answer as it came over the wire (`Network.responseReceivedExtraInfo`). Chromium reports
   * a revalidated answer to the page, and in `responseReceived`, as its cached 200; the wire has the 304.
   */
  statuses: number[];
}

/** Watches the network of one page through the debugging protocol, for the addresses of the API only. */
async function watch(context: BrowserContext, page: Page, profile: NetworkProfile, api: string) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: profile.roundTripMs,
    downloadThroughput: (profile.downloadKbps * 1000) / 8,
    uploadThroughput: (profile.uploadKbps * 1000) / 8,
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpuSlowdown });
  const seen = new Map<string, { method: string; preflight: boolean; bytes?: number }>();
  // Kept apart: the extra info of an answer may arrive before or after its request is seen.
  const wireStatus = new Map<string, number>();
  cdp.on('Network.requestWillBeSent', (e) => {
    if (!e.request.url.startsWith(api)) return;
    seen.set(e.requestId, {
      method: e.request.method,
      preflight: e.request.method === 'OPTIONS' || e.type === 'Preflight',
    });
  });
  cdp.on('Network.responseReceivedExtraInfo', (e) => {
    wireStatus.set(e.requestId, e.statusCode);
  });
  cdp.on('Network.loadingFinished', (e) => {
    const entry = seen.get(e.requestId);
    if (entry) entry.bytes = e.encodedDataLength;
  });
  return {
    reset: () => {
      seen.clear();
      wireStatus.clear();
    },
    /**
     * The run, once the events of every answer have arrived (review L2): the page has its answers before the
     * protocol has sent the last events, so it waits up to 2 s until `expected` answers each have their bytes and
     * their wire status, and fails if any is still missing.
     */
    take: async (ms: number, expected: number): Promise<Run> => {
      const settled = () => {
        const gets = [...seen.entries()].filter(([, e]) => !e.preflight);
        return (
          gets.length >= expected &&
          gets.every(([id, e]) => e.bytes !== undefined && wireStatus.has(id))
        );
      };
      const until = Date.now() + SETTLE_MS;
      while (!settled() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      if (!settled()) {
        const missing = [...seen.entries()]
          .filter(([id, e]) => !e.preflight && (e.bytes === undefined || !wireStatus.has(id)))
          .map(([id]) => id);
        throw new Error(
          `the network events of ${expected} answers did not all arrive within ${SETTLE_MS} ms (answers seen: ${[...seen.values()].filter((e) => !e.preflight).length}; incomplete: ${missing.join(', ') || 'none'})`,
        );
      }
      const entries = [...seen.entries()].map(([id, e]) => ({ ...e, status: wireStatus.get(id) }));
      const gets = entries.filter((e) => !e.preflight);
      return {
        ms,
        bytes: entries.reduce((sum, e) => sum + (e.bytes ?? 0), 0),
        apiRequests: gets.length,
        preflights: entries.length - gets.length,
        bodies: gets.filter((e) => (e.bytes ?? 0) > REPEAT_MAX_BYTES_PER_ANSWER).length,
        statuses: gets.map((e) => e.status ?? 0),
      };
    },
  };
}

/** The first view, fetched by the page as the web app fetches it; gives the milliseconds the page waited. */
function fetchFirstView(page: Page, urls: string[], token: string): Promise<number> {
  return page.evaluate(
    async ({ urls, token }) => {
      const start = performance.now();
      await Promise.all(
        urls.map(async (url) => {
          const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } }).catch(
            (error: unknown) => {
              throw new Error(`${url}: ${String(error)}`);
            },
          );
          if (res.status !== 200) throw new Error(`${url}: ${res.status}`);
          await res.text();
        }),
      );
      return performance.now() - start;
    },
    { urls, token },
  );
}

describe('perf:full, the first view of the site layout in Chromium (P2-36a stage 1)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let t: DbApp;
  let browser: Browser;
  let pageServer: Server;
  let pageOrigin: string;
  let api: string;
  let urls: string[];
  let fingerprint: string | undefined;
  /** The rows of the report: each case records its rows before its assertions (review L1). */
  const checks = new Checks();
  const failures: string[] = [];
  const traces = join(REPORT_DIR, 'traces');

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    await setSiteLayoutFlag(admin, true);
    await writeOtherProjects(admin, OTHER_PROJECTS);
    const layout = makeSiteLayout(LAYOUT_SEED, LARGE_SITE);
    fingerprint = layoutFingerprint(layout);
    const project = await writeSiteLayout(admin, 'P2-36a large site', layout);
    await admin.query('ANALYZE');
    const level = (
      await admin.query<{ id: string }>(
        `SELECT l.id FROM core.level l JOIN core.building b ON b.id = l.building_id
          WHERE b.project_id = $1 AND b.external_id = 'perf-b01' AND l.sort_order = 1`,
        [project],
      )
    ).rows[0]!.id;
    pageServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
    });
    await new Promise<void>((resolve) => pageServer.listen(0, '127.0.0.1', resolve));
    pageOrigin = `http://127.0.0.1:${(pageServer.address() as AddressInfo).port}`;
    t = await createDbApp(testDb.adminUrl, {
      CORS_ALLOWED_ORIGINS: pageOrigin,
      RATE_LIMIT_USER_PER_MINUTE: '100000',
      RATE_LIMIT_IP_PER_MINUTE: '100000',
    });
    await t.app.listen(0, '127.0.0.1');
    api = `http://127.0.0.1:${(t.app.getHttpServer().address() as AddressInfo).port}`;
    urls = [
      `${api}/v1/projects/${project}/buildings`,
      `${api}/v1/projects/${project}/zones?scope=level&levelId=${level}`,
    ];
    browser = await chromium.launch({ headless: true });
    mkdirSync(traces, { recursive: true });
  }, 600_000);

  afterAll(async () => {
    // Always written: a run that stopped early says "incomplete", never "passed".
    {
      const path = writeReport('perf-full', {
        title: 'Loading performance, perf:full (stage 1)',
        context: {
          Date: new Date().toISOString(),
          Machine: `${cpus()[0]?.model ?? 'unknown'} x ${cpus().length}, Node ${process.version}, Chromium ${browser?.version() ?? '?'}`,
          Commit: reportCommit(),
          Data: `seed ${LAYOUT_SEED}, ${LARGE_SITE.buildings} buildings x ${LARGE_SITE.levelsPerBuilding} levels, ${LARGE_SITE.roomsPerLevel} rooms a level, ${OTHER_PROJECTS} other projects; fingerprint ${fingerprint?.slice(0, 16) ?? 'not made'}`,
          Runs: `${RUNS} per case`,
        },
        rows: checks.rows,
        expectedRows: checks.expectedRows,
        notes: [
          'The page and the API are on the loopback of one machine; the profiles are set through the browser (latency and throughput) and are not a real network (`06` section 8.1).',
          'Over plain HTTP Chromium offers gzip and not Brotli; production (HTTPS) gets Brotli, which is smaller (docs/14 "Response compression").',
          'Times are reported only: stage 1 gates bytes, requests and 304 answers. The headline rows of `06` section 2.3 are measured in stage 2, with the viewer.',
          'No change against an earlier run is shown: the run keeps no earlier report it could read (N5).',
          ...(failures.length > 0 ? [`Traces of the failed cases: ${traces}`] : []),
        ],
      });
      console.log(`\nperf:full report: ${path}\n`);
    }
    await browser?.close();
    await new Promise((resolve) => (pageServer ? pageServer.close(resolve) : resolve(undefined)));
    await t?.app.close();
    await admin?.end();
    await testDb?.drop();
  });

  const runCase = async (profile: NetworkProfile, cache: CacheState): Promise<Run[]> => {
    const runs: Run[] = [];
    const token = t.tokens['viewer']!;
    const open = async () => {
      const context = await browser.newContext();
      await context.tracing.start({ screenshots: false, snapshots: false });
      const page = await context.newPage();
      await page.goto(`${pageOrigin}/`);
      return { context, page, net: await watch(context, page, profile, api) };
    };
    const close = async (context: BrowserContext, failed: boolean, name: string) => {
      await context.tracing.stop(failed ? { path: join(traces, `${name}.zip`) } : {});
      await context.close();
    };
    const failedRun = (run: Run): boolean =>
      cache === 'cold'
        ? run.bytes > FIRST_VIEW_MAX_BYTES ||
          run.apiRequests > FIRST_VIEW_MAX_API_REQUESTS ||
          run.preflights > FIRST_VIEW_MAX_PREFLIGHTS
        : run.bodies > 0 ||
          run.apiRequests > FIRST_VIEW_MAX_API_REQUESTS ||
          run.preflights > 0 ||
          run.statuses.some((status) => status !== 304);

    // A run that throws (a refused fetch) keeps its trace too.
    if (cache === 'cold') {
      for (let i = 0; i < RUNS; i++) {
        const { context, page, net } = await open();
        let failed = true;
        try {
          net.reset();
          const run = await net.take(await fetchFirstView(page, urls, token), urls.length);
          runs.push(run);
          failed = failedRun(run);
        } finally {
          await close(context, failed, `${profile.name}-cold-run-${i + 1}`);
        }
      }
    } else {
      const { context, page, net } = await open();
      let failed = true;
      try {
        await fetchFirstView(page, urls, token); // fills the cache, not measured
        for (let i = 0; i < RUNS; i++) {
          net.reset();
          runs.push(await net.take(await fetchFirstView(page, urls, token), urls.length));
        }
        failed = runs.some(failedRun);
      } finally {
        await close(context, failed, `${profile.name}-warm`);
      }
    }
    if (runs.some(failedRun)) failures.push(`${profile.name} ${cache}`);
    return runs;
  };

  describe.each(PROFILES)('$label', (profile) => {
    // Rows a case records when it passes: cold 4 (bytes, requests, preflights, time), warm 5 (bodies, 304s,
    // preflights, repeat bytes, time).
    // Registered when the file is collected, so a set-up that fails leaves them all missing in the report.
    const expectedRows = { cold: 4, warm: 5 } as const;
    const caseCheck = (cache: CacheState) =>
      checks.check(`${profile.label} ${cache}`, expectedRows[cache], async (record) => {
        const runs = await runCase(profile, cache);
        const base = {
          case: 'Site layout, first view (buildings + zones of a level)',
          profile: profile.label,
          cache,
        };
        const worst = (pick: (r: Run) => number) => Math.max(...runs.map(pick));
        if (cache === 'cold') {
          record(
            gated(
              { ...base, measure: 'bytes on the wire (worst run)' },
              worst((r) => r.bytes),
              FIRST_VIEW_MAX_BYTES,
              ' B',
            ),
            gated(
              {
                ...base,
                measure:
                  'API requests (worst run; fixed at 2 by this harness until stage 2, the real web app)',
              },
              worst((r) => r.apiRequests),
              FIRST_VIEW_MAX_API_REQUESTS,
            ),
            gated(
              { ...base, measure: 'preflights (worst run)' },
              worst((r) => r.preflights),
              FIRST_VIEW_MAX_PREFLIGHTS,
            ),
          );
        } else {
          record(
            gated(
              { ...base, measure: 'answers with a body on a repeat (worst run)' },
              worst((r) => r.bodies),
              0,
            ),
            gated(
              { ...base, measure: 'answers other than 304 on the wire, on a repeat (worst run)' },
              worst((r) => r.statuses.filter((status) => status !== 304).length),
              0,
            ),
            gated(
              { ...base, measure: 'preflights on a repeat (worst run)' },
              worst((r) => r.preflights),
              0,
            ),
            reported({
              ...base,
              measure: 'bytes on the wire on a repeat (worst run)',
              got: `${n(worst((r) => r.bytes))} B; wire statuses ${[...new Set(runs.flatMap((r) => r.statuses))].join(', ')}`,
            }),
          );
        }
        const times = runs.map((r) => r.ms);
        record(
          reported({
            ...base,
            measure: `transfer time, 75th / 95th percentile${profile.gated ? '' : ' (profile not gated)'}`,
            got: `${n(percentile(times, 75))} / ${n(percentile(times, 95))} ms`,
          }),
        );
        expect(runs).toHaveLength(RUNS);
        if (cache === 'cold') {
          expect(worst((r) => r.bytes)).toBeLessThanOrEqual(FIRST_VIEW_MAX_BYTES);
          expect(worst((r) => r.apiRequests)).toBe(FIRST_VIEW_MAX_API_REQUESTS);
          expect(worst((r) => r.preflights)).toBeLessThanOrEqual(FIRST_VIEW_MAX_PREFLIGHTS);
          expect(runs.flatMap((r) => r.statuses).every((status) => status === 200)).toBe(true);
        } else {
          expect(worst((r) => r.bodies)).toBe(0);
          expect(runs.flatMap((r) => r.statuses).every((status) => status === 304)).toBe(true);
          expect(worst((r) => r.apiRequests)).toBe(FIRST_VIEW_MAX_API_REQUESTS);
          expect(worst((r) => r.preflights)).toBe(0);
        }
      });
    const cases = { cold: caseCheck('cold'), warm: caseCheck('warm') };
    it.each(['cold', 'warm'] as const)('%s', (cache) => cases[cache](), 600_000);
  });
});
