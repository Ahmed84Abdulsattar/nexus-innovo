import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { buildingListSchema, zoneListSchema } from '@nexus/shared';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { cpus } from 'node:os';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from '../helpers/db-app.js';
import { setSiteLayoutFlag } from '../helpers/site-layout-fixture.js';
import {
  FIRST_VIEW_MAX_API_REQUESTS,
  FIRST_VIEW_MAX_BYTES,
  REPEAT_MAX_BYTES_PER_ANSWER,
} from './budgets.js';
import { Checks, gated, n, reportCommit, reported, writeReport } from './report.js';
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
 * `pnpm perf:check` (P2-36a, stage 1; `06` section 8.3, trimmed by ADR 0026, Q713). The CI gate of the loading
 * measurement, on things that do not wobble: bytes, requests, headers and the 304. No time is gated here (a shared
 * CI machine cannot time honestly); the times are in `pnpm perf:full` and in the api-perf part.
 *
 * The data: the made-up large site of `site-layout-data.ts` (20 buildings of 40 levels, outlines of 50 points, 50
 * rooms on every level) beside 499 small projects, so 500 projects in all. The first view is what the project page
 * asks when it opens: the buildings, and the zones of the level it opens on (docs/11).
 *
 * What it holds, at that size (the same rules are tested on small data in site-layout-db, zones-db and
 * compression tests; here they are held on answers large enough to be compressed as a stream):
 *   - the first view is 2 whole answers and at most 3 MB on the wire, with a browser's `Accept-Encoding`, with gzip
 *     only and with none;
 *   - a repeat with the tag the browser holds is a 304 with no body for every answer, under every encoding, and
 *     one tag serves all three encodings;
 *   - a change is never answered with a 304 (a new tag);
 *   - a missing or a wrong token is 401 `no-store` with no tag, also when the browser sends the tag it holds; an
 *     unknown project is 404 and a bad level 422, both `no-store` with no tag;
 *   - no answer carries an encoding it was not asked for, and a 304 carries none.
 *
 * Writes `apps/api/test/perf/out/perf-check.md` and `.json` and prints the table.
 */
if (testDatabaseAdminUrl === undefined) {
  // A gate must never pass by skipping.
  throw new Error('pnpm perf:check needs TEST_DATABASE_ADMIN_URL (docs/14 "Loading performance").');
}

/** What Chromium sends over HTTPS (Brotli is offered on HTTPS only). */
const BROWSER = 'gzip, deflate, br, zstd';
const ENCODINGS = [
  { name: 'browser', accept: BROWSER, expected: 'br' },
  { name: 'gzip only', accept: 'gzip', expected: 'gzip' },
  { name: 'none', accept: undefined, expected: undefined },
] as const;

interface Answer {
  status: number;
  headers: Record<string, string | string[] | number | undefined>;
  raw: Buffer;
}

const decode = (encoding: unknown, raw: Buffer): Buffer =>
  encoding === 'br' ? brotliDecompressSync(raw) : encoding === 'gzip' ? gunzipSync(raw) : raw;

/** The bytes of the headers as they travel: `name: value\r\n` each, plus the status line. */
const headerBytes = (a: Answer): number =>
  Object.entries(a.headers).reduce(
    (sum, [name, value]) =>
      sum +
      [value]
        .flat()
        .reduce<number>((s, v) => s + Buffer.byteLength(`${name}: ${String(v)}\r\n`), 0),
    Buffer.byteLength('HTTP/1.1 200 OK\r\n\r\n'),
  );

const varyNames = (a: Answer): string[] =>
  String(a.headers['vary'] ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase());

