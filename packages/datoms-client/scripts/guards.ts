// Input checks for the live CLI. Kept apart from live.ts so tests can import them.
import { eventsListQuery, type EventsWindow } from '../src/mapping.js';

const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
export const MAX_LATEST_IDS = 10;
export const MAX_BULK_IDS = 10;
/** The `sites` command reads at most this many List Sites pages of 1,000, then stops (D21-06). */
export const MAX_SITES_PAGES = 2;

/** Asset ids from the command line: letters, digits and "-" only, 1 to 64 characters. */
export function assertValidId(id: string): string {
  if (!ID_PATTERN.test(id)) throw new Error('Invalid asset id (allowed: A-Z a-z 0-9 -, 1 to 64).');
  return id;
}

export function validateIds(ids: readonly string[], max: number): string[] {
  const unique = [...new Set(ids)];
  if (unique.length < 1 || unique.length > max) throw new Error(`Give 1 to ${max} ids.`);
  return unique.map(assertValidId);
}

/** Path of the per-asset latest call, with the id encoded. */
export function latestPath(id: string): string {
  return `/assets/${encodeURIComponent(assertValidId(id))}/data/latest`;
}

// ---------------------------------------------------------------------------------------------
// Customer Events (ADR 0015). The events quota is 30 calls per 5 minutes, 300 per hour and 4,000 per 24 hours per
// key and organisation, shared with the worker: every CLI command below makes one or two calls, never a loop.
// ---------------------------------------------------------------------------------------------

/** The longest window the CLI reads (the worker's poll and sweep windows are 24 h at most too). */
export const MAX_EVENTS_HOURS = 24;
/** The `events` command reads at most this many pages, then stops. */
export const MAX_EVENTS_PAGES = 2;

/** `--hours N`: a whole number from 1 to 24. */
export function parseEventsHours(argv: readonly string[]): number {
  const i = argv.indexOf('--hours');
  const raw = i >= 0 ? argv[i + 1] : undefined;
  const n = Number(raw);
  if (raw === undefined || !/^\d{1,2}$/.test(raw) || n < 1 || n > MAX_EVENTS_HOURS) {
    throw new Error(`Give --hours N with N from 1 to ${MAX_EVENTS_HOURS}.`);
  }
  return n;
}

/** The window of the last `hours` hours, ending now. */
export function eventsWindowOfHours(hours: number, nowMs: number = Date.now()): EventsWindow {
  return { from: new Date(nowMs - hours * 3_600_000), to: new Date(nowMs) };
}

const EVENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SITE_ID = /^[0-9]{1,18}$/;

/** `from`, `to` (UTC with Z) and `limit` for the per-asset and per-site paths: the list query without `page`. */
function windowQuery(window: EventsWindow, nowMs: number): string {
  return eventsListQuery(window, 1, nowMs).split('?')[1]!.replace(/&page=1(?=&|$)/, '');
}

/** One asset's events (CLI only, ADR 0015 section 1). The id is checked and encoded; the window is checked. */
export function assetEventsPath(id: string, window: EventsWindow, nowMs = Date.now()): string {
  return `/assets/${encodeURIComponent(assertValidId(id))}/events?${windowQuery(window, nowMs)}`;
}

/** One site's events (CLI only). A site id is digits (21 Oct 2026 reference). */
export function siteEventsPath(id: string, window: EventsWindow, nowMs = Date.now()): string {
  if (!SITE_ID.test(id)) throw new Error('Invalid site id (digits only, 1 to 18).');
  return `/sites/${encodeURIComponent(id)}/events?${windowQuery(window, nowMs)}`;
}

/** One event by id (CLI only): 1 to 64 letters, digits, `_` and `-`. */
export function eventPath(id: string): string {
  if (!EVENT_ID.test(id)) throw new Error('Invalid event id (allowed: A-Z a-z 0-9 _ -, 1 to 64).');
  return `/events/${encodeURIComponent(id)}`;
}

/**
 * Loads an env file without letting it change DATOMS_LIVE: the live gate is the shell's value
 * only (set on the command line), so a file can never switch it on.
 */
export function loadEnvFileKeepingLiveGate(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  loader: (path: string) => void = (p) => process.loadEnvFile(p),
): void {
  const shell = env['DATOMS_LIVE'];
  loader(path);
  if (shell === undefined) delete env['DATOMS_LIVE'];
  else env['DATOMS_LIVE'] = shell;
}
