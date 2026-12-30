import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Logger } from '@nestjs/common';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  CLIENT_TIMING_CACHES,
  CLIENT_TIMING_DEVICES,
  CLIENT_TIMING_MARKS,
  CLIENT_TIMING_MAX_BYTES,
  CLIENT_TIMING_MAX_FPS,
  CLIENT_TIMING_MAX_MEMORY_MB,
  CLIENT_TIMING_MAX_MS,
  CLIENT_TIMING_MAX_RESOURCE_VERSION,
  CLIENT_TIMING_NETWORKS,
  CLIENT_TIMINGS_MAX_MARKS,
  CLIENT_TIMINGS_MAX_PER_USER_PER_MINUTE,
  MODEL_DELIVERIES,
  type ClientTimingMark,
} from '@nexus/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_TIMING_DROPPED_METRIC,
  CLIENT_TIMING_METRIC,
  metricLine,
} from '../src/modules/client-timings/client-timings.sink.js';
import { createDbApp, type DbApp } from './helpers/db-app.js';

/**
 * P2-36a: `POST /v1/client-timings` on PostgreSQL (the sign-in reads the users). The strict body (an unknown
 * field, a number out of its bounds, more than 20 marks: 422), the route's own limit per user, and the rule of
 * `06` section 8.5: **nothing about the caller in any line written while the request runs**, also on a 422 and on
 * the 429 of its limit. Every test captures everything written through Nest's Logger and to stdout and stderr.
 */
const URL = '/v1/client-timings';

/**
 * Every text the log alerts search for (infra/modules/alerts.bicep, read here, not copied; review M1, Q718): the
 * `contains "…"` and `contains '…'` texts, the `matches regex @"…"` patterns, and the codes of `Code in (…)`. The
 * metric line goes to the API's console, which the alerts read, so no mark may carry one of them.
 */
const alerts = readFileSync(
  fileURLToPath(new globalThis.URL('../../../infra/modules/alerts.bicep', import.meta.url)),
  'utf8',
);
const ALERT_TEXTS = [
  ...[...alerts.matchAll(/\bcontains\s+(?:"([^"]+)"|'([^']+)')/g)].map(
    (m) => (m[1] ?? m[2]) as string,
  ),
  ...[...alerts.matchAll(/\bCode in \(([^)]*)\)/g)].flatMap((m) =>
    [...(m[1] as string).matchAll(/"([^"]+)"/g)].map((c) => c[1] as string),
  ),
];
const ALERT_PATTERNS = [...alerts.matchAll(/matches regex @"([^"]+)"/g)].map(
  (m) => new RegExp(m[1] as string),
);
const alertHits = (line: string): string[] => [
  ...ALERT_TEXTS.filter((text) => line.includes(text)),
  ...ALERT_PATTERNS.filter((pattern) => pattern.test(line)).map(String),
];

const mark = (
  over: Partial<Record<keyof ClientTimingMark, unknown>> = {},
): Record<string, unknown> => ({
  mark: 'model.first_visible',
  ms: 2_400,
  delivery: 'aps_viewable',
  cache: 'cold',
  network: '4g',
  device: 'tablet',
  bytes: 2_900_000,
  resourceId: '0193a7c2-0000-7000-8000-0000000000e7',
  resourceVersion: 3,
  app: '1.4.0+3f999ed',
  ...over,
});

