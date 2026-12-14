import { http, HttpResponse } from 'msw';
import {
  EVENTS_AS_OF_MARGIN_SECONDS,
  type EventItem,
  type EventPage,
  type MarkEventsReadBody,
  type UnreadCount,
} from '@nexus/shared';
import { mockAssets } from './projectLive';
import { SAMPLE_PROJECTS } from './sampleProjects';

/**
 * TEST DATA ONLY. A fake of the events API (D21-04a/04b, docs/10), using the shared types of
 * `packages/shared/src/schemas/events.ts`; the real-API check is e2e-api/notifications.spec.ts.
 * - `GET /v1/events` `?projectId=&assetId=&category=&from=&to=&unread=true|false&limit=&cursor=`,
 *   newest first by `occurredAt` then `id`; `{ items, nextCursor, window: { from, to }, asOf }`
 *   (`asOf`: the fake's clock when the page was read, minus the API's 120 s margin).
 *   An out-of-scope or unknown `projectId`, and an invisible `assetId`, answer 404 with one body.
 *   `category` is a comma list (at most 10, each 1 to 64 characters, exact match). The window
 *   defaults to the last 7 days; `from >= to`, more than 92 days, or outside 2000 to 2100 is 422.
 *   `limit` 1 to 200 (default 50), else 422. The cursor is bound to the filters: another filter set is 422.
 * - `GET /v1/assets/{assetId}/events`: the same query; `projectId` or `assetId` in the query is 422
 *   (the API's strict query); an invisible asset is 404.
 * - `GET /v1/events/unread-count` `?projectId=` → `{ count, capped, windowDays }`: unread visible events
 *   of the last `unreadWindowDays` (30) whose category is in `bellCategories` (the API's
 *   `events.bell_categories`, Ahmed 2026-12-04: fault, violation, maintenance), at most 100;
 *   `windowDays` is that window (Q113).
 * - `POST /v1/events/read` (200) `{ items: [{ eventId, occurredAt }] }` (1 to 200) → `{ marked }`, how
 *   many of them are now read; pairs that are invisible or whose `occurredAt` differs are ignored
 *   silently. Or `{ all: true, projectId?, before? }` → `{ readBefore }`, the marker moves to
 *   `min(before ?? now, now)` and never back; an out-of-scope `projectId` is 404. A marker covers
 *   the events with `receivedAt` at or before it (Q89: an event recorded late stays unread).
 * - Without `events.read` every events call is 403 (`forbidden: true`).
 * Imported only by src/test/, e2e specs and the dev-only mock worker; never by the production build.
 */

const DAY = 86_400_000;
const MAX_WINDOW_DAYS = 92;
const MIN_TIME = Date.parse('2000-01-01T00:00:00Z');
const MAX_TIME = Date.parse('2100-12-31T23:59:59.999Z');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const EVENT_PROJECT_A = SAMPLE_PROJECTS[0]!;
export const EVENT_PROJECT_B = SAMPLE_PROJECTS[1]!;
const assetsA = mockAssets(EVENT_PROJECT_A.id);
const assetsB = mockAssets(EVENT_PROJECT_B.id);

/** A crane (asset 1), a forklift (asset 3) and a generator (asset 5) of project A; a generator of B. */
export const EVENT_ASSETS = {
  crane: assetsA[0]!,
  forklift: assetsA[2]!,
  generator: assetsA[4]!,
  generatorB: assetsB[4]!,
};

const ref = (asset: (typeof assetsA)[number]) => ({
  id: asset.id,
  name: asset.name,
  externalId: asset.externalId,
});
const projectRef = (project: (typeof SAMPLE_PROJECTS)[number]) => ({
  id: project.id,
  name: project.name,
});

let serial = 0;
export function makeEvent(
  minutesAgo: number,
  fields: Partial<EventItem>,
  now: number = Date.now(),
): EventItem {
  serial += 1;
  const occurredAt = new Date(now - minutesAgo * 60_000).toISOString();
  return {
    id: `e0000000-0000-4000-8000-${String(serial).padStart(12, '0')}`,
    externalId: `evt-${serial}`,
    sourceSystem: 'datoms',
    occurredAt,
    recordedAt: occurredAt,
    receivedAt: new Date(now - minutesAgo * 60_000 + 30_000).toISOString(),
    category: 'activity',
    triggerType: 'violation',
    entityType: 'asset',
    asset: ref(EVENT_ASSETS.crane),
    project: projectRef(EVENT_PROJECT_A),
    ruleTemplateName: null,
    message: '',
    ruleParams: [],
    positionWithheld: false,
    messageWithheld: false,
    ruleNameWithheld: false,
    read: false,
    ...fields,
  };
}

