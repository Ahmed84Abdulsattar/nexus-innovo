import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatomsConfig, type DatomsConfig } from './config.js';
import {
  ASSET_LIST_PATH,
  BULK_LATEST_PATH,
  EVENTS_LIST_PATH,
  LIFECYCLE_QUERY_PARAM,
  SITES_LIST_PATH,
  assetListForLifecycle,
  bulkRowId,
  deactivatedAssetIds,
  eventsFixtureAnswer,
  eventsPageOf,
  noDataRow,
  parseBulkRequest,
  sitesFixtureAnswer,
  sitesPageOf,
  withoutRows,
  type RawAssetList,
  type RawBulkResponse,
  type RawEventsList,
  type RawSitesList,
} from './mapping.js';

/**
 * Fixture mode (DATOMS_LIVE=false): the same DatomsClient / DatomsApi code runs, but the `fetch`
 * behind it answers from the recorded responses in `fixtures/`. No network, no token. The fixtures
 * are real DATOMS bodies with tokens and headers removed (docs/07 section 4 item 9). Raw field
 * names are read through helpers in mapping.ts, never here.
 */

/** The `fixtures/` folder of this package (next to `src/` and `dist/`). */
export function fixturesDir(): string {
  return fileURLToPath(new URL('../fixtures/', import.meta.url));
}

/** A config that passes `assertLive` but holds no secret. Only usable with `createFixtureFetch`. */
export function createFixtureConfig(): DatomsConfig {
  return createDatomsConfig({ orgId: '0', token: 'fixture-no-secret', live: true });
}

interface Recorded<T> {
  meta?: {
    /** HTTP status of the recording (the events 403 fixture is a refusal); 200 when absent. */
    status?: number;
    rateLimit?: { unit?: string; limit?: string; remaining?: string; reset?: string };
  };
  body: T;
}

/** A plain fixture file name: letters, digits, `.`, `_`, `-`, ending in `.json`; no folder, no `..` (L4). */
const FIXTURE_NAME = /^[A-Za-z0-9._-]+\.json$/;

/**
 * The full path of a fixture file inside `dir`. Throws for a name that is not a plain `*.json` file name, contains
 * `..`, or resolves outside `dir` (security review L4 of Q67: a caller-chosen name must never read another file).
 */
export function fixturePath(dir: string, name: string): string {
  if (!FIXTURE_NAME.test(name) || name.includes('..')) {
    throw new Error('fixture name must be a plain *.json file name');
  }
  const root = resolve(dir);
  const full = resolve(root, name);
  const rel = relative(root, full);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('fixture file must be inside the fixtures folder');
  }
  return full;
}

function load<T>(dir: string, name: string): Recorded<T> {
  return JSON.parse(readFileSync(fixturePath(dir, name), 'utf8')) as Recorded<T>;
}

export interface FixtureNames {
  assetList: string;
  fleet: string;
  /**
   * The Customer Events list pages, in page order (`GET /events?page=n` answers file n; a page past the last answers
   * the last one with no rows). Read only when an events request arrives. Default `DEFAULT_EVENT_PAGES`.
   */
  eventPages?: readonly string[];
  /**
   * The List Sites pages, in page order (`GET /sites?page=n` answers file n, with that file's recorded status; a page
   * past the last answers the last one with no rows). Read only when a sites request arrives. Default
   * `DEFAULT_SITE_PAGES`.
   */
  sitePages?: readonly string[];
}

/**
 * The default List Sites pages: SYNTHETIC (`meta.synthetic`), made from the sample of the 21 Oct 2026 reference
 * (section 4), until a key with the sites read permission exists (Q77). Site 1270 (`GHAFWOODS`, the site of the
 * recorded asset lists) has its type and position null: nothing is invented about Innovo's site. The default walk is
 * complete (5 of 5). Other files: `sites-list-invalid-row.json` (one valid row and one invalid id: an incomplete walk),
 * `sites-list-empty.json`, `sites-403.json` (no sites read permission).
 */
export const DEFAULT_SITE_PAGES: readonly string[] = [
  'sites-list-page1.json',
  'sites-list-page2.json',
];

/**
 * The default Customer Events pages: SYNTHETIC (`meta.synthetic`), made from the sample of the 21 Oct 2026 reference
 * (section 5) with the asset and site ids of the recorded asset lists, until a key with `events_read` exists (Q77).
 * Other files: `events-list-empty.json`, `events-list-capped.json` (more than 100,000 events match), `events-403.json` (no
 * `events_read`).
 */
export const DEFAULT_EVENT_PAGES: readonly string[] = [
  'events-list-page1.json',
  'events-list-page2.json',
];

/**
 * The default asset list is the legacy 22-asset recording (2026-10-12): the bulk fixtures cover
 * exactly those 22 ids, and the catalogue, safe-retire (asset 33850) and dev-seed tests rely on it.
 * Its `status` values are SYNTHETIC (D21-02, `meta.synthetic`): the recording predates the field, so each asset
 * carries a label the 21 Oct 2026 reference lists for its category, and all five labels appear.
 * `assets-list-page1.json` is the 2026-10-22 recording (74 assets, with site/location/status) and
 * is used by the mapping contract tests.
 */
export const DEFAULT_FIXTURES: FixtureNames = {
  assetList: 'assets-list-legacy-22.json',
  fleet: 'bulk-fleet-page1-run1.json',
};