/** The string values of a JWT's payload: the user's id, name and address as the token carries them. */
function tokenValues(token: string): string[] {
  const payload = JSON.parse(
    Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  return Object.entries(payload)
    .filter(([key]) => !['iss', 'aud', 'ver', 'tid', 'scp', 'azp', 'roles'].includes(key))
    .map(([, value]) => value)
    .filter((value): value is string => typeof value === 'string' && value.length >= 3);
}

describe.skipIf(testDatabaseAdminUrl === undefined)('POST /v1/client-timings (P2-36a)', () => {
  let testDb: TestDatabase;
  let t: DbApp;
  /** What the caller is: the values that must never be written. */
  const callers = new Map<string, string[]>();
  const written: string[] = [];
  /**
   * The route's own limit (10 calls a minute per user) is a fixed window on Date.now(). Each test starts a minute
   * later than the last, so it has a fresh window for every user; inside a test the clock runs as usual.
   */
  const realNow = Date.now.bind(Date);
  let clockShift = 0;

  const send = (body: unknown, user = 'viewer', headers: Record<string, string> = {}) =>
    t.app.inject({
      method: 'POST',
      url: URL,
      payload: body as Record<string, unknown>,
      headers: {
        authorization: `Bearer ${t.tokens[user]}`,
        // A correlation id of the client's own: it may not be written either. No x-forwarded-for:
        // the dev sign-in of the test app refuses a request that does not look local (dev/local-request.hook.ts),
        // so the client address checked is the loopback one inject() uses.
        'x-correlation-id': 'c0ffee00-1111-4222-8333-444455556666',
        ...headers,
      },
    });

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    t = await createDbApp(testDb.adminUrl, {
      // The flood guards are not under test; the route's own limit is.
      RATE_LIMIT_USER_PER_MINUTE: '100000',
      RATE_LIMIT_IP_PER_MINUTE: '100000',
    });
    for (const user of Object.keys(t.tokens)) {
      const me = (await t.get('/v1/me', user)).json<{
        id: string;
        name: string | null;
        email: string | null;
      }>();
      callers.set(
        user,
        [me.id, me.name, me.email, ...tokenValues(t.tokens[user]!)].filter(
          (v): v is string => typeof v === 'string' && v.length >= 3,
        ),
      );
    }
  }, 180_000);

  beforeEach(() => {
    written.length = 0;
    clockShift += 61_000;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockShift);
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...parts: unknown[]) => {
        written.push(parts.map(String).join(' '));
      });
      vi.spyOn(Logger, level).mockImplementation((...parts: unknown[]) => {
        written.push(parts.map(String).join(' '));
      });
    }
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
        written.push(String(chunk));
        return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Every test: nothing written names a caller, its address or the correlation id it sent.
    const text = written.join('\n');
    for (const [user, values] of callers) {
      for (const value of values) expect(text, `${user}: ${value}`).not.toContain(value);
    }
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('c0ffee00-1111-4222-8333-444455556666');
    // And no metric line written holds a text an alert searches for.
    for (const line of written.filter((l) => l.includes(CLIENT_TIMING_METRIC))) {
      expect(alertHits(line), line).toEqual([]);
    }
  });

  afterAll(async () => {
    await t?.app.close();
    await testDb?.drop();
  });

  /** The metric lines written so far, parsed. */
  const metricLines = (): Record<string, unknown>[] =>
    written
      .filter((line) => line.includes(CLIENT_TIMING_METRIC))
      .map(
        (line) =>
          JSON.parse(line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1)) as Record<
            string,
            unknown
          >,
      );

  it('answers 204 with no body and writes one metric line per mark, with the fields of the mark only', async () => {
    const res = await send(
      { marks: [mark({ mark: 'model.open', ms: 0, bytes: 0 }), mark()] },
      'leadership',
    );
    expect(res.statusCode, res.body).toBe(204);
    expect(res.body).toBe('');
    expect(metricLines()).toEqual([
      {
        metric: CLIENT_TIMING_METRIC,
        mark: 'model.open',
        ms: 0,
        delivery: 'aps_viewable',
        cache: 'cold',
        network: '4g',
        device: 'tablet',
        app: '1.4.0+3f999ed',
        bytes: 0,
        resourceId: '0193a7c2-0000-7000-8000-0000000000e7',
        resourceVersion: 3,
      },
      expect.objectContaining({ mark: 'model.first_visible', ms: 2_400, bytes: 2_900_000 }),
    ]);
  });

  it('takes the once-a-session numbers and the bounds themselves', async () => {
    const res = await send({
      marks: [
        mark({ ms: 600_000, bytes: 2_147_483_647, fps: 240, usedMemoryMb: 16_384, quality: 1 }),
        mark({
          mark: 'plan.zoom',
          ms: 0,
          fps: 0,
          usedMemoryMb: 0,
          quality: 0,
          network: 'unknown',
          device: 'phone',
        }),
      ],
    });
    expect(res.statusCode, res.body).toBe(204);
    expect(metricLines()[0]).toMatchObject({ fps: 240, usedMemoryMb: 16_384, quality: 1 });
  });

  it('takes exactly 20 marks and refuses 21 and none', async () => {
    expect(
      (
        await send(
          { marks: Array.from({ length: CLIENT_TIMINGS_MAX_MARKS }, () => mark()) },
          'admin',
        )
      ).statusCode,
    ).toBe(204);
    expect(metricLines()).toHaveLength(CLIENT_TIMINGS_MAX_MARKS);
    written.length = 0;
    expect(
      (
        await send(
          { marks: Array.from({ length: CLIENT_TIMINGS_MAX_MARKS + 1 }, () => mark()) },
          'admin',
        )
      ).statusCode,
    ).toBe(422);
    expect((await send({ marks: [] }, 'admin')).statusCode).toBe(422);
    expect(metricLines()).toEqual([]);
  });

  it.each([
    ['an unknown field on the body', { marks: [mark()], userId: 'someone' }],
    [
      'an unknown field on a mark',
      { marks: [mark({ email: 'someone@example.invalid' } as never)] },
    ],
    ['a project name on a mark', { marks: [mark({ project: 'Tower A' } as never)] }],
    ['ms below 0', { marks: [mark({ ms: -1 })] }],
    ['ms over 600,000', { marks: [mark({ ms: 600_001 })] }],
    ['ms not whole', { marks: [mark({ ms: 12.5 })] }],
    ['ms as text', { marks: [mark({ ms: '100' })] }],
    ['bytes over 2,147,483,647', { marks: [mark({ bytes: 2_147_483_648 })] }],
    ['fps over 240', { marks: [mark({ fps: 241 })] }],
    ['usedMemoryMb over 16,384', { marks: [mark({ usedMemoryMb: 16_385 })] }],
    ['quality over 1', { marks: [mark({ quality: 1.01 })] }],
    ['resourceVersion 0', { marks: [mark({ resourceVersion: 0 })] }],
    ['resourceId not a UUID', { marks: [mark({ resourceId: 'Tower A model' })] }],
    ['an unknown mark', { marks: [mark({ mark: 'model.whatever' })] }],
    ['an unknown delivery', { marks: [mark({ delivery: 'blob_glb' })] }],
    ['an unknown cache', { marks: [mark({ cache: 'hot' })] }],
    ['an unknown network', { marks: [mark({ network: '5g' })] }],
    ['an unknown device', { marks: [mark({ device: 'watch' })] }],
    ['an app version with a space', { marks: [mark({ app: '1.0 beta' })] }],
    ['an app version with letters', { marks: [mark({ app: '1.4.0-beta' })] }],
    ['an app version with an underscore', { marks: [mark({ app: '1.4.0+3f999ed_1' })] }],
    ['an app version with a short commit', { marks: [mark({ app: '1.4.0+3f999e' })] }],
    ['an app version with upper-case hex', { marks: [mark({ app: '1.4.0+3F999ED' })] }],
    [
      'an app version with a commit over 40 digits',
      { marks: [mark({ app: `1.4.0+${'a'.repeat(41)}` })] },
    ],
    ['no app version', { marks: [mark({ app: undefined })] }],
    ['marks not a list', { marks: mark() }],
  ])('refuses %s with a 422 and writes no metric', async (_name, body) => {
    const res = await send(body, 'project_manager');
    expect(res.statusCode, res.body).toBe(422);
    expect(metricLines()).toEqual([]);
  });

  it('needs a valid token (401, nothing written)', async () => {
    const none = await t.app.inject({ method: 'POST', url: URL, payload: { marks: [mark()] } });
    expect(none.statusCode).toBe(401);
    const wrong = await send({ marks: [mark()] }, 'viewer', {
      authorization: 'Bearer not-a-token',
    });
    expect(wrong.statusCode).toBe(401);
    expect(metricLines()).toEqual([]);
  });

  it(`allows ${CLIENT_TIMINGS_MAX_PER_USER_PER_MINUTE} calls a minute per user, refused ones counted, then 429 with Retry-After`, async () => {
    // `site_user` is used by no other test of this file, so its count starts here.
    const user = 'site_user';
    expect((await send({ marks: [mark({ ms: -1 })] }, user)).statusCode).toBe(422);
    for (let i = 1; i < CLIENT_TIMINGS_MAX_PER_USER_PER_MINUTE; i++) {
      expect((await send({ marks: [mark()] }, user)).statusCode).toBe(204);
    }
    written.length = 0;
    const limited = await send({ marks: [mark()] }, user);
    expect(limited.statusCode).toBe(429);
    expect(limited.json<{ code: string }>().code).toBe('client_timings_rate_limited');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    // The marks of a refused call are not written.
    expect(metricLines()).toEqual([]);
    // Another user has a count of its own.
    expect((await send({ marks: [mark()] }, 'viewer')).statusCode).toBe(204);
  });
  describe('no mark can set off a log alert (review M1, Q718)', () => {
    it('reads the texts of the alerts from alerts.bicep', () => {
      expect(ALERT_TEXTS).toEqual(
        expect.arrayContaining([
          'audit.write_failed',
          'nexus.migrate.failed',
          'nexus.worker.heartbeat',
        ]),
      );
      expect(ALERT_TEXTS.length).toBeGreaterThanOrEqual(15);
      expect(ALERT_PATTERNS.length).toBeGreaterThanOrEqual(2);
    });

    it.each(ALERT_TEXTS)(
      'a mark whose app is %j is a 422, and nothing is written',
      async (text) => {
        const plain = await send({ marks: [mark({ app: text })] }, 'admin');
        expect(plain.statusCode, plain.body).toBe(422);
        const stamped = await send({ marks: [mark({ app: `1.4.0+${text}` })] }, 'admin');
        expect(stamped.statusCode, stamped.body).toBe(422);
        expect(metricLines()).toEqual([]);
      },
    );

    it('no field of a metric line can hold one', () => {
      // The fields a caller chooses freely are digits, dots, `+`, `-` and lower-case hex (app, resourceId, the
      // numbers); every alert text has a character outside that set, so no free field can hold a whole one.
      for (const text of ALERT_TEXTS) expect(/[^0-9a-f.+-]/.test(text), text).toBe(true);
      // Every fixed value, with every free field at its widest, in the line as it is written.
      const widest = {
        bytes: CLIENT_TIMING_MAX_BYTES,
        fps: CLIENT_TIMING_MAX_FPS,
        usedMemoryMb: CLIENT_TIMING_MAX_MEMORY_MB,
        quality: 0.999999,
        resourceId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
        resourceVersion: CLIENT_TIMING_MAX_RESOURCE_VERSION,
        app: `99999.99999.99999+${'f'.repeat(40)}`,
      };
      let lines = 0;
      for (const name of CLIENT_TIMING_MARKS)
        for (const delivery of MODEL_DELIVERIES)
          for (const cache of CLIENT_TIMING_CACHES)
            for (const network of CLIENT_TIMING_NETWORKS)
              for (const device of CLIENT_TIMING_DEVICES) {
                const line = JSON.stringify(
                  metricLine({
                    mark: name,
                    ms: CLIENT_TIMING_MAX_MS,
                    delivery,
                    cache,
                    network,
                    device,
                    ...widest,
                  }),
                );
                expect(alertHits(line), line).toEqual([]);
                lines++;
              }
      expect(lines).toBeGreaterThan(500);
      expect(
        alertHits(JSON.stringify({ metric: CLIENT_TIMING_DROPPED_METRIC, dropped: 1_000_000 })),
      ).toEqual([]);
    });
  });
});
