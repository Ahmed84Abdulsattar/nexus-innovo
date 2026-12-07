// Fixture recorder. Saves ONLY the response body plus a small meta block
// (endpoint path without host, method, date, HTTP status, rate-limit response headers).
// Never the token, never request headers, never the host or org id in a header.
//
// Run through live.ts (`pnpm --filter @nexus/datoms-client live ...`).
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assetCategoryIdsOf,
  redact,
  redactFixtureCoordinates,
  redactFixtureEvents,
  redactFixtureSites,
  withheldAssetIdsOf,
  type DatomsResponse,
} from '../src/index.js';

// Works from scripts/ (source) and from .cli-build/scripts/ (compiled): walk up to the package root.
function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, 'package.json'))) dir = dirname(dir);
  return dir;
}
export const FIXTURES_DIR = join(packageRoot(), 'fixtures');

const FIXTURE_NAME = /^[\w.-]+\.json$/;
const SECRET_SHAPE = /Bearer\s|authorization/i;

export interface FixtureFile {
  meta: {
    endpoint: string;
    method: string;
    date: string;
    status: number;
    rateLimit: DatomsResponse['rateLimit'];
  };
  body: unknown;
}

/** Resolves a fixture name inside `dir`, or throws. */
export function fixturePath(name: string, dir: string = FIXTURES_DIR): string {
  if (!FIXTURE_NAME.test(name)) throw new Error('Invalid fixture name.');
  const full = resolve(dir, name);
  const rel = relative(resolve(dir), full);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Fixture path escapes the fixtures directory.');
  }
  return full;
}

/** The text that would be written. Redacts the token and refuses anything that looks like a credential. */
/** Assets that the recorded asset lists in `dir` put in a withheld category (by category id). */
export function withheldAssetIdsIn(dir: string = FIXTURES_DIR): Set<string> {
  const ids = new Set<string>();
  if (!existsSync(dir)) return ids;
  for (const name of readdirSync(dir).filter((n) => n.startsWith('assets-list'))) {
    const file = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { body?: unknown };
    for (const id of withheldAssetIdsOf(file.body)) ids.add(id);
  }
  return ids;
}

/**
 * Asset id to category id of every asset in the recorded asset lists in `dir`. An events body of any other asset is
 * redacted fail closed (`redactFixtureEvents`).
 */
export function assetCategoriesIn(dir: string = FIXTURES_DIR): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).filter((n) => n.startsWith('assets-list'))) {
    const file = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { body?: unknown };
    for (const [id, category] of assetCategoryIdsOf(file.body)) out.set(id, category);
  }
  return out;
}

/** A Customer Events path (the list, one asset's or site's events, or one event). */
export const EVENTS_ENDPOINT = /(?:^|\/)events(?:[/?]|$)/;

/** The List Sites path (`GET /sites`), exactly: `/sites/{siteId}/events` is an events path. */
export const SITES_ENDPOINT = /(?:^|\/)sites$/;

/** What `fixtures:redact` does with one fixture file. */
export type FixtureRedactionKind = 'events' | 'sites' | 'coordinates' | 'none';

/**
 * The redaction `fixtures:redact` applies to one fixture file (security review L5, re-check L-f): a Customer Events
 * recording (its `meta.endpoint` is an events path, or its name starts with `events-`) gets `redactFixtureEvents`;
 * a SYNTHETIC events file is left as written (hand-made test cases that must stay as they are); a List Sites file (its
 * `meta.endpoint` is `/sites`, or its name starts with `sites-`) gets `redactFixtureSites`, synthetic or not (D21-06:
 * never the asset path, whose category lists would null a site type such as 67); anything else gets
 * `redactFixtureCoordinates`.
 */
export function fixtureRedactionKind(
  name: string,
  meta: { endpoint?: unknown; synthetic?: unknown } | undefined,
): FixtureRedactionKind {
  const endpoint = typeof meta?.endpoint === 'string' ? meta.endpoint.split('?')[0]! : '';
  if (name.startsWith('sites-') || SITES_ENDPOINT.test(endpoint)) return 'sites';
  const isEvents = name.startsWith('events-') || EVENTS_ENDPOINT.test(endpoint);
  if (!isEvents) return 'coordinates';
  return meta?.synthetic === true ? 'none' : 'events';
}

/**
 * Redacts a recorded body; a single-asset body (`data` is an object) gets its asset id from the request path. A
 * Customer Events body goes through `redactFixtureEvents` (ADR 0015 section 7, Q87).
 */
function redactBody(
  body: unknown,
  endpoint: string,
  withheld: ReadonlySet<string>,
  assetCategoryIds: ReadonlyMap<string, string | null>,
): unknown {
  if (EVENTS_ENDPOINT.test(endpoint.split('?')[0] ?? '')) {
    return redactFixtureEvents(body, { assetCategoryIds });
  }
  // List Sites has its own path (D21-06): a site type is not an asset category.
  if (SITES_ENDPOINT.test(endpoint.split('?')[0] ?? '')) return redactFixtureSites(body);
  const pathId = /\/assets\/([^/?]+)\/data\//.exec(endpoint)?.[1];
  const data = (body as { data?: unknown } | null)?.data;
  if (pathId && data && typeof data === 'object' && !Array.isArray(data)) {
    const tagged = { ...(body as object), data: { ...(data as object), asset_id: pathId } };
    const out = redactFixtureCoordinates(tagged, undefined, withheld) as {
      data: Record<string, unknown>;
    };
    delete out.data['asset_id'];
    return out;
  }
  return redactFixtureCoordinates(body, undefined, withheld);
}

export function serializeFixture(
  method: string,
  endpoint: string,
  res: DatomsResponse,
  token = '',
  /** Withheld asset ids known from earlier recordings; the asset list being saved adds its own. */
  knownWithheldAssetIds: ReadonlySet<string> = new Set(),
  /**
   * Asset id to category id of every asset in the recorded asset lists (`assetCategoriesIn`). An events recording is
   * redacted with it; events of any asset not in it are redacted as withheld (fail closed). The default, no assets,
   * redacts every asset event that way.
   */
  assetCategoryIds: ReadonlyMap<string, string | null> = new Map(),
): string {
  // Bulk and single-asset bodies carry no category: the id comes from earlier asset lists, this body, or the path.
  const withheld = new Set([...knownWithheldAssetIds, ...withheldAssetIdsOf(res.body)]);
  const file: FixtureFile = {
    meta: {
      // The path only: a query (an events window, page numbers) is not kept (security review L6).
      endpoint: endpoint.split('?')[0] ?? '',
      method,
      date: new Date().toISOString(),
      status: res.status,
      rateLimit: res.rateLimit,
    },
    // Success: the body. Failure: the DATOMS error envelope only.
    // Positions are made coarse before anything is saved (L6): rounded, vehicles removed, outliers null.
    body: res.ok
      ? redactBody(res.body, endpoint, withheld, assetCategoryIds)
      : { success: false, status: 'failure', error: res.error },
  };
  const text = redact(JSON.stringify(file, null, 2), token) + '\n';
  if (SECRET_SHAPE.test(text)) {
    throw new Error('Refusing to write the fixture: it looks like it contains a credential.');
  }
  return text;
}

export function saveFixture(
  name: string,
  method: string,
  endpoint: string,
  res: DatomsResponse,
  token = '',
  dir: string = FIXTURES_DIR,
): string {
  const path = fixturePath(name, dir);
  const text = serializeFixture(
    method,
    endpoint,
    res,
    token,
    withheldAssetIdsIn(dir),
    assetCategoriesIn(dir),
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, text);
  return path;
}