/**
 * The sample events: every documented category, a violation and its later revocation (two rows, as
 * DATOMS reports them), a category and a trigger type Nexus does not know, a site event, an event
 * whose position details were withheld (message and rule name null), an empty message, a late
 * recording, and an event of project B.
 */
export function sampleEvents(now: number = Date.now()): EventItem[] {
  serial = 0; // the same ids on every call
  const generator = ref(EVENT_ASSETS.generator);
  return [
    makeEvent(
      12,
      {
        category: 'violation',
        triggerType: 'revocation',
        asset: generator,
        ruleTemplateName: 'Fuel level low',
        message: 'Fuel level back above 20 %',
        ruleParams: [
          {
            param: 'fuel_lvl',
            displayName: 'Fuel level',
            value: 21.5,
            operator: '<',
            threshold: 20,
            unit: '%',
          },
        ],
      },
      now,
    ),
    makeEvent(
      95,
      {
        category: 'violation',
        triggerType: 'violation',
        asset: generator,
        ruleTemplateName: 'Fuel level low',
        message: 'Fuel level below 20 %',
        ruleParams: [
          {
            param: 'fuel_lvl',
            displayName: 'Fuel level',
            value: 0,
            operator: '<',
            threshold: 20,
            unit: '%',
          },
          {
            param: 'raw_flag',
            displayName: null,
            value: null,
            operator: null,
            threshold: null,
            unit: null,
          },
        ],
      },
      now,
    ),
    makeEvent(
      180,
      {
        category: 'fault',
        asset: ref(EVENT_ASSETS.crane),
        ruleTemplateName: 'Overload',
        message: 'Load moment limiter tripped',
      },
      now,
    ),
    makeEvent(
      240,
      { category: 'activity', asset: generator, message: 'DG turned on', recordedAt: null },
      now,
    ),
    makeEvent(
      300,
      {
        category: 'maintenance',
        asset: ref(EVENT_ASSETS.crane),
        ruleTemplateName: 'Service due',
        message: 'Service due in 50 running hours',
        // Recorded by DATOMS 2 hours after it happened.
        recordedAt: new Date(now - 180 * 60_000).toISOString(),
      },
      now,
    ),
    makeEvent(
      420,
      {
        category: 'violation',
        asset: ref(EVENT_ASSETS.forklift),
        ruleTemplateName: null,
        message: null,
        positionWithheld: true,
        messageWithheld: true,
        ruleNameWithheld: true,
      },
      now,
    ),
    makeEvent(
      600,
      {
        category: 'energy_audit',
        triggerType: 'acknowledged',
        entityType: 'site',
        asset: null,
        ruleTemplateName: 'Site check',
        message: '',
      },
      now,
    ),
    makeEvent(
      1500,
      {
        category: 'fault',
        asset: ref(EVENT_ASSETS.generatorB),
        project: projectRef(EVENT_PROJECT_B),
        ruleTemplateName: 'Low oil pressure',
        message: 'Low oil pressure',
      },
      now,
    ),
  ];
}

export interface EventsFakeOptions {
  events?: EventItem[];
  /** The caller has no `events.read`: every events call answers 403. */
  forbidden?: boolean;
  /** The projects in the caller's scope (default: every sample project). */
  projectIds?: readonly string[];
  /** The API's `events.bell_categories` (Ahmed, 2026-12-04). */
  bellCategories?: readonly string[];
  unreadWindowDays?: number;
  now?: () => number;
}

export interface FakeRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: unknown;
}

export interface FakeResponse {
  status: number;
  body: unknown;
}

const problem = (status: number, title: string, detail: string): FakeResponse => ({
  status,
  body: { type: 'about:blank', title, status, detail, correlationId: 'mock-correlation-id' },
});
const NOT_FOUND = problem(404, 'Not Found', 'Not found.');
const FORBIDDEN = problem(403, 'Forbidden', 'Missing permission events.read.');
const invalid = (detail: string) => problem(422, 'Unprocessable Entity', detail);

