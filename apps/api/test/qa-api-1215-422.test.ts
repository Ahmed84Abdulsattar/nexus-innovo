import type { AddressInfo } from 'node:net';
import { problemDetailsSchema } from '@nexus/shared';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFixture, DAY, type Fixture, P, type UserKey } from './qa-di-03-fixture.js';

/**
 * QA API-answers-1215, Q114: every 422 of the API's own checks beside a 422 of the zod schema on the SAME route and
 * the SAME field. The two must look alike to a client in everything but the text of `message`. The requests go over a
 * real socket with `fetch`, and the body is parsed with the shared schema, as the web does.
 */
const iso = (daysAgo: number): string => new Date(Date.now() - daysAgo * DAY).toISOString();
const q = (daysAgo: number): string => encodeURIComponent(iso(daysAgo));
const LONG = 'x'.repeat(5_000);

interface Answer {
  status: number;
  headers: Record<string, string>;
  keys: string[];
  problem: ReturnType<typeof problemDetailsSchema.parse>;
  text: string;
}
type Request = [url: string, body?: Record<string, unknown>];

describe.skipIf(testDatabaseAdminUrl === undefined)('QA 1215: own 422s and zod 422s', () => {
  let f: Fixture;
  let base: string;
  let asset: string;

  async function call([url, body]: Request, user: UserKey = 'admin'): Promise<Answer> {
    const res = await fetch(`${base}${url}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${f.tokens[user]}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const json = JSON.parse(text) as Record<string, unknown>;
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers),
      keys: Object.keys(json),
      problem: problemDetailsSchema.strict().parse(json),
      text,
    };
  }

  /** Everything a client can see, without the per-request id, the length, the date and the message text. */
  const shape = (a: Answer) => ({
    status: a.status,
    type: a.headers['content-type'],
    headers: Object.keys(a.headers).sort(),
    cache: a.headers['cache-control'],
    keys: a.keys,
    problem: {
      ...a.problem,
      correlationId: typeof a.problem.correlationId,
      // Zod may give two reasons for one field ("Invalid ISO datetime" and the bounds): one entry per field here.
      errors: [...new Set(a.problem.errors?.map((e) => `${Object.keys(e).join()} ${e.path}`))],
    },
  });

  beforeAll(async () => {
    f = await createFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
    asset = await f.addAsset({ project: P(1), name: 'QA 422' });
    await f.app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(f.app.getHttpServer().address() as AddressInfo).port}`;
  }, 180_000);
  afterAll(async () => {
    await f?.close();
  });

  const explorer = (extra: Record<string, unknown>): Record<string, unknown> => ({
    series: [{ assetId: asset, parameter: 'kw' }],
    from: iso(2),
    to: iso(1),
    ...extra,
  });
  const report = (extra: Record<string, unknown>): Record<string, unknown> => ({
    projectId: P(1),
    assetId: asset,
    context: 'device_card',
    description: 'QA',
    ...extra,
  });

  const ORDER = '`from` must be before `to`.';
  const atMost = (days: number): string => `The time range is at most ${days} days.`;
  const CURSOR = 'Invalid cursor.';

  /** [what, the own check, the zod twin, the field, the text]. Requests are built late: they need the asset. */
  const cases: [string, () => Request, () => Request, string, string][] = [
    ...(
      [
        ['/v1/events?', CURSOR],
        ['/v1/data-issues?', CURSOR],
        ['/v1/data-issues/mine?', CURSOR],
        ['/v1/admin/audit?', CURSOR],
        ['/v1/admin/integrations/runs?job=live_poll&', CURSOR],
        ['/v1/admin/users?', CURSOR],
        ['/v1/projects?', 'Invalid cursor for this sort.'],
        [`/v1/projects/${P(1)}/assets?`, CURSOR],
      ] as const
    ).map(([url, text]): [string, () => Request, () => Request, string, string] => [
      `${url} cursor`,
      () => [`${url}cursor=bm90LW91cnM`],
      () => [`${url}cursor=${LONG}`],
      'cursor',
      text,
    ]),
    ...(
      [
        ['/v1/events?', 92],
        ['/v1/data-issues?', 400],
        ['/v1/data-issues/mine?', 400],
        ['/v1/admin/audit?', 400],
        ['/v1/admin/integrations/runs?job=live_poll&', 92],
      ] as const
    ).flatMap(([url, max]): [string, () => Request, () => Request, string, string][] => [
      [
        `${url} order`,
        () => [`${url}from=${q(1)}&to=${q(3)}`],
        () => [`${url}from=${q(1)}&to=later`],
        'to',
        ORDER,
      ],
      [
        `${url} length, only from sent`,
        () => [`${url}from=${q(max + 1)}`],
        () => [`${url}from=long-ago`],
        'from',
        atMost(max),
      ],
    ]),
    ...['/v1/explorer/query', '/v1/explorer/export'].flatMap(
      (url): [string, () => Request, () => Request, string, string][] => [
        [
          `${url} range`,
          () => [url, explorer({ resolution: 'packet' })],
          () => [url, explorer({ resolution: 'packet', to: 'now' })],
          'to',
          'The range is too long for raw readings (at most 6 hours).',
        ],
        [
          `${url} retention`,
          () => [url, explorer({ resolution: '5m', from: iso(900), to: iso(899) })],
          () => [url, explorer({ resolution: '2m' })],
          'resolution',
          '5-minute data is not kept this far back; use 1h or 1d.',
        ],
        [
          `${url} compare`,
          () => [
            url,
            explorer({
              resolution: '1d',
              from: '2000-01-01T00:00:00Z',
              to: '2000-01-03T00:00:00Z',
              compare: 'previous_period',
            }),
          ],
          () => [url, explorer({ compare: 'last_year' })],
          'compare',
          'The compare range would start before 2000-01-01.',
        ],
      ],
    ),
    [
      'explorer points',
      () => [
        '/v1/explorer/query',
        explorer({
          series: Array.from({ length: 8 }, (_, i) => ({ assetId: asset, parameter: `p${i}` })),
          resolution: '5m',
          from: iso(6.9),
          to: iso(0),
          compare: 'previous_period',
        }),
      ],
      () => ['/v1/explorer/query', explorer({ series: [] })],
      'series',
      'Too many points: choose fewer series, a shorter range or a coarser resolution.',
    ],
    [
      'report parameter',
      () => ['/v1/data-issues', report({ parameterKey: 'nothing_like_it' })],
      () => ['/v1/data-issues', report({ parameterKey: '' })],
      'parameterKey',
      'Parameter not available for this asset.',
    ],
  ];

  it.each(cases)('%s', async (_name, own, twin, path, message) => {
    const [a, b] = [await call(own()), await call(twin())];
    expect(a.problem.errors, a.text).toEqual([{ path, message }]);
    expect(shape(b).problem.errors, b.text).toEqual([`path,message ${path}`]);
    expect(shape(a)).toEqual(shape(b));
    expect(a.status).toBe(422);
    expect(a.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(a.problem.detail).toBe('The request did not pass validation.');
    expect(a.problem).not.toHaveProperty('code');
    expect(a.problem.correlationId).toBeTruthy();
  });

  it('several wrong fields: the schema names them all at once, and the own checks wait until it passes', async () => {
    const paths = async (r: Request): Promise<string[]> => {
      const a = await call(r);
      expect(a.status, a.text).toBe(422);
      return [...new Set((a.problem.errors ?? []).map((e) => e.path))].sort();
    };
    expect(await paths([`/v1/events?limit=0&from=x&to=y&cursor=${LONG}`])).toEqual([
      'cursor',
      'from',
      'limit',
      'to',
    ]);
    // `from` after `to`, a foreign cursor AND a bad limit: only the schema's failure.
    const wrong = `from=${q(1)}&to=${q(3)}&cursor=bm90LW91cnM`;
    expect(await paths([`/v1/events?limit=0&${wrong}`])).toEqual(['limit']);
    // With the limit right, one own failure at a time, always the same one.
    for (const url of ['/v1/events?', '/v1/data-issues?', '/v1/data-issues/mine?']) {
      expect(await paths([`${url}${wrong}`]), url).toEqual(['cursor']);
      expect(await paths([`${url}from=${q(1)}&to=${q(3)}`]), url).toEqual(['to']);
    }
    expect(
      await paths([
        '/v1/explorer/query',
        explorer({ resolution: '2m', series: [], compare: 'x', from: 'y' }),
      ]),
    ).toEqual(['compare', 'from', 'resolution', 'series']);
    expect(
      await paths(['/v1/explorer/query', explorer({ series: [{ assetId: 'x', parameter: '' }] })]),
    ).toEqual(['series.0.assetId', 'series.0.parameter']);
  });

  it('no own check answers before the rights: 401, 403 and 404 keep their bodies, without `errors`', async () => {
    const before = await fetch(`${base}/v1/events?cursor=bm90LW91cnM`);
    expect(before.status).toBe(401);
    const forbidden = await call(['/v1/explorer/query', explorer({ from: iso(3_000) })], 'viewer');
    expect([forbidden.status, forbidden.problem.errors]).toEqual([403, undefined]);
    const audit = await call(['/v1/admin/audit?cursor=bm90LW91cnM'], 'leadership');
    expect([audit.status, audit.problem.errors]).toEqual([403, undefined]);
    for (const user of ['site_user', 'viewer'] as const) {
      // Not their project: the parameter is not looked at.
      const res = await call(['/v1/data-issues', report({ parameterKey: 'nothing' })], user);
      expect([res.status, res.problem.errors], user).toEqual([404, undefined]);
    }
  });
});
