import type {
  ListAssetsOptions,
  ListSitesOptions,
  ReadEventsOptions,
  ReadLatestOptions,
  ReadScope,
  SourceCatalogue,
  SourceConnector,
  SourceEvent,
  SourceEventPage,
  SourceEventWindow,
  SourceReadingBatch,
  SourceSite,
  SourceSiteCatalogue,
} from '@nexus/connectors-core';

/**
 * A scripted `SourceConnector` for worker tests (D21-03c): no network, no client package. It serves a fixed
 * catalogue, fixed reading batches, scripted site walks (D21-06c) and, for events, scripted pages and errors per window
 * (ADR 0015).
 *
 * Errors are made to look like the DATOMS client's own (`fakeSourceError`): the worker recognises them by `name`
 * and a few fields only, never by class (it may not import the client).
 */

/**
 * A scripted page. `readTo` may be left out: the fake then reports the requested `to` (a source that echoed the
 * window as asked). Like the real client, the yielded `readTo` is the smallest one so far in the walk. `last` may be
 * left out: the fake then marks the final scripted step (and a capped page) as the last page.
 */
export type FakeEventPage = Omit<SourceEventPage, 'readTo' | 'last'> & {
  readTo?: Date;
  last?: boolean;
};

/** One step of a scripted events read: a page to yield, or an error to throw at that point. */
export type FakeEventStep = FakeEventPage | Error;

/**
 * Decides what one `readEvents` call answers: the steps in order (pages, then perhaps an error), or an error thrown
 * before any page. `call` counts the `readEvents` calls from 1.
 */
export type FakeEventsScript = (
  window: SourceEventWindow,
  call: number,
) => readonly FakeEventStep[] | Error;

/** One rule of `scriptEvents`: the first rule whose `match` accepts the window (and has uses left) answers. */
export interface FakeEventsRule {
  /** Default: every window. */
  match?: (window: SourceEventWindow) => boolean;
  steps: readonly FakeEventStep[] | Error;
  /** How many reads this rule answers; default unlimited. */
  times?: number;
}

/** A script from rules; a window no rule matches gets one empty page (no events). */
export function scriptEvents(rules: readonly FakeEventsRule[]): FakeEventsScript {
  const used = rules.map(() => 0);
  return (window) => {
    for (const [i, rule] of rules.entries()) {
      if (rule.match && !rule.match(window)) continue;
      if (rule.times !== undefined && used[i]! >= rule.times) continue;
      used[i]! += 1;
      return rule.steps;
    }
    return [eventPage([])];
  };
}

/**
 * A page of events (counts default to 0, `totalCapped` to false, `attempts` to 1; `readTo` absent: the fake reports
 * the requested `to`).
 */
export function eventPage(
  events: readonly SourceEvent[],
  extra: Partial<Omit<SourceEventPage, 'events'>> = {},
): FakeEventPage {
  return {
    events: [...events],
    totalCapped: false,
    invalid: 0,
    paramsDropped: 0,
    attempts: 1,
    ...extra,
  };
}

let nextId = 1;

/** An event with every required field; override what the test cares about. */
export function fakeEvent(overrides: Partial<SourceEvent> = {}): SourceEvent {
  const id = String(nextId++);
  return {
    externalId: `fake-${id}`,
    occurredAt: new Date('2026-10-18T11:00:00.000Z'),
    recordedAt: new Date('2026-10-18T11:00:01.000Z'),
    category: 'fault',
    triggerType: 'violation',
    entityType: 'asset',
    entityExternalId: '43512',
    ruleName: null,
    message: '',
    ruleParams: [],
    ...overrides,
  };
}

/** The error kinds a source read can end with (the shapes of the DATOMS client errors, docs/07 section 4). */
export type FakeSourceErrorKind =
  /** 403, the key lacks the events permission: endpoint-scoped, only the events job stops. */
  | 'forbidden'
  /** 401: pauses every job (the shared auth pause). */
  | 'unauthorized'
  /** 429 still refused after the retries. */
  | 'rate_limited'
  /** The budget tracker refused before any request: skip the tick (`attempts` 0). */
  | 'budget_skipped'
  /** A 429 whose Retry-After was longer than a tick waits ended the page after a request: skip the tick (`attempts` 1). */
  | 'retry_after_skip'
  /** 504 on an events window: halve the window. */
  | 'window_too_slow'
  /** Nexus's own 30 s request timeout on an events window (status 0, `timedOut`): halve the window. */
  | 'timed_out'
  /** The walk could not vouch for the whole window (page cap, page or limit mismatch, window echo): read it again. */
  | 'walk_incomplete'
  /** 502 / 503 after the retries. */
  | 'server';

