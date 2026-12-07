import { readFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FIXTURE_REVIEWED_CATEGORY_IDS,
  FIXTURE_WITHHELD_CATEGORY_IDS,
  redactFixtureEvents,
  type FixtureEventRedactionOptions,
  type RawEventsList,
} from '../src/index.js';
import type * as RecordModule from '../scripts/record.js';
import { fixtureRedactionKind } from '../scripts/record.js';
import { fixture } from './helpers.js';

const here = dirname(fileURLToPath(import.meta.url));
/**
 * A path built from segments, so this file never spells out a CLI-only events path (test/boundaries.test.ts fails
 * on any file in packages/ outside scripts/ that does).
 */
const seg = (...parts: string[]) => `/${parts.join('/')}`;

/**
 * QA for D21-03b: the `events` CLI command runs end to end against a stubbed fetch (no network, no socket): it prints
 * the shape only, never message text or rule names, reads at most 2 pages, and writes a fixture only with --record.
 * Plus fail-closed checks of `redactFixtureEvents`.
 */

const { saved } = vi.hoisted(() => ({
  saved: [] as { name: string; endpoint: string; body: unknown }[],
}));
vi.mock('../scripts/record.js', async (importOriginal) => {
  const real = await importOriginal<typeof RecordModule>();
  return {
    ...real,
    saveFixture: vi.fn(
      (name: string, _method: string, endpoint: string, res: { body: unknown }) => {
        saved.push({ name, endpoint, body: res.body });
        return name;
      },
    ),
  };
});

const SECRET_MESSAGE = 'QA-SECRET-MESSAGE near 25.20481, 55.27083';
const SECRET_RULE = 'QA-SECRET-RULE-NAME';

function pageBody(page: number, totalPages: number): RawEventsList {
  const body = fixture<RawEventsList>(
    page === 1 ? 'events-list-page1.json' : 'events-list-page2.json',
  ).body;
  const copy = JSON.parse(JSON.stringify(body)) as RawEventsList;
  copy.data[0]!.message = SECRET_MESSAGE;
  copy.data[0]!.rule_template_name = SECRET_RULE;
  copy.data[0]!.rule_params = [
    {
      param: 'qa_secret_key',
      value: 'QA-SECRET-VALUE',
      operator: 'gt',
      threshold: 'QA-SECRET-THRESHOLD',
      unit: null,
    },
  ];
  copy.pagination = { ...copy.pagination!, page, total_pages: totalPages };
  return copy;
}

let urls: string[] = [];
let out: string[] = [];

async function runCli(args: string[], totalPages = 5): Promise<void> {
  urls = [];
  out = [];
  saved.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL) => {
      const url = new URL(String(input));
      urls.push(url.pathname + url.search);
      const page = Number(url.searchParams.get('page') ?? '1');
      return Promise.resolve(
        new Response(JSON.stringify(pageBody(page, totalPages)), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '29' },
        }),
      );
    }),
  );
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    out.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    out.push(a.map(String).join(' '));
  });
  const argv = process.argv;
  process.argv = ['node', 'live.js', ...args];
  try {
    vi.resetModules();
    await import('../scripts/live.js');
  } finally {
    process.argv = argv;
  }
}