describe('perf:check, the first view of the site layout (P2-36a stage 1)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let t: DbApp;
  let project: string;
  let level: string;
  let fingerprint: string | undefined;
  /** The rows of the report: each check records its rows before its assertions (review L1). */
  const checks = new Checks();
  const FIRST_VIEW = 'Site layout, first view (buildings + zones of a level)';
  /** N1: the harness asks for exactly the 2 answers; the count of the real page is measured in stage 2. */
  const REQUESTS_NOTE = 'fixed at 2 by this harness until stage 2 (the real web app)';

  /** The two addresses of the first view. */
  const firstView = (): string[] => [
    `/v1/projects/${project}/buildings`,
    `/v1/projects/${project}/zones?scope=level&levelId=${level}`,
  ];

  const send = async (
    url: string,
    headers: Record<string, string | undefined> = {},
    token: string | null = t.tokens['viewer']!,
  ): Promise<Answer> => {
    const clean = Object.fromEntries(
      Object.entries({
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...headers,
      }).filter((e): e is [string, string] => e[1] !== undefined),
    );
    const res = await t.app.inject({ method: 'GET', url, headers: clean });
    return { status: res.statusCode, headers: res.headers, raw: res.rawPayload };
  };

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    await setSiteLayoutFlag(admin, true);
    await writeOtherProjects(admin, OTHER_PROJECTS);
    const layout = makeSiteLayout(LAYOUT_SEED, LARGE_SITE);
    fingerprint = layoutFingerprint(layout);
    project = await writeSiteLayout(admin, 'P2-36a large site', layout);
    await admin.query('ANALYZE');
    // The level the page opens on: the lowest level of the first building.
    level = (
      await admin.query<{ id: string }>(
        `SELECT l.id FROM core.level l JOIN core.building b ON b.id = l.building_id
          WHERE b.project_id = $1 AND b.external_id = 'perf-b01' AND l.sort_order = 1`,
        [project],
      )
    ).rows[0]!.id;
    t = await createDbApp(testDb.adminUrl, {
      // The flood guards are not under test here.
      RATE_LIMIT_USER_PER_MINUTE: '100000',
      RATE_LIMIT_IP_PER_MINUTE: '100000',
    });
  }, 300_000);

  afterAll(async () => {
    // Always written: a run that stopped early says "incomplete", never "passed".
    const path = writeReport('perf-check', {
      title: 'Loading performance, perf:check (stage 1)',
      context: {
        Date: new Date().toISOString(),
        Machine: `${cpus()[0]?.model ?? 'unknown'} x ${cpus().length}, Node ${process.version}`,
        Commit: reportCommit(),
        Data: `seed ${LAYOUT_SEED}, ${LARGE_SITE.buildings} buildings x ${LARGE_SITE.levelsPerBuilding} levels, ${LARGE_SITE.roomsPerLevel} rooms a level, ${OTHER_PROJECTS} other projects; fingerprint ${fingerprint?.slice(0, 16) ?? 'not made'}`,
      },
      rows: checks.rows,
      expectedRows: checks.expectedRows,
      notes: [
        'Bytes are counted through the API in process (no network): the body as sent plus the headers as they would travel.',
        'No time is gated by perf:check. Transfer times per profile are in `pnpm perf:full`; the API times are in the api-perf part.',
        'No change against an earlier run is shown: CI keeps no earlier report that this run could read (N5).',
      ],
    });
    console.log(`\nperf:check report: ${path}\n`);
    await t?.app.close();
    await admin?.end();
    await testDb?.drop();
  });

  it(
    'the made-up site has the size it names',
    checks.check('the made-up site has the size it names', 0, async () => {
      const buildings = buildingListSchema.parse(
        JSON.parse((await send(firstView()[0]!)).raw.toString('utf8')),
      ).items;
      expect(buildings).toHaveLength(LARGE_SITE.buildings);
      expect(buildings.every((b) => b.levels.length === LARGE_SITE.levelsPerBuilding)).toBe(true);
      expect(buildings.every((b) => b.shape.display === 'slices')).toBe(true);
      const zones = zoneListSchema.parse(
        JSON.parse((await send(firstView()[1]!)).raw.toString('utf8')),
      ).items;
      expect(zones).toHaveLength(LARGE_SITE.roomsPerLevel);
      expect(zones.every((z) => z.boundary !== null && z.levelId === level)).toBe(true);
    }),
  );

  describe.each(ENCODINGS)('Accept-Encoding: $name', ({ name, accept, expected }) => {
    const held: string[] = [];

    const cold = `cold: ${FIRST_VIEW_MAX_API_REQUESTS} whole answers, at most ${n(FIRST_VIEW_MAX_BYTES)} bytes on the wire`;
    it(
      cold,
      checks.check(`${cold}, ${name}`, 2, async (record) => {
        held.length = 0;
        const urls = firstView();
        const answers: { url: string; answer: Answer; plain: Answer }[] = [];
        for (const url of urls) {
          answers.push({
            url,
            answer: await send(url, { 'accept-encoding': accept }),
            plain: await send(url),
          });
        }
        const wire = answers.reduce(
          (sum, { answer }) => sum + answer.raw.length + headerBytes(answer),
          0,
        );
        record(
          gated(
            {
              case: FIRST_VIEW,
              profile: 'any',
              cache: 'cold',
              measure: `bytes on the wire, ${name}`,
            },
            wire,
            FIRST_VIEW_MAX_BYTES,
            ' B',
          ),
          gated(
            {
              case: FIRST_VIEW,
              profile: 'any',
              cache: 'cold',
              measure: `API requests, ${name} (${REQUESTS_NOTE})`,
            },
            urls.length,
            FIRST_VIEW_MAX_API_REQUESTS,
          ),
        );
        expect(urls).toHaveLength(FIRST_VIEW_MAX_API_REQUESTS);
        expect(wire).toBeLessThanOrEqual(FIRST_VIEW_MAX_BYTES);
        for (const { url, answer, plain } of answers) {
          expect(answer.status, url).toBe(200);
          expect(answer.headers['cache-control'], url).toBe('private, no-cache');
          expect(answer.headers['etag'], url).toMatch(/^"[A-Za-z0-9_-]{43}"$/);
          expect(varyNames(answer), url).toContain('accept-encoding');
          expect(answer.headers['content-encoding'], url).toBe(expected);
          // The bytes decode to the same answer as the uncompressed one.
          expect(decode(expected, answer.raw).equals(plain.raw), url).toBe(true);
          held.push(String(answer.headers['etag']));
        }
      }),
    );

    const warm = 'warm: every answer is a 304 with no body, no encoding and the same tag';
    it(
      warm,
      checks.check(`${warm}, ${name}`, 2, async (record) => {
        const answers: { url: string; answer: Answer; i: number }[] = [];
        for (const [i, url] of firstView().entries()) {
          answers.push({
            url,
            i,
            answer: await send(url, { 'accept-encoding': accept, 'if-none-match': held[i] }),
          });
        }
        const body = answers.reduce((sum, { answer }) => sum + answer.raw.length, 0);
        const header = answers.reduce((sum, { answer }) => sum + headerBytes(answer), 0);
        record(
          gated(
            {
              case: FIRST_VIEW,
              profile: 'any',
              cache: 'warm',
              measure: `body bytes on a repeat (304), ${name}`,
            },
            body,
            0,
            ' B',
          ),
          reported({
            case: FIRST_VIEW,
            profile: 'any',
            cache: 'warm',
            measure: `header bytes on a repeat, ${name}`,
            got: `${n(header)} B`,
          }),
        );
        expect(body).toBe(0);
        for (const { url, answer, i } of answers) {
          expect(answer.status, url).toBe(304);
          expect(answer.headers['content-encoding'], url).toBeUndefined();
          expect(String(answer.headers['content-length'] ?? '0'), url).toBe('0');
          expect(answer.headers['etag'], url).toBe(held[i]);
          expect(answer.headers['cache-control'], url).toBe('private, no-cache');
          expect(varyNames(answer), url).toContain('accept-encoding');
          expect(headerBytes(answer), url).toBeLessThanOrEqual(REPEAT_MAX_BYTES_PER_ANSWER);
        }
      }),
    );
  });

  const oneTag =
    'one tag serves every encoding: a tag held from a Brotli answer revalidates an uncompressed one';
  it(
    oneTag,
    checks.check(oneTag, 0, async () => {
      for (const url of firstView()) {
        const tags = new Set<string>();
        for (const { accept } of ENCODINGS) {
          tags.add(String((await send(url, { 'accept-encoding': accept })).headers['etag']));
        }
        expect(tags.size, url).toBe(1);
        const [tag] = [...tags];
        expect((await send(url, { 'if-none-match': tag })).status, url).toBe(304);
        expect(
          (await send(url, { 'accept-encoding': BROWSER, 'if-none-match': `W/${tag}` })).status,
          url,
        ).toBe(304);
      }
    }),
  );

  const noToken =
    'a missing or wrong token is 401 no-store with no tag, also when the browser holds the answer';
  it(
    noToken,
    checks.check(noToken, 1, async (record) => {
      const answers: { label: string; answer: Answer }[] = [];
      for (const url of firstView()) {
        const tag = String((await send(url)).headers['etag']);
        for (const token of [null, 'not-a-token', `${t.tokens['viewer']!.slice(0, -4)}AAAA`]) {
          answers.push({
            label: `${url} ${String(token).slice(0, 12)}`,
            answer: await send(url, { 'if-none-match': tag, 'accept-encoding': BROWSER }, token),
          });
        }
      }
      const wrong = answers.filter(
        ({ answer }) =>
          answer.status !== 401 ||
          answer.headers['cache-control'] !== 'no-store' ||
          answer.headers['etag'] !== undefined,
      );
      record(
        gated(
          {
            case: 'Site layout, no or wrong token, tag held',
            profile: 'any',
            cache: 'warm',
            measure: 'answers other than 401 no-store with no tag',
          },
          wrong.length,
          0,
        ),
      );
      for (const { label, answer } of answers) {
        expect(answer.status, label).toBe(401);
        expect(answer.headers['cache-control'], label).toBe('no-store');
        expect(answer.headers['etag'], label).toBeUndefined();
      }
    }),
  );

  const notFound = 'an unknown project is 404 and a bad level 422, both no-store with no tag';
  it(
    notFound,
    checks.check(notFound, 0, async () => {
      const tag = String((await send(firstView()[0]!)).headers['etag']);
      const unknown = await send('/v1/projects/00000000-0000-4000-8000-000000000000/buildings', {
        'if-none-match': tag,
      });
      expect(unknown.status).toBe(404);
      expect(unknown.headers['cache-control']).toBe('no-store');
      expect(unknown.headers['etag']).toBeUndefined();
      const bad = await send(`/v1/projects/${project}/zones?scope=level&levelId=not-a-level`, {
        'if-none-match': tag,
      });
      expect(bad.status).toBe(422);
      expect(bad.headers['cache-control']).toBe('no-store');
      expect(bad.headers['etag']).toBeUndefined();
    }),
  );

  it.each([
    ['identity', undefined],
    ['deflate', undefined],
    ['zstd', undefined],
    ['br;q=0, gzip;q=0', undefined],
    ['br;q=0.5, gzip;q=1', 'gzip'],
  ])('Accept-Encoding "%s" gets the encoding %s and no other', (accept, expected) =>
    checks.check(`Accept-Encoding "${accept}"`, 0, async () => {
      for (const url of firstView()) {
        const answer = await send(url, { 'accept-encoding': accept });
        expect(answer.status, url).toBe(200);
        expect(answer.headers['content-encoding'], url).toBe(expected);
      }
    })(),
  );

  const wholeSite =
    'the zones of the whole site (scope=all) are measured: not part of the first view';
  it(
    wholeSite,
    checks.check(wholeSite, 1, async (record) => {
      const url = `/v1/projects/${project}/zones`;
      const plain = await send(url);
      const br = await send(url, { 'accept-encoding': BROWSER });
      record(
        reported({
          case: `Zones of the whole site (${n(LARGE_SITE.buildings * LARGE_SITE.levelsPerBuilding * LARGE_SITE.roomsPerLevel)} rooms; the web asks per level)`,
          profile: 'any',
          cache: 'cold',
          measure: 'bytes, none / br',
          got: `${n(plain.raw.length)} / ${n(br.raw.length)} B`,
        }),
      );
      expect(plain.status).toBe(200);
      expect(br.headers['content-encoding']).toBe('br');
    }),
    60_000,
  );

  // Last: it changes the data.
  const change = 'a change is never answered with a 304: the old tag gets a 200 with a new tag';
  it(
    change,
    checks.check(change, 0, async () => {
      const urls = firstView();
      const before = await Promise.all(
        urls.map(async (url) => String((await send(url)).headers['etag'])),
      );
      await admin.query(
        `UPDATE core.zone SET name = name || ' (renamed)'
        WHERE id = (SELECT id FROM core.zone WHERE level_id = $1 ORDER BY external_id LIMIT 1)`,
        [level],
      );
      await admin.query(
        `UPDATE core.building SET name = name || ' (renamed)' WHERE project_id = $1 AND external_id = 'perf-b01'`,
        [project],
      );
      for (const [i, url] of urls.entries()) {
        const answer = await send(url, { 'if-none-match': before[i] });
        expect(answer.status, url).toBe(200);
        expect(answer.headers['etag'], url).not.toBe(before[i]);
        expect(answer.raw.toString('utf8'), url).toContain('(renamed)');
      }
    }),
  );
});