const encodeCursor = (offset: number, key: string) => btoa(JSON.stringify({ o: offset, k: key }));
function decodeCursor(cursor: string): { o: number; k: string } | null {
  try {
    const value = JSON.parse(atob(cursor)) as { o?: unknown; k?: unknown };
    return typeof value.o === 'number' && typeof value.k === 'string'
      ? { o: value.o, k: value.k }
      : null;
  } catch {
    return null;
  }
}

/** A fake events API with its own read state. Tests read `requests` to assert what was asked. */
export function createEventsFake(options: EventsFakeOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const events = [...(options.events ?? sampleEvents(now()))];
  const scope = new Set(options.projectIds ?? SAMPLE_PROJECTS.map((p) => p.id));
  const bell = new Set(options.bellCategories ?? ['fault', 'violation', 'maintenance']);
  const unreadWindow = (options.unreadWindowDays ?? 30) * DAY;
  const readIds = new Set<string>();
  const markers = new Map<string | null, number>();
  const requests: FakeRequest[] = [];

  const visible = () => events.filter((e) => e.project !== null && scope.has(e.project.id));
  const visibleAssetIds = () =>
    new Set([
      ...visible().flatMap((e) => (e.asset ? [e.asset.id] : [])),
      ...[...scope].flatMap((id) => mockAssets(id).map((a) => a.id)),
    ]);
  // Q89: a marker covers what Nexus had stored (`receivedAt`), whenever the event happened.
  const isRead = (e: EventItem) => {
    const at = Date.parse(e.receivedAt);
    const marker = Math.max(
      markers.get(null) ?? -Infinity,
      markers.get(e.project!.id) ?? -Infinity,
    );
    return at <= marker || readIds.has(e.id);
  };
  const withRead = (e: EventItem): EventItem => ({ ...e, read: isRead(e) });

  function list(query: Record<string, string>, fixed: { assetId?: string }): FakeResponse {
    const projectId = query['projectId'];
    if (projectId !== undefined && (!UUID.test(projectId) || !scope.has(projectId)))
      return NOT_FOUND;
    const assetId = fixed.assetId ?? query['assetId'];
    if (assetId !== undefined && (!UUID.test(assetId) || !visibleAssetIds().has(assetId)))
      return NOT_FOUND;

    const categories = query['category']?.split(',');
    if (
      categories &&
      (categories.length > 10 || categories.some((c) => c.length < 1 || c.length > 64))
    )
      return invalid('category: at most 10 values of 1 to 64 characters.');

    const limit = query['limit'] === undefined ? 50 : Number(query['limit']);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return invalid('limit: 1 to 200.');

    const to = query['to'] === undefined ? now() : Date.parse(query['to']);
    const from = query['from'] === undefined ? to - 7 * DAY : Date.parse(query['from']);
    if (
      Number.isNaN(from) ||
      Number.isNaN(to) ||
      from >= to ||
      to - from > MAX_WINDOW_DAYS * DAY ||
      from < MIN_TIME ||
      to > MAX_TIME
    )
      return invalid('from and to: from before to, at most 92 days, 2000 to 2100.');

    if (query['unread'] !== undefined && query['unread'] !== 'true' && query['unread'] !== 'false')
      return invalid('unread: true or false.');
    const unread = query['unread'] === 'true';
    const key = JSON.stringify([projectId, assetId, query['category'], from, to, unread, limit]);
    let offset = 0;
    if (query['cursor'] !== undefined) {
      const cursor = decodeCursor(query['cursor']);
      if (!cursor || cursor.k !== key) return invalid('cursor: does not match these filters.');
      offset = cursor.o;
    }

    const rows = visible()
      .filter((e) => {
        const at = Date.parse(e.occurredAt);
        return (
          at >= from &&
          at < to &&
          (!projectId || e.project?.id === projectId) &&
          (!assetId || e.asset?.id === assetId) &&
          (!categories || (e.category !== null && categories.includes(e.category))) &&
          // The API limits `unread=true` to `events.unread_window_days`, as the bell does.
          (!unread || (!isRead(e) && at >= now() - unreadWindow))
        );
      })
      .sort(
        (a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || b.id.localeCompare(a.id),
      );
    const page = rows.slice(offset, offset + limit).map(withRead);
    const body: EventPage = {
      items: page,
      nextCursor: offset + limit < rows.length ? encodeCursor(offset + limit, key) : null,
      window: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
      asOf: new Date(now() - EVENTS_AS_OF_MARGIN_SECONDS * 1000).toISOString(),
    };
    return { status: 200, body };
  }

  function unreadCount(query: Record<string, string>): FakeResponse {
    const projectId = query['projectId'];
    if (projectId !== undefined && (!UUID.test(projectId) || !scope.has(projectId)))
      return NOT_FOUND;
    const since = now() - unreadWindow;
    const count = visible().filter(
      (e) =>
        Date.parse(e.occurredAt) >= since &&
        e.category !== null &&
        bell.has(e.category) &&
        (!projectId || e.project?.id === projectId) &&
        !isRead(e),
    ).length;
    const body: UnreadCount = {
      count: Math.min(count, 100),
      capped: count >= 100,
      windowDays: unreadWindow / DAY,
    };
    return { status: 200, body };
  }

  function markRead(body: unknown): FakeResponse {
    const input = body as Partial<MarkEventsReadBody & { all: unknown; items: unknown }> | null;
    if (input && 'items' in input && Array.isArray(input.items)) {
      const items = input.items as { eventId?: unknown; occurredAt?: unknown }[];
      if (items.length < 1 || items.length > 200) return invalid('items: 1 to 200.');
      let marked = 0;
      for (const item of items) {
        const event = visible().find((e) => e.id === item.eventId);
        if (
          !event ||
          typeof item.occurredAt !== 'string' ||
          Date.parse(item.occurredAt) !== Date.parse(event.occurredAt)
        )
          continue;
        readIds.add(event.id);
        marked += 1;
      }
      return { status: 200, body: { marked } };
    }
    if (input && 'all' in input && input.all === true) {
      const projectId = (input as { projectId?: unknown }).projectId;
      if (
        projectId !== undefined &&
        (typeof projectId !== 'string' || !UUID.test(projectId) || !scope.has(projectId))
      )
        return NOT_FOUND;
      const before = (input as { before?: unknown }).before;
      const at = typeof before === 'string' ? Date.parse(before) : now();
      if (Number.isNaN(at)) return invalid('before: an ISO time.');
      const key = typeof projectId === 'string' ? projectId : null;
      const next = Math.max(markers.get(key) ?? -Infinity, Math.min(at, now()));
      markers.set(key, next);
      return { status: 200, body: { readBefore: new Date(next).toISOString() } };
    }
    return invalid('Either items or all: true.');
  }

  function handle(request: FakeRequest): FakeResponse {
    requests.push(request);
    if (options.forbidden) return FORBIDDEN;
    const asset = /^\/v1\/assets\/([^/]+)\/events$/.exec(request.path);
    if (request.method === 'GET' && asset) {
      if ('projectId' in request.query || 'assetId' in request.query)
        return invalid('projectId and assetId are not accepted here.');
      return list(request.query, { assetId: asset[1]! });
    }
    if (request.method === 'GET' && request.path === '/v1/events') return list(request.query, {});
    if (request.method === 'GET' && request.path === '/v1/events/unread-count')
      return unreadCount(request.query);
    if (request.method === 'POST' && request.path === '/v1/events/read')
      return markRead(request.body);
    return NOT_FOUND;
  }

  /** Nexus stores a new event (for example one DATOMS recorded late) while the page is open. */
  const addEvent = (event: EventItem) => {
    events.push(event);
  };

  return { events, requests, handle, readIds, addEvent };
}

export type EventsFake = ReturnType<typeof createEventsFake>;

async function toFakeRequest(request: Request): Promise<FakeRequest> {
  const url = new URL(request.url);
  return {
    method: request.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    ...(request.method === 'POST' ? { body: await request.json().catch(() => null) } : {}),
  };
}

/** MSW handlers over one fake. The default handlers get a fresh fake with the sample events. */
export function eventsHandlers(fake: EventsFake = createEventsFake()) {
  const reply = async ({ request }: { request: Request }) => {
    const response = fake.handle(await toFakeRequest(request));
    return HttpResponse.json(response.body as Record<string, unknown>, {
      status: response.status,
      headers: response.status >= 400 ? { 'Content-Type': 'application/problem+json' } : {},
    });
  };
  return [
    http.get('*/v1/events/unread-count', reply),
    http.get('*/v1/events', reply),
    http.post('*/v1/events/read', reply),
    http.get('*/v1/assets/:assetId/events', reply),
  ];
}