interface FakeErrorFields {
  status?: number;
  code?: string;
  kind?: string;
  authScope?: 'all' | 'endpoint';
  endpoint?: string;
  waitMs?: number;
  reason?: string;
  timedOut?: boolean;
  pagesRead?: number;
  /** HTTP requests the failing page made (the real client sets it on every events error). */
  attempts?: number;
}

function namedError(name: string, message: string, fields: FakeErrorFields): Error {
  const error = new Error(message);
  Object.defineProperty(error, 'name', { value: name, enumerable: false, configurable: true });
  return Object.assign(error, fields);
}

/**
 * An error shaped like the one the DATOMS client throws for that case: same `name` and the fields the worker reads
 * (`kind`, `authScope`, `status`, `endpoint`, `attempts`; `waitMs` for a budget skip; `reason` for an incomplete walk).
 * `endpoint` defaults to the events list.
 */
export function fakeSourceError(
  kind: FakeSourceErrorKind,
  endpoint = 'events.list',
  extra: Pick<FakeErrorFields, 'attempts' | 'reason' | 'pagesRead'> = {},
): Error {
  const error = Object.assign(shapedError(kind, endpoint), extra);
  // Like the real client, the message of an incomplete walk names its reason.
  if (kind === 'walk_incomplete' && extra.reason !== undefined) {
    error.message = `DATOMS events walk incomplete: ${extra.reason}`;
  }
  return error;
}

/** The real client's default and largest page count per events walk (`EVENTS_MAX_PAGES`). */
export const FAKE_EVENTS_MAX_PAGES = 100;

function shapedError(kind: FakeSourceErrorKind, endpoint: string): Error {
  switch (kind) {
    case 'forbidden':
      return namedError('DatomsApiError', `DATOMS ${endpoint} failed: HTTP 403 FORBIDDEN`, {
        status: 403,
        code: 'FORBIDDEN',
        kind: 'auth',
        authScope: endpoint === 'events.list' || endpoint === 'sites.list' ? 'endpoint' : 'all',
        endpoint,
        attempts: 1,
      });
    case 'unauthorized':
      return namedError('DatomsApiError', `DATOMS ${endpoint} failed: HTTP 401 UNAUTHORIZED`, {
        status: 401,
        code: 'UNAUTHORIZED',
        kind: 'auth',
        authScope: 'all',
        endpoint,
        attempts: 1,
      });
    case 'rate_limited':
      return namedError('DatomsApiError', `DATOMS ${endpoint} failed: HTTP 429`, {
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        kind: 'rate_limited',
        endpoint,
        attempts: 2,
      });
    case 'budget_skipped':
      return namedError('BudgetSkippedError', 'DATOMS call skipped by the budget tracker: budget', {
        waitMs: 600_000,
        reason: 'budget',
        attempts: 0,
      });
    case 'retry_after_skip':
      return namedError(
        'BudgetSkippedError',
        'DATOMS call skipped by the budget tracker: DATOMS Retry-After above the cap',
        {
          waitMs: 600_000,
          reason: 'DATOMS Retry-After above the cap',
          attempts: 1,
        },
      );
    case 'window_too_slow':
      return namedError('DatomsWindowTooSlowError', `DATOMS ${endpoint} failed: HTTP 504`, {
        status: 504,
        kind: 'server',
        endpoint,
        timedOut: false,
        attempts: 1,
      });
    case 'timed_out':
      return namedError(
        'DatomsWindowTooSlowError',
        `DATOMS ${endpoint} failed: request timed out`,
        {
          status: 0,
          code: 'TIMEOUT',
          kind: 'server',
          endpoint,
          timedOut: true,
          attempts: 1,
        },
      );
    case 'walk_incomplete':
      return namedError(
        'DatomsEventsWalkIncompleteError',
        'DATOMS events walk incomplete: page_mismatch',
        {
          reason: 'page_mismatch',
          pagesRead: 0,
          attempts: 1,
        },
      );
    case 'server':
      return namedError('DatomsApiError', `DATOMS ${endpoint} failed: HTTP 502`, {
        status: 502,
        kind: 'server',
        endpoint,
        attempts: 2,
      });
  }
}

// ---------------------------------------------------------------------------------------------
// Site walks (D21-06c): `listSites` answers one scripted walk per call.
// ---------------------------------------------------------------------------------------------

/**
 * One scripted site walk. `pages` are served in order, one source request each; an `Error` among them is thrown at
 * that point (after the pages before it). `total`, `invalidRows`, `capped` and `incompleteReason` are what the source
 * reported; `complete` defaults to the client's rule: not capped, no `incompleteReason`, no invalid row, and both the
 * rows served and the unique sites equal `total` (`total` defaults to the rows served, so a duplicate row makes the
 * walk incomplete).
 */
