import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { problemDetailsSchema } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertTimeRange, FieldErrorException } from '../src/common/http/field-error.js';
import { TooManyPointsError } from '../src/modules/trends/history-reader.js';
import { TrendsController } from '../src/modules/trends/trends.controller.js';
import { createHistoryFixture, DAY, type HistoryFixture, P1 } from './helpers/history-fixture.js';

/** Q114 (Ahmed 2026-12-15): the API's own 422 checks name the field and the reason, in the shape of a zod error. */

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const BETWEEN = 'Must be between 2000-01-01 and 2100-12-31.';
const ORDER = '`from` must be before `to`.';

/** The path and message of a thrown field error. */
function thrown(run: () => unknown): { path: string; message: string } {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FieldErrorException);
    const e = error as FieldErrorException;
    expect(e.getStatus()).toBe(422);
    return { path: e.path, message: e.message };
  }
  throw new Error('nothing was thrown');
}

describe('no bare 422 in the API source (Q114)', () => {
  it('UnprocessableEntityException is thrown only through field-error.ts (field) or problem-code.ts (code)', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.ts'),
    );
    expect(files.length).toBeGreaterThan(50);
    const found = files
      .filter((f) =>
        /UnprocessableEntityException|HttpStatus\.UNPROCESSABLE/.test(
          readFileSync(join(SRC, f), 'utf8'),
        ),
      )
      .map((f) => relative(SRC, join(SRC, f)).replaceAll('\\', '/'))
      .sort();
    expect(found).toEqual(['common/http/field-error.ts', 'common/http/problem-code.ts']);
  });
});

describe('assertTimeRange names a field the caller sent', () => {
  const T = Date.UTC(2026, 0, 10);
  const bounds = { min: Date.UTC(2000, 0, 1), max: Date.UTC(2101, 0, 1) - 1 };
  it.each([
    ['both sent', { from: 'x', to: 'x' }, 'to'],
    ['only from sent', { from: 'x' }, 'from'],
    ['only to sent', { to: 'x' }, 'to'],
  ])('%s', (_name, query, path) => {
    expect(thrown(() => assertTimeRange(query, T, T, 30))).toEqual({ path, message: ORDER });
    expect(thrown(() => assertTimeRange(query, T - 31 * DAY, T, 30))).toEqual({
      path,
      message: 'The time range is at most 30 days.',
    });
  });
  it('neither sent (a forged cursor window): the one cursor answer', () => {
    const invalid = { path: 'cursor', message: 'Invalid cursor.' };
    expect(thrown(() => assertTimeRange({}, T, T, 30))).toEqual(invalid);
    expect(thrown(() => assertTimeRange({}, T - 31 * DAY, T, 30))).toEqual(invalid);
    expect(thrown(() => assertTimeRange({}, 0, DAY, 30, bounds))).toEqual(invalid);
  });
  it('the bounds name the end that is outside, and a legal range passes', () => {
    const both = { from: 'x', to: 'x' };
    expect(
      thrown(() => assertTimeRange(both, bounds.min - 1, bounds.min + DAY, 30, bounds)),
    ).toEqual({ path: 'from', message: BETWEEN });
    expect(
      thrown(() => assertTimeRange(both, bounds.max - DAY, bounds.max + 1, 30, bounds)),
    ).toEqual({ path: 'to', message: BETWEEN });
    expect(() => assertTimeRange(both, T - 30 * DAY, T, 30, bounds)).not.toThrow();
  });
});

