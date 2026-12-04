import { describe, expect, it } from 'vitest';
import {
  eventsSyncDetailsSchema,
  SYNC_RUN_JOBS,
  syncRunDetailsSchema,
  syncRunJobSchema,
} from '../src/index.js';

/** `integration.sync_run.details` of the events-sync job (ADR 0015; the job is D21-03f, the shape D21-03d). */
describe('eventsSyncDetailsSchema', () => {
  const ok = {
    job: 'events_sync',
    mode: 'fixtures',
    state: 'on',
    windows: [
      {
        kind: 'catchup',
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-02T00:00:00.000Z',
        pages: 2,
        complete: true,
      },
      {
        kind: 'poll',
        from: '2026-12-04T09:45:00.000Z',
        to: '2026-12-04T10:00:00.000Z',
        pages: 1,
        complete: true,
      },
      {
        kind: 'sweep',
        from: '2026-12-03T10:00:00.000Z',
        to: '2026-12-04T10:00:00.000Z',
        pages: 1,
        complete: false,
      },
    ],
    calls: 4,
    received: 120,
    inserted: 100,
    alreadyStored: 18,
    linked: 1,
    unresolved: 2,
    invalid: 0,
    paramsDropped: 0,
    positionRedacted: 1,
    historySkipped: 0,
    timeChanged: 0,
    readThrough: '2026-12-04T10:00:00.000Z',
    warnings: [{ code: 'unresolved_entities', count: 2 }],
  };

  it('is a member of the run details union, and events_sync is a health job', () => {
    expect(syncRunDetailsSchema.parse(ok).job).toBe('events_sync');
    expect(SYNC_RUN_JOBS).toContain('events_sync');
    expect(syncRunJobSchema.parse('events_sync')).toBe('events_sync');
  });

  it('accepts every documented warning code', () => {
    const warnings = [
      { code: 'events_forbidden' },
      { code: 'events_disabled' },
      { code: 'unresolved_entities', count: 1 },
      { code: 'history_skipped', count: 3 },
      { code: 'window_shrunk', count: 1 },
      { code: 'total_capped', count: 1 },
      { code: 'invalid_events', count: 4 },
      { code: 'event_time_changed', count: 1 },
      { code: 'backfill_limited' },
      { code: 'cursor_invalid' },
    ];
    expect(eventsSyncDetailsSchema.safeParse({ ...ok, warnings }).success).toBe(true);
  });

  it('accepts a switched-off run with no windows and no cursor yet', () => {
    for (const state of ['forbidden', 'disabled'] as const) {
      const off = {
        ...ok,
        state,
        windows: [],
        calls: state === 'forbidden' ? 1 : 0,
        received: 0,
        inserted: 0,
        alreadyStored: 0,
        linked: 0,
        unresolved: 0,
        positionRedacted: 0,
        readThrough: null,
        warnings: [{ code: state === 'forbidden' ? 'events_forbidden' : 'events_disabled' }],
      };
      expect(eventsSyncDetailsSchema.safeParse(off).success, state).toBe(true);
    }
  });

  it('rejects unknown codes, kinds, states and modes, negative counts, and more than 20 windows', () => {
    const bad = [
      { ...ok, warnings: [{ code: 'made_up' }] },
      { ...ok, warnings: [{ code: 'unresolved_entities', count: 0 }] },
      { ...ok, windows: [{ ...ok.windows[0], kind: 'backfill' }] },
      { ...ok, state: 'paused' },
      { ...ok, mode: 'cli' },
      { ...ok, inserted: -1 },
      { ...ok, calls: 1.5 },
      { ...ok, windows: Array.from({ length: 21 }, () => ok.windows[1]) },
      { ...ok, readThrough: 'x'.repeat(101) },
      // ISO 8601 with an offset only (L7).
      { ...ok, readThrough: '2026-12-04 10:00' },
      { ...ok, windows: [{ ...ok.windows[0], from: 'yesterday' }] },
      { ...ok, windows: [{ ...ok.windows[0], to: '2026-12-04T10:00:00' }] },
    ];
    for (const b of bad)
      expect(syncRunDetailsSchema.safeParse(b).success, JSON.stringify(b).slice(0, 80)).toBe(false);
  });
});