export interface FakeSitesWalk {
  pages: readonly (readonly SourceSite[] | Error)[];
  total?: number;
  incompleteReason?: string;
  invalidRows?: number;
  capped?: boolean;
  complete?: boolean;
}

/** Decides what one `listSites` call answers (`call` counts from 1): a walk, or an error before any page. */
export type FakeSitesScript = (call: number) => FakeSitesWalk | Error;

let nextSiteId = 1;

/** A site with an id and a name; override what the test cares about. */
export function fakeSite(overrides: Partial<SourceSite> = {}): SourceSite {
  const id = String(nextSiteId++);
  return { externalId: `site-${id}`, name: `Site ${id}`, ...overrides };
}

/** A complete one-page walk of these sites (the source reported exactly them). */
export function sitesWalk(
  sites: readonly SourceSite[],
  extra: Omit<Partial<FakeSitesWalk>, 'pages'> = {},
): FakeSitesWalk {
  return { pages: [sites], ...extra };
}

/** What one `listSites` call did, for assertions. */
export interface FakeSiteRead {
  /** Pages served before the walk ended. */
  pages: number;
  /** The error name it ended with, if any. */
  error?: string;
}

/** What one `readEvents` call did, for assertions. */
export interface FakeEventRead {
  window: SourceEventWindow;
  /** The page the read started at (1 unless the caller resumed a walk). */
  startPage: number;
  /** Pages yielded to the caller. */
  pages: number;
  /** The error name it ended with, if any. */
  error?: string;
  /** True when the caller stopped iterating before the script ended (for example on `totalCapped`). */
  stoppedEarly: boolean;
}

export interface FakeConnectorOptions {
  sourceSystem?: string;
  /** Default: an empty, complete catalogue. */
  catalogue?: SourceCatalogue | (() => SourceCatalogue | Promise<SourceCatalogue>);
  /** Default: no batches. */
  latest?: (scope: ReadScope) => readonly SourceReadingBatch[];
  /** The events script. Absent: the connector has no `readEvents` at all (a source without events). */
  events?: FakeEventsScript | readonly FakeEventsRule[];
  /**
   * The site walks: one script, or a list answered in order (the last one repeats). Absent: the connector has no
   * `listSites` at all (a source without a site list).
   */
  sites?: FakeSitesScript | FakeSitesWalk | Error | readonly (FakeSitesWalk | Error)[];
}

/** The fake connector. `readEvents` exists only when an events script is given. */
export class FakeConnector implements SourceConnector {
  readonly sourceSystem: string;
  /** Every `readEvents` call in order. */
  readonly eventReads: FakeEventRead[] = [];
  /** Source requests made for events: each page's `attempts` and each error's `attempts` (like DATOMS calls). */
  eventCalls = 0;
  readonly readEvents?: (
    window: SourceEventWindow,
    options?: ReadEventsOptions,
  ) => AsyncIterable<SourceEventPage>;
  private readonly script: FakeEventsScript | undefined;
  /** Every `listSites` call in order. */
  readonly siteReads: FakeSiteRead[] = [];
  /** Source requests made for sites: one per page served, one per error (like DATOMS calls). */
  siteCalls = 0;
  readonly listSites?: (options?: ListSitesOptions) => Promise<SourceSiteCatalogue>;
  private readonly sitesScript: FakeSitesScript | undefined;

  constructor(private readonly options: FakeConnectorOptions = {}) {
    this.sourceSystem = options.sourceSystem ?? 'datoms';
    const events = options.events;
    this.script =
      events === undefined
        ? undefined
        : Array.isArray(events)
          ? scriptEvents(events)
          : (events as FakeEventsScript);
    if (this.script) this.readEvents = (window, opts) => this.events(window, opts ?? {});
    this.sitesScript = toSitesScript(options.sites);
    if (this.sitesScript) this.listSites = (opts) => this.sites(opts ?? {});
  }

  private async sites(options: ListSitesOptions): Promise<SourceSiteCatalogue> {
    const { signal } = options;
    const read: FakeSiteRead = { pages: 0 };
    this.siteReads.push(read);
    const answer = this.sitesScript!(this.siteReads.length);
    const fail = (error: Error): never => {
      this.siteCalls += 1;
      read.error = error.name;
      throw error;
    };
    if (answer instanceof Error) {
      signal?.throwIfAborted();
      return fail(answer);
    }
    const byId = new Map<string, SourceSite>();
    let rowsServed = 0;
    for (const page of answer.pages) {
      // Like the real client: the signal is checked before every request, so an abort stops between pages.
      signal?.throwIfAborted();
      await Promise.resolve();
      if (page instanceof Error) return fail(page);
      this.siteCalls += 1;
      read.pages++;
      for (const site of page) {
        rowsServed++;
        if (!byId.has(site.externalId)) byId.set(site.externalId, { ...site });
      }
    }
    const sites = [...byId.values()];
    const total = answer.total ?? rowsServed;
    const invalidRows = answer.invalidRows ?? 0;
    const capped = answer.capped ?? false;
    // The client's rule (security review L3): a duplicate row never stands in for a missing site.
    const out: SourceSiteCatalogue = {
      sites,
      total,
      invalidRows,
      capped,
      complete:
        answer.complete ??
        (!capped &&
          answer.incompleteReason === undefined &&
          invalidRows === 0 &&
          rowsServed === total &&
          sites.length === total),
    };
    if (answer.incompleteReason !== undefined) out.incompleteReason = answer.incompleteReason;
    return out;
  }

