import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawSitesList } from '../src/index.js';
import type * as RecordModule from '../scripts/record.js';
import { serializeFixture } from '../scripts/record.js';
import { fixture } from './helpers.js';

/**
 * QA for D21-06b: the `sites [--record]` CLI command, run in-process against a fetch stub that serves the committed
 * synthetic List Sites fixtures (no network, no socket, an obviously fake token). It reads at most 2 pages and prints
 * only counts, field names and pagination: never a site id, name, type name or position.
 */

const { saved } = vi.hoisted(() => ({
  saved: [] as { name: string; method: string; endpoint: string; res: unknown }[],
}));
vi.mock('../scripts/record.js', async (importOriginal) => {
  const real = await importOriginal<typeof RecordModule>();
  return {
    ...real,
    saveFixture: vi.fn((name: string, method: string, endpoint: string, res: unknown) => {
      saved.push({ name, method, endpoint, res });
      return name;
    }),
  };
});

const SECRET_NAME = 'QA-SECRET-SITE-NAME';
const SECRET_TYPE = 'QA-SECRET-TYPE-NAME';
const SECRET_ID = 'qa-secret-id-77';
const LAT = 24.123456;
const LON = 54.654321;

/** The fixture page `p` (1 or 2), with a secret row added, reporting `totalPages` pages. */
function pageBody(p: number, totalPages: number): RawSitesList {
  const base = fixture<RawSitesList>(
    p === 1 ? 'sites-list-page1.json' : 'sites-list-page2.json',
  ).body;
  const copy = JSON.parse(JSON.stringify(base)) as RawSitesList;
  copy.data.push({
    id: SECRET_ID,
    name: SECRET_NAME,
    category_id: 3,
    category_name: SECRET_TYPE,
    latitude: LAT,
    longitude: LON,
  });
  copy.pagination = { ...copy.pagination!, page: p, total_pages: totalPages };
  return copy;
}

let urls: string[] = [];
let out: string[] = [];

async function runCli(
  args: string[],
  reply: (page: number) => { status: number; body: unknown } = (p) => ({
    status: 200,
    body: pageBody(p, 5),
  }),
): Promise<void> {
  urls = [];
  out = [];
  saved.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL) => {
      const url = new URL(String(input));
      urls.push(url.pathname + url.search);
      const r = reply(Number(url.searchParams.get('page') ?? '1'));
      return Promise.resolve(
        new Response(JSON.stringify(r.body), {
          status: r.status,
          headers: {
            'content-type': 'application/json',
            'x-ratelimit-limit': '60',
            'x-ratelimit-remaining': '58',
          },
        }),
      );
    }),
  );
  const capture = (...a: unknown[]) => {
    out.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  };
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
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

describe('QA CLI: sites', () => {
  it('reads at most 2 pages of 1,000 although DATOMS reports 5; no socket; nothing saved without --record', async () => {
    const connect = vi.spyOn(Socket.prototype, 'connect');
    await runCli(['sites']);
    expect(urls.map((u) => u.replace(/^.*\/orgs\/20283/, ''))).toEqual([
      '/sites?page=1&limit=1000',
      '/sites?page=2&limit=1000',
    ]);
    expect(saved).toEqual([]);
    expect(connect).not.toHaveBeenCalled();
  });

  it('prints counts, field names and pagination only: no id, name, type name, position or token', async () => {
    await runCli(['sites']);
    const text = out.join('\n');
    // Page 1: 4 fixture rows + 1 secret row, none invalid; 2 with a position (4133, 4127) + the secret one.
    expect(text).toContain('rows=5 mapped=5 invalid=0 withType=4 withPosition=3');
    expect(text).toContain('"total":5');
    expect(text).toContain('site fields');
    for (const k of [
      '"id"',
      '"name"',
      '"category_id"',
      '"category_name"',
      '"latitude"',
      '"longitude"',
    ]) {
      expect(text).toContain(k);
    }
    for (const secret of [
      SECRET_NAME,
      SECRET_TYPE,
      SECRET_ID,
      String(LAT),
      String(LON),
      'GHAFWOODS',
      'Pune WTP',
      'Water Treatment Plant',
      '4127',
      '1270',
      '18.52',
      '73.857',
      'QA-FAKE-TOKEN-NOT-REAL',
    ]) {
      expect(text, secret).not.toContain(secret);
    }
  });

  it('stops after page 1 when DATOMS reports one page', async () => {
    await runCli(['sites'], (p) => ({ status: 200, body: pageBody(p, 1) }));
    expect(urls).toHaveLength(1);
  });

  it('a 403 is one call, then stops', async () => {
    await runCli(['sites'], () => ({
      status: 403,
      body: fixture('sites-403.json').body,
    }));
    expect(urls).toHaveLength(1);
    expect(out.join('\n')).toContain('HTTP 403');
    expect(out.join('\n')).toContain('error=FORBIDDEN');
  });

  it('--record saves each page (at most 2) as sites-list-recorded-page<n>.json through the site redaction path', async () => {
    await runCli(['sites', '--record']);
    expect(saved.map((s) => [s.name, s.method, s.endpoint])).toEqual([
      ['sites-list-recorded-page1.json', 'GET', '/sites?page=1&limit=1000'],
      ['sites-list-recorded-page2.json', 'GET', '/sites?page=2&limit=1000'],
    ]);
    // What the real saveFixture would write for page 1: rebuilt rows, positions at 3 decimals, type 67 kept.
    const s = saved[0]!;
    const file = JSON.parse(
      serializeFixture('GET', s.endpoint, s.res as never, 'QA-FAKE-TOKEN-NOT-REAL'),
    ) as { meta: Record<string, unknown>; body: { data: Record<string, unknown>[] } };
    expect(file.meta['endpoint']).toBe('/sites');
    const secret = file.body.data.find((r) => r['id'] === SECRET_ID)!;
    expect(secret).toMatchObject({ latitude: 24.123, longitude: 54.654 });
    expect(file.body.data.find((r) => r['id'] === '4133')).toMatchObject({
      category_id: 67,
      latitude: 18.6,
      longitude: 73.8,
    });
    expect(JSON.stringify(file)).not.toContain('QA-FAKE-TOKEN-NOT-REAL');
  });

  it('refuses to run without DATOMS_LIVE=true and makes no request', async () => {
    vi.stubEnv('DATOMS_LIVE', 'false');
    await expect(runCli(['sites'])).rejects.toThrow(/DATOMS_LIVE/);
    expect(urls).toEqual([]);
  });
});
