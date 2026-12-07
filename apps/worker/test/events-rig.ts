import type { SourceConnector, SourceEvent } from '@nexus/connectors-core';
import {
  DEFAULT_EVENTS_SETTINGS,
  eventsSyncDetailsSchema,
  type EventsSettings,
  type EventsSyncWarning,
} from '@nexus/shared';
import { eventPage, fakeEvent, type FakeEventsScript } from '@nexus/testing';
import { expect } from 'vitest';
import { eventKey } from '../src/events/events-rules.js';
import {
  EventsRunner,
  type EventsRunnerDeps,
  type EventsStatePort,
  type EventsStorePort,
} from '../src/events/events-runner.js';
import {
  eventsStateSchema,
  type EventsRunRecord,
  type EventsState,
} from '../src/events/events-state.js';
import { emptyPageResult, type PageWriteResult } from '../src/events/events-store.js';

/** Production settings, switched on (the migration seeds `true`; the shared default without a value is off). */
export const ON: EventsSettings = { ...DEFAULT_EVENTS_SETTINGS, enabled: true };

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** A fixed start (UTC). */
export const T0 = Date.parse('2026-12-01T00:00:00.000Z');

/** An in-memory `events.event`: one row per (id, time); counts like the real store. */
export class MemoryEventsStore implements EventsStorePort {
  readonly rows = new Map<string, SourceEvent>();
  resolvePasses = 0;
  writes = 0;
  failWith: Error | undefined;
  failResolveWith: Error | undefined;
  failPartitionsWith: Error | undefined;
  resolveSince: Date[] = [];

  loadPartitions() {
    if (this.failPartitionsWith) return Promise.reject(this.failPartitionsWith);
    return Promise.resolve([{ fromMs: 0, toMs: Number.MAX_SAFE_INTEGER }]);
  }

  writePage(events: readonly SourceEvent[]): Promise<PageWriteResult> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.writes++;
    const r = emptyPageResult();
    const seen = new Set<string>();
    for (const e of events) {
      const key = eventKey(e.externalId, e.occurredAt);
      if (seen.has(key)) continue;
      seen.add(key);
      r.received++;
      if (this.rows.has(key)) r.alreadyStored++;
      else {
        this.rows.set(key, e);
        r.inserted++;
      }
    }
    return Promise.resolve(r);
  }

  resolveUnlinked(since: Date): Promise<number> {
    this.resolvePasses++;
    this.resolveSince.push(since);
    if (this.failResolveWith) return Promise.reject(this.failResolveWith);
    return Promise.resolve(0);
  }
}

/** The cursor and the run log in memory (JSON round trip, like the database). */
export class MemoryEventsState implements EventsStatePort {
  value: unknown = null;
  readonly runs: EventsRunRecord[] = [];

  load(): Promise<EventsState | null | 'invalid'> {
    if (this.value === null) return Promise.resolve(null);
    if (this.value === 'damaged') return Promise.resolve('invalid');
    // Through the same zod schema as the database cursor.
    const parsed = eventsStateSchema.safeParse(JSON.parse(JSON.stringify(this.value)));
    return Promise.resolve(parsed.success ? parsed.data : 'invalid');
  }

  save(state: EventsState): Promise<void> {
    this.value = JSON.parse(JSON.stringify(state)) as unknown;
    return Promise.resolve();
  }

  recordRun(run: EventsRunRecord): Promise<void> {
    // Every run's details must be valid for the health API (the shared schema).
    expect(eventsSyncDetailsSchema.safeParse(run.details).success).toBe(true);
    this.runs.push(run);
    return Promise.resolve();
  }

  get state(): EventsState {
    return this.value as EventsState;
  }

  get lastRun(): EventsRunRecord {
    return this.runs[this.runs.length - 1]!;
  }
}

export interface RunnerRig {
  runner: EventsRunner;
  store: MemoryEventsStore;
  state: MemoryEventsState;
  clock: { t: number };
  settings: { value: EventsSettings };
  warnings: EventsSyncWarning[];
  early: number[];
  logs: string[];
  slowdown: { value: 1 | 2 | 5 };
}

export function makeRunner(
  connector: Pick<SourceConnector, 'sourceSystem' | 'readEvents'>,
  over: Partial<EventsRunnerDeps> = {},
  settings: EventsSettings = ON,
): RunnerRig {
  const rig = {
    store: new MemoryEventsStore(),
    state: new MemoryEventsState(),
    clock: { t: T0 },
    settings: { value: settings },
    warnings: [] as EventsSyncWarning[],
    early: [] as number[],
    logs: [] as string[],
    slowdown: { value: 1 as 1 | 2 | 5 },
  };
  const runner = new EventsRunner({
    connector,
    store: rig.store,
    state: rig.state,
    settings: () => Promise.resolve(rig.settings.value),
    privacy: () => Promise.resolve({ reviewed: new Set(['18']), withheld: new Set(['67']) }),
    now: () => Promise.resolve(rig.clock.t),
    mode: 'fixtures',
    callsAllowed: true,
    slowdown: () => Promise.resolve(rig.slowdown.value),
    requestEarlyCatalogue: (n) => rig.early.push(n),
    onWarning: (w) => rig.warnings.push(w),
    log: {
      log: (m) => rig.logs.push(m),
      warn: (m) => rig.logs.push(m),
      error: (m) => rig.logs.push(m),
    },
    ...over,
  });
  return { runner, ...rig };
}

/** Runs one tick; returns the result, or the error it threw (after recording). */
export async function tick(rig: RunnerRig, signal: AbortSignal = new AbortController().signal) {
  try {
    return await rig.runner.run(signal);
  } catch (error) {
    return { error };
  }
}

export const iso = (ms: number) => new Date(ms).toISOString();

/**
 * A source with a steady flow of events: one every `stepMs` (an integer) at fixed instants, so a re-read returns the
 * same ids, served newest first in pages of `pageSize`, like DATOMS. An empty window is one empty page. `maxBuilt`
 * pages at most are built (a walk capped below that sees the same thing: more pages than it may read).
 */
export function steadySource(
  stepMs: number,
  pageSize: number,
  maxBuilt = Number.POSITIVE_INFINITY,
): FakeEventsScript {
  const step = stepMs;
  return (window) => {
    const from = window.from.getTime();
    const to = window.to.getTime();
    const times: number[] = [];
    const most = maxBuilt * pageSize;
    for (let t = Math.floor(to / step) * step; t >= from && times.length < most; t -= step) {
      times.push(t);
    }
    if (times.length === 0) return [eventPage([])];
    const pages = [];
    for (let i = 0; i < times.length; i += pageSize) {
      pages.push(
        eventPage(
          times
            .slice(i, i + pageSize)
            .map((t) => fakeEvent({ externalId: `ev-${t}`, occurredAt: new Date(t) })),
        ),
      );
    }
    return pages;
  };
}