  async listAssets(options: ListAssetsOptions = {}): Promise<SourceCatalogue> {
    options.signal?.throwIfAborted();
    const c = this.options.catalogue;
    if (c === undefined) return { assets: [], total: 0, complete: true };
    return typeof c === 'function' ? await c() : c;
  }

  async *readLatest(
    scope: ReadScope,
    options: ReadLatestOptions = {},
  ): AsyncGenerator<SourceReadingBatch> {
    for (const batch of this.options.latest?.(scope) ?? []) {
      options.signal?.throwIfAborted();
      await Promise.resolve();
      yield batch;
    }
  }

  private async *events(
    window: SourceEventWindow,
    options: ReadEventsOptions,
  ): AsyncGenerator<SourceEventPage> {
    const { signal } = options;
    // Like the real client: 100 pages when not given (`EVENTS_MAX_PAGES`, D21-03b QA F3), and 1 to 100 only.
    const maxPages = options.maxPages ?? FAKE_EVENTS_MAX_PAGES;
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > FAKE_EVENTS_MAX_PAGES) {
      throw new RangeError('events maxPages must be an integer from 1 to 100');
    }
    // Like the real client: 1 to 100. The script answers the whole window; the read starts at that page of it (an
    // empty last page when the window has fewer pages, as DATOMS answers a page past the end).
    const startPage = options.startPage ?? 1;
    if (!Number.isInteger(startPage) || startPage < 1 || startPage > FAKE_EVENTS_MAX_PAGES) {
      throw new RangeError('events startPage must be an integer from 1 to 100');
    }
    let readTo = new Date(window.to);
    const attemptsOf = (e: Error): number => {
      const n = (e as { attempts?: unknown }).attempts;
      return typeof n === 'number' ? n : 1;
    };
    const read: FakeEventRead = {
      window: { from: new Date(window.from), to: new Date(window.to) },
      startPage,
      pages: 0,
      stoppedEarly: true,
    };
    this.eventReads.push(read);
    const whole = this.script!(read.window, this.eventReads.length);
    const answer: readonly FakeEventStep[] | Error =
      whole instanceof Error || startPage === 1
        ? whole
        : whole.length >= startPage
          ? whole.slice(startPage - 1)
          : [eventPage([], { last: true })];
    try {
      if (answer instanceof Error) {
        signal?.throwIfAborted();
        this.eventCalls += attemptsOf(answer);
        read.error = answer.name;
        throw answer;
      }
      for (const [index, step] of answer.entries()) {
        // Like the real client: the signal is checked before every request, so an abort stops between pages.
        signal?.throwIfAborted();
        if (read.pages >= maxPages) {
          // Like the real client: more pages than allowed is an incomplete walk, with no request made.
          throw fakeSourceError('walk_incomplete', 'events.list', {
            reason: 'page_cap',
            pagesRead: read.pages,
            attempts: 0,
          });
        }
        await Promise.resolve();
        if (step instanceof Error) {
          this.eventCalls += attemptsOf(step);
          read.error = step.name;
          throw step;
        }
        this.eventCalls += step.attempts;
        read.pages++;
        if (step.readTo && step.readTo.getTime() < readTo.getTime()) readTo = new Date(step.readTo);
        const last = step.last ?? (step.totalCapped || index === answer.length - 1);
        yield { ...step, readTo: new Date(readTo), last };
        // Like the real client: a capped page is the last one of the walk.
        if (step.totalCapped) break;
      }
      read.stoppedEarly = false;
    } catch (error) {
      read.stoppedEarly = false;
      if (read.error === undefined && error instanceof Error) read.error = error.name;
      throw error;
    }
  }
}

function toSitesScript(sites: FakeConnectorOptions['sites']): FakeSitesScript | undefined {
  if (sites === undefined) return undefined;
  if (typeof sites === 'function') return sites;
  const list: readonly (FakeSitesWalk | Error)[] = Array.isArray(sites)
    ? sites
    : [sites as FakeSitesWalk | Error];
  if (list.length === 0) throw new RangeError('FakeConnector: give at least one site walk');
  return (call) => list[Math.min(call, list.length) - 1]!;
}