/**
 * A `fetch` that serves the Asset List and the bulk endpoint from fixtures:
 * - `GET /assets` returns the recorded list (page 1; later pages are empty), filtered by the lifecycle query like
 *   DATOMS (active by default; `all` adds the deactivated assets; D21-07).
 * - `POST .../telemetry/latest/query` in fleet mode returns the recorded fleet page without the assets the list
 *   marks deactivated (fleet mode serves active assets only); in id mode it returns one row per requested id from
 *   the same recording (deactivated ones too), `success: false` for unknown ids.
 * - `GET /events` returns the events page file of its `page` query parameter, with that file's recorded status
 *   (ADR 0015), with the requested window echoed. A window that holds every recorded event gets the pages as
 *   recorded; any other window gets only its events, on page 1 (`eventsFixtureAnswer`).
 * - `GET /sites` returns the List Sites page file of its `page` query parameter, with that file's recorded status
 *   (D21-06); a page past the recorded ones has no rows (`sitesFixtureAnswer`).
 * Anything else is a 404 with the DATOMS error shape.
 */
export function createFixtureFetch(
  dir: string = fixturesDir(),
  names: FixtureNames = DEFAULT_FIXTURES,
): typeof fetch {
  const list = load<RawAssetList>(dir, names.assetList);
  const fleet = load<RawBulkResponse>(dir, names.fleet);

  const eventPages = names.eventPages ?? DEFAULT_EVENT_PAGES;
  const eventFiles = new Map<string, Recorded<RawEventsList>>();
  const eventFile = (name: string): Recorded<RawEventsList> => {
    let rec = eventFiles.get(name);
    if (!rec) {
      rec = load<RawEventsList>(dir, name);
      eventFiles.set(name, rec);
    }
    return rec;
  };
  // Names are checked now (L4), the files are read on the first events request.
  for (const name of eventPages) fixturePath(dir, name);

  const sitePages = names.sitePages ?? DEFAULT_SITE_PAGES;
  const siteFiles = new Map<string, Recorded<RawSitesList>>();
  const siteFile = (name: string): Recorded<RawSitesList> => {
    let rec = siteFiles.get(name);
    if (!rec) {
      rec = load<RawSitesList>(dir, name);
      siteFiles.set(name, rec);
    }
    return rec;
  };
  for (const name of sitePages) fixturePath(dir, name);

  const reply = (body: unknown, rec?: Recorded<unknown>, status = 200): Response => {
    const rl = rec?.meta?.rateLimit;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (rl?.unit) headers['x-ratelimit-unit'] = rl.unit;
    if (rl?.limit) headers['x-ratelimit-limit'] = rl.limit;
    if (rl?.remaining) headers['x-ratelimit-remaining'] = rl.remaining;
    if (rl?.reset) headers['x-ratelimit-reset'] = rl.reset;
    return new Response(JSON.stringify(body), { status, headers });
  };
  const notFound = (): Response =>
    reply(
      { success: false, status: 'failure', error: { code: 'NOT_FOUND', message: 'fixture' } },
      undefined,
      404,
    );

  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace(/^.*\/orgs\/[^/]+/, '');
    if (method === 'GET' && path === ASSET_LIST_PATH) {
      const page = Number(url.searchParams.get('page') ?? '1');
      const body = assetListForLifecycle(list.body, url.searchParams.get(LIFECYCLE_QUERY_PARAM));
      return Promise.resolve(reply(page > 1 ? withoutRows(body) : body, list));
    }
    if (method === 'POST' && path === BULK_LATEST_PATH) {
      const req = parseBulkRequest(init?.body ? JSON.parse(String(init.body)) : undefined);
      if (req.mode === 'ids') {
        const byId = new Map(fleet.body.data.map((r) => [bulkRowId(r), r]));
        const data = req.ids.map((id) => byId.get(id) ?? noDataRow(id));
        return Promise.resolve(reply({ success: true, status: 'success', data }, fleet));
      }
      const deactivated = deactivatedAssetIds(list.body);
      const active = {
        ...fleet.body,
        data: fleet.body.data.filter((r) => !deactivated.has(bulkRowId(r))),
      };
      return Promise.resolve(reply(req.page > 1 ? withoutRows(active) : active, fleet));
    }
    if (method === 'GET' && path === EVENTS_LIST_PATH && eventPages.length > 0) {
      const page = eventsPageOf(url.searchParams);
      const name = eventPages[Math.min(page, eventPages.length) - 1]!;
      const rec = eventFile(name);
      const status = rec.meta?.status ?? 200;
      // As DATOMS would answer: the requested window applied and echoed, and no rows past the recorded pages.
      const body =
        status === 200
          ? eventsFixtureAnswer(
              eventPages.map((n) => eventFile(n).body),
              url.searchParams,
            )
          : rec.body;
      return Promise.resolve(reply(body, rec, status));
    }
    if (method === 'GET' && path === SITES_LIST_PATH && sitePages.length > 0) {
      const page = sitesPageOf(url.searchParams);
      const rec = siteFile(sitePages[Math.min(page, sitePages.length) - 1]!);
      const status = rec.meta?.status ?? 200;
      const body =
        status === 200
          ? sitesFixtureAnswer(
              sitePages.map((n) => siteFile(n).body),
              url.searchParams,
            )
          : rec.body;
      return Promise.resolve(reply(body, rec, status));
    }
    return Promise.resolve(notFound());
  }) as typeof fetch;
}