describe('GET /assets/{id}/trend', () => {
  it('too many points names `range`', async () => {
    const reader = {
      openAsset: () => Promise.resolve({ id: 'a', locationShown: true }),
      settings: () => Promise.resolve({ rollup5mDays: 60 }),
      parameterMeta: () => Promise.resolve(new Map()),
      points: () => Promise.reject(new TooManyPointsError()),
    };
    const error: unknown = await new TrendsController(reader as never)
      .trend({} as never, P1, { parameter: 'kw', range: 'day' } as never)
      .catch((e: unknown) => e);
    expect(
      thrown(() => {
        throw error;
      }),
    ).toEqual({ path: 'range', message: 'Too many points: choose a shorter range.' });
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)('422 of the service checks over HTTP', () => {
  let fx: HistoryFixture;
  let dg: string;

  beforeAll(async () => {
    fx = await createHistoryFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
    dg = fx.ids.dg;
  }, 180_000);
  afterAll(async () => {
    await fx?.close();
  });

  /** The whole body: the shape of a zod 422, the fixed detail and the one failure. */
  function expectFieldError(
    res: Awaited<ReturnType<HistoryFixture['get']>>,
    path: string,
    message: string,
  ): void {
    expect(res.statusCode, res.body).toBe(422);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = problemDetailsSchema.strict().parse(res.json());
    expect({ ...body, correlationId: undefined }).toEqual({
      type: 'about:blank',
      title: 'Unprocessable Entity',
      status: 422,
      detail: 'The request did not pass validation.',
      correlationId: undefined,
      errors: [{ path, message }],
    });
  }

  it('has the same shape as a zod validation error', async () => {
    const zod = await fx.get('/v1/events?limit=0');
    const own = await fx.get('/v1/events?cursor=bogus');
    expect(zod.statusCode).toBe(422);
    const shape = (res: typeof zod) => {
      const b = res.json<{ detail: string; errors: object[] }>();
      return [Object.keys(b), b.detail, b.errors.map((e) => Object.keys(e))];
    };
    expect(shape(own)).toEqual(shape(zod));
  });

  it('every list with a cursor names `cursor` and never echoes it', async () => {
    const spec = JSON.parse(
      readFileSync(fileURLToPath(new URL('../openapi.json', import.meta.url)), 'utf8'),
    ) as { paths: Record<string, { get?: { parameters?: { name: string }[] } }> };
    const lists = Object.entries(spec.paths)
      .filter(([, ops]) => ops.get?.parameters?.some((p) => p.name === 'cursor'))
      .map(([path]) => path);
    expect(lists.length).toBeGreaterThanOrEqual(17);
    for (const path of lists) {
      const url = path.replace('{projectId}', P1).replace('{assetId}', dg);
      const job = path.endsWith('/runs') ? 'job=live_poll&' : '';
      const res = await fx.get(`${url}?${job}cursor=Zm9yZ2VkLWN1cnNvcg`);
      expectFieldError(
        res,
        'cursor',
        path === '/v1/projects' ? 'Invalid cursor for this sort.' : 'Invalid cursor.',
      );
      expect(res.body, path).not.toContain('Zm9yZ2Vk');
    }
  });

  it('a well-formed cursor of other filters is the same error', async () => {
    const t = new Date(Date.now() - DAY);
    const cursor = Buffer.from(
      JSON.stringify({
        a: t.toISOString().replace('Z', '000Z'),
        i: P1,
        f: new Date(t.getTime() - DAY).toISOString(),
        t: new Date(t.getTime() + DAY / 2).toISOString(),
        h: '0123456789abcdef',
      }),
    ).toString('base64url');
    for (const url of [
      '/v1/events',
      `/v1/assets/${dg}/events`,
      '/v1/data-issues',
      '/v1/data-issues/mine',
    ]) {
      expectFieldError(await fx.get(`${url}?cursor=${cursor}`), 'cursor', 'Invalid cursor.');
    }
  });

  it('the time range of every list: order, length and bounds', async () => {
    const iso = (daysAgo: number) =>
      encodeURIComponent(new Date(Date.now() - daysAgo * DAY).toISOString());
    const urls: [string, number, boolean][] = [
      ['/v1/events?', 92, true],
      [`/v1/assets/${dg}/events?`, 92, true],
      ['/v1/data-issues?', 400, true],
      ['/v1/data-issues/mine?', 400, true],
      ['/v1/admin/audit?', 400, false],
      ['/v1/admin/integrations/runs?job=live_poll&', 92, false],
    ];
    for (const [url, max, bounded] of urls) {
      expectFieldError(await fx.get(`${url}from=${iso(1)}&to=${iso(2)}`), 'to', ORDER);
      expectFieldError(await fx.get(`${url}from=${iso(-1)}`), 'from', ORDER);
      const tooLong = `The time range is at most ${max} days.`;
      expectFieldError(await fx.get(`${url}from=${iso(max + 2)}&to=${iso(1)}`), 'to', tooLong);
      expectFieldError(await fx.get(`${url}from=${iso(max + 2)}`), 'from', tooLong);
      if (bounded) {
        expectFieldError(await fx.get(`${url}to=2000-01-02T00:00:00Z`), 'to', BETWEEN);
      }
    }
  });

  it('the explorer: range, retention, points and compare, for the query and the export', async () => {
    // One clock for both ends: with two `Date.now()` calls, `at(7)` to `at(0)` is 7 days and 1 ms when the
    // millisecond turns between them, and the API then answers "range too long" instead of "too many points".
    const now = Date.now();
    const at = (daysAgo: number) => new Date(now - daysAgo * DAY).toISOString();
    const series = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ assetId: dg, parameter: i === 0 ? 'kw' : `p${i}` }));
    const one = { series: series(1) };
    const cases: [Record<string, unknown>, string, string][] = [
      [
        { ...one, resolution: 'packet', from: at(1), to: at(0) },
        'to',
        'The range is too long for raw readings (at most 6 hours).',
      ],
      [
        { ...one, resolution: '5m', from: at(8), to: at(0) },
        'to',
        'The range is too long for 5-minute data (at most 7 days).',
      ],
      [
        { ...one, resolution: '1h', from: at(91), to: at(0) },
        'to',
        'The range is too long for hourly data (at most 90 days).',
      ],
      [
        { ...one, from: at(1_831), to: at(0) },
        'to',
        'The range is too long for daily data (at most 1830 days).',
      ],
      [
        { ...one, resolution: '5m', from: at(70), to: at(69) },
        'resolution',
        '5-minute data is not kept this far back; use 1h or 1d.',
      ],
      [
        { ...one, resolution: 'packet', from: at(100), to: at(99.9) },
        'resolution',
        'Raw readings are not kept this far back; use a coarser resolution.',
      ],
      [
        {
          ...one,
          resolution: '1d',
          from: '2000-01-02T00:00:00Z',
          to: '2000-01-10T00:00:00Z',
          compare: 'previous_period',
        },
        'compare',
        'The compare range would start before 2000-01-01.',
      ],
    ];
    for (const [body, path, message] of cases) {
      expectFieldError(await fx.post('/v1/explorer/query', body), path, message);
      expectFieldError(await fx.post('/v1/explorer/export', body), path, message);
    }
    // 8 series x 2 x 2,016 buckets: over the 30,000 points of a query.
    expectFieldError(
      await fx.post('/v1/explorer/query', {
        series: series(8),
        resolution: '5m',
        from: at(7),
        to: at(0),
        compare: 'previous_period',
      }),
      'series',
      'Too many points: choose fewer series, a shorter range or a coarser resolution.',
    );
  });

  it('an unknown asset or project stays the plain 404: no field error says that it exists', async () => {
    for (const url of [
      `/v1/projects/${fx.ids.otherProject}/assets?cursor=bogus`,
      `/v1/events?projectId=${fx.ids.otherProject}&cursor=bogus`,
      `/v1/data-issues?projectId=${fx.ids.otherProject}&cursor=bogus`,
    ]) {
      const res = await fx.get(url, 'project_manager');
      expect(res.statusCode, url).toBe(404);
      expect(res.json()).not.toHaveProperty('errors');
    }
  });
});
