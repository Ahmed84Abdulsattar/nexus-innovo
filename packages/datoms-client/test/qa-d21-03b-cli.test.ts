import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redactFixtureEvents, type RawEventsList } from '../src/index.js';
import type * as RecordModule from '../scripts/record.js';
import { fixture } from './helpers.js';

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
  const opts = { withheldAssetIds: new Set(['46493']), knownAssetIds: new Set(['46493', '43512']) };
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

  it('with no known asset list given, an unknown asset is decided by the withheld ids only (documented)', () => {
    const out = one(ev({ entity_id: '99999' }), { withheldAssetIds: new Set(['46493']) } as never);
    expect(out['message']).toBe('Left the yard');
    expect((out['rule_params'] as { value: unknown }[])[0]!.value).toBe(25.205);
  });

  it('an empty known asset list redacts every asset event (record.ts passes one even when none is recorded)', () => {
    const out = one(ev({}), { withheldAssetIds: new Set(), knownAssetIds: new Set() });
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

  it('a site event keeps a plain message but loses one that looks like a position', () => {
    expect(
      one(ev({ entity_type: 'site', entity_id: '1270', message: 'Supply changed' }))['message'],
    ).toBe('Supply changed');
    expect(
      one(ev({ entity_type: 'site', entity_id: '1270', message: 'at 25.20481, 55.27083' }))[
        'message'
      ],
    ).toBe('');
  });

  it('an empty, missing or non-list body is returned unchanged and does not throw', () => {
    expect(redactFixtureEvents({ data: [] }, opts)).toEqual({ data: [] });
    expect(redactFixtureEvents({}, opts)).toEqual({});
    expect(redactFixtureEvents(null, opts)).toBeNull();
    expect(redactFixtureEvents({ data: null }, opts)).toEqual({ data: null });
  });
});