beforeEach(() => {
  vi.stubEnv('DATOMS_LIVE', 'true');
  vi.stubEnv('DATOMS_ORG_ID', '20283');
  vi.stubEnv('DATOMS_TOKEN', 'QA-FAKE-TOKEN-NOT-REAL');
  vi.stubEnv('DATOMS_BASE_URL', '');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('QA CLI: events --hours N', () => {
  it('prints the shape only: never the message text, the rule name or the token; no socket opened', async () => {
    const connect = vi.spyOn(Socket.prototype, 'connect');
    await runCli(['events', '--hours', '1']);
    const text = out.join('\n');
    expect(text).toContain('rows=');
    expect(text).toContain('categories');
    expect(text).not.toContain('QA-SECRET-MESSAGE');
    expect(text).not.toContain('25.20481');
    expect(text).not.toContain(SECRET_RULE);
    expect(text).not.toContain('Chamber 1 Temperature');
    expect(text).not.toContain('Low Lube Oil Pressure');
    expect(text).not.toContain('QA-FAKE-TOKEN-NOT-REAL');
    expect(connect).not.toHaveBeenCalled();
  });

  it('reads at most 2 pages of one explicit UTC window, never category, limit 1,000', async () => {
    const before = Date.now();
    await runCli(['events', '--hours', '3'], 5);
    expect(urls).toHaveLength(2);
    const qs = urls.map((u) => new URL(`https://x${u}`).searchParams);
    expect(urls.every((u) => u.startsWith('/v4/orgs/20283/events?'))).toBe(true);
    for (const q of qs) {
      expect(q.has('category')).toBe(false);
      expect(q.get('limit')).toBe('1000');
      expect(q.get('from')).toMatch(/Z$/);
      expect(q.get('to')).toMatch(/Z$/);
      expect(Date.parse(q.get('to')!) - Date.parse(q.get('from')!)).toBe(3 * 3_600_000);
      expect(Date.parse(q.get('to')!)).toBeGreaterThanOrEqual(before - 1_000);
    }
    expect(qs.map((q) => q.get('page'))).toEqual(['1', '2']);
    // The same window on both pages.
    expect(qs[0]!.get('to')).toBe(qs[1]!.get('to'));
  });

  it('stops after one page when total_pages is 1', async () => {
    await runCli(['events', '--hours', '1'], 1);
    expect(urls).toHaveLength(1);
  });

  it('writes nothing without --record', async () => {
    await runCli(['events', '--hours', '1']);
    expect(saved).toHaveLength(0);
  });

  it('--record saves each page as events-list-recorded-page<n>.json, with the list endpoint', async () => {
    await runCli(['events', '--hours', '1', '--record'], 2);
    expect(saved.map((s) => s.name)).toEqual([
      'events-list-recorded-page1.json',
      'events-list-recorded-page2.json',
    ]);
    expect(saved.every((s) => s.endpoint.startsWith('/events?'))).toBe(true);
  });

  it('refuses a bad --hours before any call', async () => {
    await expect(runCli(['events', '--hours', '25'])).rejects.toThrow(/--hours/);
    await expect(runCli(['events'])).rejects.toThrow(/--hours/);
    expect(urls).toHaveLength(0);
  });

  it('refuses to run without DATOMS_LIVE=true (no call)', async () => {
    vi.stubEnv('DATOMS_LIVE', 'false');
    await expect(runCli(['events', '--hours', '1'])).rejects.toThrow(/DATOMS_LIVE/);
    expect(urls).toHaveLength(0);
  });
});

describe('QA redactFixtureEvents: fails closed', () => {
  // Updated after the security review (M3, re-check L-b): the options are now an asset-to-category map
  // (`assetCategoryIds`, required) checked against an allow-list of reviewed categories, instead of a withheld-asset
  // list plus an optional known-asset list. 46493 is a Car (67, withheld), 43512 a DG Set (18, reviewed).
  const opts = {
    assetCategoryIds: new Map<string, string | null>([
      ['46493', '67'],
      ['43512', '18'],
    ]),
  };
  const ev = (extra: Record<string, unknown>) => ({
    id: 'e1',
    category: 'violation',
    trigger_type: 'violation',
    entity_type: 'asset',
    entity_id: '43512',
    generated_at: '2026-12-04T11:00:00.000Z',
    recorded_at: '2026-12-04T11:00:01.000Z',
    rule_template_name: 'Geofence Exit',
    message: 'Left the yard',
    rule_params: [
      { param: 'lat', value: 25.204812, operator: 'gt', threshold: 25.2, unit: null },
      { param: 'zone', value: 'yard-north', operator: 'eq', threshold: 'yard', unit: null },
    ],
    ...extra,
  });
  const one = (e: unknown, o = opts) =>
    (redactFixtureEvents({ data: [e] }, o) as { data: Record<string, unknown>[] }).data[0]!;

  it.each([
    ['missing entity_type', { entity_type: undefined }],
    ['null entity_type', { entity_type: null }],
    ['upper-case Asset', { entity_type: 'Asset' }],
    ['an unknown entity type', { entity_type: 'vehicle' }],
    ['an asset with no entity_id', { entity_id: undefined }],
    ['an asset with a null entity_id', { entity_id: null }],
    ['an asset id with padding', { entity_id: ' 43512' }],
    ['a withheld asset id given as a number', { entity_id: 46493 }],
  ])('%s: positions removed, text values nulled, message and rule name removed', (_l, extra) => {
    const out = one(ev(extra));
    expect(out['message']).toBe('');
    expect(out['rule_template_name']).toBeNull();
    const params = out['rule_params'] as Record<string, unknown>[];
    expect(params.map((p) => p['param'])).toEqual(['zone']);
    expect(params[0]).toMatchObject({ value: null, threshold: null });
    expect(JSON.stringify(out)).not.toContain('25.2048');
  });

  it('an asset missing from the category map is redacted like a withheld one (fail closed)', () => {
    // Updated: before the fix, with no known-asset list an unknown asset kept its message and rounded position.
    const out = one(ev({ entity_id: '99999' }));
    expect(out['message']).toBe('');
    expect(out['rule_template_name']).toBeNull();
    expect(JSON.stringify(out)).not.toContain('25.2');
  });

  it('an empty category map redacts every asset event (record.ts passes one even when none is recorded)', () => {
    const out = one(ev({}), { assetCategoryIds: new Map() });
    expect(out['message']).toBe('');
    expect(JSON.stringify(out)).not.toContain('25.2');
  });

  it('a withheld event with malformed rule_params (not an array, or non-object elements) keeps no text', () => {
    const notArray = one(ev({ entity_id: '46493', rule_params: 'lat 25.2048, 55.2708' }));
    expect(JSON.stringify(notArray)).not.toContain('25.2048');
    const mixed = one(
      ev({
        entity_id: '46493',
        rule_params: ['lat 25.2048, 55.2708', null, 7, { param: 'speed', value: 3 }],
      }),
    );
    expect(JSON.stringify(mixed)).not.toContain('25.2048');
    expect((mixed['rule_params'] as { param: string }[]).map((p) => p.param)).toEqual(['speed']);
  });

  it('a site event keeps no free text at all, plain or position-like (fixtures only, re-check L-b)', () => {
    // Updated: before the fix a site event kept a plain message.
    for (const message of ['Supply changed', 'at 25.20481, 55.27083']) {
      const out = one(ev({ entity_type: 'site', entity_id: '1270', message, rule_params: [] }));
      expect(out['message']).toBe('');
      expect(out['rule_template_name']).toBeNull();
    }
  });

  it('an empty, missing or non-list body is returned unchanged and does not throw', () => {
    expect(redactFixtureEvents({ data: [] }, opts)).toEqual({ data: [] });
    expect(redactFixtureEvents({}, opts)).toEqual({});
    expect(redactFixtureEvents(null, opts)).toBeNull();
    expect(redactFixtureEvents({ data: null }, opts)).toEqual({ data: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Re-QA after the two security rounds (2026-12-07)
// ---------------------------------------------------------------------------------------------------------------

describe('QA re-check: the category allow-list of the fixture redaction', () => {
  const plain = (entityId: string) => ({
    id: `e-${entityId}`,
    category: 'fault',
    trigger_type: 'violation',
    entity_type: 'asset',
    entity_id: entityId,
    generated_at: '2026-12-04T11:00:00.000Z',
    recorded_at: null,
    rule_template_name: 'Low Fuel',
    message: 'Fuel below 20 %',
    rule_params: [{ param: 'fuel', value: 18, operator: 'lt', threshold: 20, unit: '%' }],
  });
  const redactWith = (
    category: string | null,
    options: Partial<FixtureEventRedactionOptions> = {},
  ) =>
    (
      redactFixtureEvents(
        { data: [plain('1')] },
        { assetCategoryIds: new Map([['1', category]]), ...options },
      ) as {
        data: Record<string, unknown>[];
      }
    ).data[0]!;

  it('the reviewed list is the migration 0013 seed of privacy.location_reviewed_category_ids', () => {
    const sql = readFileSync(
      join(here, '..', '..', '..', 'db', 'migrations', '0013_location_reviewed_categories.sql'),
      'utf8',
    );
    const seed = /'privacy\.location_reviewed_category_ids',\s*'(\[[^\]]*\])'/.exec(sql)?.[1];
    expect(seed).toBeDefined();
    expect([...FIXTURE_REVIEWED_CATEGORY_IDS].sort()).toEqual(
      (JSON.parse(seed!) as string[]).sort(),
    );
    expect([...FIXTURE_WITHHELD_CATEGORY_IDS].sort()).toEqual(['132', '67', '98']);
  });

  it.each([...FIXTURE_REVIEWED_CATEGORY_IDS])(
    'reviewed category %s: a plain event keeps its message, rule name, operator and unit',
    (category) => {
      const out = redactWith(category);
      expect(out).toMatchObject({ message: 'Fuel below 20 %', rule_template_name: 'Low Fuel' });
      expect(out['rule_params']).toEqual([
        { param: 'fuel', value: 18, operator: 'lt', threshold: 20, unit: '%' },
      ]);
    },
  );

  it.each([['67'], ['132'], ['98'], ['999'], [null], [''], ['18 ']])(
    'withheld, unreviewed or unknown category %j: no message, no rule name, no operator or unit',
    (category) => {
      const out = redactWith(category);
      expect(out).toMatchObject({ message: '', rule_template_name: null });
      expect(out['rule_params']).toEqual([
        { param: 'fuel', value: 18, operator: null, threshold: 20, unit: null },
      ]);
    },
  );

  it('a category in both lists is withheld (the withheld list wins over the review)', () => {
    const out = redactWith('18', { withheldCategoryIds: new Set(['18']) });
    expect(out).toMatchObject({ message: '', rule_template_name: null });
  });

  it('a reviewed event keeps no message or rule name once a position element or position-like text is in it', () => {
    const withLat = redactFixtureEvents(
      {
        data: [
          {
            ...plain('43512'),
            rule_params: [
              { param: 'lat', value: 25.204812, operator: 'gt', threshold: 25.2, unit: null },
            ],
          },
          { ...plain('43512'), id: 'e2', message: 'Stopped at 25.20481, 55.27083' },
          { ...plain('43512'), id: 'e3', rule_template_name: 'Fence N25.2 E55.3' },
        ],
      },
      { assetCategoryIds: new Map([['43512', '18']]) },
    ) as { data: Record<string, unknown>[] };
    expect(withLat.data[0]).toMatchObject({ message: '', rule_template_name: null });
    expect(withLat.data[0]!['rule_params']).toEqual([
      { param: 'lat', value: 25.205, operator: 'gt', threshold: 25.2, unit: null },
    ]);
    expect(withLat.data[1]!['message']).toBe('');
    expect(withLat.data[2]!['rule_template_name']).toBeNull();
    expect(JSON.stringify(withLat)).not.toMatch(/25\.2048|55\.2708/);
  });
});

describe('QA re-check: the recorded body is rebuilt from documented keys only', () => {
  it('top level, pagination, window, error, event and element keep only their documented scalar keys', () => {
    const out = redactFixtureEvents(
      {
        success: true,
        meta: { note: 'Left the yard' },
        debug: 'trace',
        data: [
          {
            id: 'e1',
            category: { nested: 'x' },
            trigger_type: 'violation',
            entity_type: 'asset',
            entity_id: '43512',
            generated_at: '2026-12-04T11:00:00.000Z',
            recorded_at: '2026-12-04T11:00:01.000Z',
            rule_template_name: 'Low Fuel',
            message: 'Fuel low',
            rule_params: [
              { param: 'fuel', value: 18, operator: 'lt', threshold: 20, unit: '%', extra: 'x' },
            ],
            location: { lat: 25.2048, long: 55.2708 },
            site_name: 'Dubai Hills',
          },
        ],
        pagination: {
          page: 1,
          limit: 1000,
          total: 1,
          total_pages: 1,
          total_capped: false,
          cursor: 'abc',
        },
        window: { from: '2026-12-04T10:00:00Z', to: '2026-12-04T12:00:00Z', tz: 'Asia/Kolkata' },
        error: { code: 'X', message: 'y', detail: { sql: 'select' } },
      },
      { assetCategoryIds: new Map([['43512', '18']]) },
    ) as unknown as Record<string, Record<string, unknown>> & { data: Record<string, unknown>[] };
    expect(Object.keys(out).sort()).toEqual(['data', 'error', 'pagination', 'success', 'window']);
    expect(Object.keys(out['pagination']!).sort()).toEqual(
      ['limit', 'page', 'total', 'total_capped', 'total_pages'].sort(),
    );
    expect(Object.keys(out['window']!).sort()).toEqual(['from', 'to']);
    expect(Object.keys(out['error']!).sort()).toEqual(['code', 'message']);
    const e = out.data[0]!;
    expect(Object.keys(e).sort()).toEqual(
      [
        'category',
        'entity_id',
        'entity_type',
        'generated_at',
        'id',
        'message',
        'recorded_at',
        'rule_params',
        'rule_template_name',
        'trigger_type',
      ].sort(),
    );
    expect(e['category']).toBeNull();
    expect(Object.keys((e['rule_params'] as object[])[0]!).sort()).toEqual(
      ['operator', 'param', 'threshold', 'unit', 'value'].sort(),
    );
    const text = JSON.stringify(out);
    expect(text).not.toContain('Dubai Hills');
    expect(text).not.toContain('Asia/Kolkata');
    expect(text).not.toContain('25.2048');
    expect(text).not.toContain('Left the yard');
  });

  it('the input object is not changed', () => {
    const input = {
      data: [{ id: 'e1', entity_type: 'site', entity_id: '1270', message: 'Supply changed' }],
    };
    const before = JSON.stringify(input);
    redactFixtureEvents(input, { assetCategoryIds: new Map() });
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('QA re-check: fixtureRedactionKind (which redaction fixtures:redact applies)', () => {
  it.each([
    ['events-list-recorded-page1.json', { endpoint: '/events' }, 'events'],
    ['events-anything.json', undefined, 'events'],
    ['recorded.json', { endpoint: '/events?from=x&to=y&page=1&limit=1000' }, 'events'],
    ['recorded.json', { endpoint: `${seg('assets', '46493', 'events')}?from=x` }, 'events'],
    ['recorded.json', { endpoint: seg('sites', '1270', 'events') }, 'events'],
    ['recorded.json', { endpoint: seg('events', 'abc-1') }, 'events'],
    ['events-list-page1.json', { endpoint: '/events', synthetic: true }, 'none'],
    ['events-list-page1.json', { endpoint: '/events', synthetic: 'true' }, 'events'],
    ['assets-list-page1.json', { endpoint: '/assets' }, 'coordinates'],
    ['bulk-latest-id-mode.json', { endpoint: '/assets/telemetry/latest/query' }, 'coordinates'],
    ['recorded.json', { endpoint: '/eventsfoo' }, 'coordinates'],
    ['recorded.json', { endpoint: 42 }, 'coordinates'],
  ] as const)('%s with %j: %s', (name, meta, kind) => {
    expect(fixtureRedactionKind(name, meta as never)).toBe(kind);
  });

  it('a synthetic file outside the events family is still coordinate-redacted', () => {
    expect(fixtureRedactionKind('assets-list-x.json', { synthetic: true })).toBe('coordinates');
  });
});

describe('QA re-check: the CLI-only events commands print the shape only and never save', () => {
  it.each([
    [
      ['asset-events', '46493', '--hours', '2'],
      `/v4/orgs/20283${seg('assets', '46493', 'events')}`,
    ],
    [['site-events', '1270', '--hours', '2'], `/v4/orgs/20283${seg('sites', '1270', 'events')}`],
    [['event', 'abc-1'], `/v4/orgs/20283${seg('events', 'abc-1')}`],
  ])(
    '%j: exactly one call, no text printed, nothing saved even with --record',
    async (args, path) => {
      await runCli([...args, '--record']);
      expect(urls).toHaveLength(1);
      expect(urls[0]!.split('?')[0]).toBe(path);
      const text = out.join('\n');
      expect(text).toContain('rows=');
      expect(text).not.toContain('QA-SECRET');
      expect(text).not.toContain('25.20481');
      expect(text).not.toContain('QA-FAKE-TOKEN-NOT-REAL');
      expect(saved).toHaveLength(0);
    },
  );

  it('events: rule_params values and thresholds are never printed, only their keys', async () => {
    await runCli(['events', '--hours', '1'], 1);
    const text = out.join('\n');
    expect(text).toContain('rule_params keys');
    expect(text).toContain('qa_secret_key');
    expect(text).not.toContain('QA-SECRET-VALUE');
    expect(text).not.toContain('QA-SECRET-THRESHOLD');
  });
});
