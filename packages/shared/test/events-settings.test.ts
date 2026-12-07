import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EVENTS_SETTINGS,
  EVENTS_NUMBER_RANGES,
  EVENTS_SETTING_KEYS,
  parseEventsSettings,
  SWEEP_REREAD_MAX,
} from '../src/events-settings.js';
import { classifySettingKey, isAdminEditableSettingKey } from '../src/settings.js';

/** The events.* rows of the core.setting seed in db/schema.sql (the end state of every migration): key -> JSON value. */
function seededEventsSettings(): Record<string, unknown> {
  const sql = readFileSync(
    fileURLToPath(new URL('../../../db/schema.sql', import.meta.url)),
    'utf8',
  );
  const start = sql.indexOf('INSERT INTO core.setting');
  const end = sql.indexOf(';\n', start);
  const out: Record<string, unknown> = {};
  for (const m of sql.slice(start, end).matchAll(/^\s*\('(events\.[^']+)'\s*,\s*'([^']*)'/gm)) {
    out[m[1]!] = JSON.parse(m[2]!);
  }
  return out;
}

describe('events.* settings (ADR 0015 section 2, migration 0015)', () => {
  it('are seeded exactly: the nine keys of the job plus the bell categories (0016), with the production values', () => {
    expect(seededEventsSettings()).toEqual({
      'events.enabled': true,
      'events.poll_interval_seconds': 60,
      'events.lookback_minutes': 15,
      'events.sweep_interval_minutes': 60,
      'events.sweep_hours': 24,
      'events.backfill_days': 7,
      'events.max_calls_per_tick': 3,
      'events.forbidden_retry_minutes': 60,
      'events.unread_window_days': 30,
      // Q88 (Ahmed 2026-12-04, migration 0016): read by the API only, not by parseEventsSettings.
      'events.bell_categories': ['fault', 'violation', 'maintenance'],
    });
    expect(
      Object.keys(seededEventsSettings())
        .filter((k) => k !== 'events.bell_categories')
        .sort(),
    ).toEqual([...EVENTS_SETTING_KEYS].sort());
  });

  it('are all deploy-only, never admin-editable (an admin cannot raise the DATOMS call rate)', () => {
    for (const key of EVENTS_SETTING_KEYS) {
      expect(classifySettingKey(key), key).toBe('deploy_only');
      expect(isAdminEditableSettingKey(key), key).toBe(false);
      expect(isAdminEditableSettingKey(` ${key.toUpperCase()} `), key).toBe(false);
    }
    // Q88 answered (Ahmed 2026-12-04): a deploy-only setting since migration 0016.
    expect(classifySettingKey('events.bell_categories')).toBe('deploy_only');
    expect(isAdminEditableSettingKey('events.bell_categories')).toBe(false);
  });

  it('parse the seeded production values to themselves', () => {
    const { settings, invalid } = parseEventsSettings(seededEventsSettings());
    expect(invalid).toEqual([]);
    expect(settings).toEqual({ ...DEFAULT_EVENTS_SETTINGS, enabled: true });
  });

  it('parse the dev seed values (db/seeds/dev-datoms-scope.sql)', () => {
    const { settings, invalid } = parseEventsSettings({
      ...seededEventsSettings(),
      'events.enabled': false,
      'events.poll_interval_seconds': 600,
      'events.sweep_interval_minutes': 360,
      'events.max_calls_per_tick': 1,
    });
    expect(invalid).toEqual([]);
    expect(settings).toMatchObject({
      enabled: false,
      pollIntervalSeconds: 600,
      sweepIntervalMinutes: 360,
      maxCallsPerTick: 1,
    });
  });

  it('with nothing stored: off, and the default numbers', () => {
    expect(parseEventsSettings({})).toEqual({ settings: DEFAULT_EVENTS_SETTINGS, invalid: [] });
    expect(DEFAULT_EVENTS_SETTINGS.enabled).toBe(false);
  });

  it('a bad events.enabled means off and is reported by key', () => {
    for (const bad of ['true', 1, null, 'yes', {}, []]) {
      const r = parseEventsSettings({ 'events.enabled': bad });
      expect(r.settings.enabled, JSON.stringify(bad)).toBe(false);
      expect(r.invalid).toEqual(['events.enabled']);
    }
  });

  it.each([
    ['events.poll_interval_seconds', 60, 86_400, [59, 0, 86_401]],
    ['events.lookback_minutes', 1, 1_440, [0, 1_441]],
    ['events.sweep_hours', 1, 168, [0, 169]],
    ['events.backfill_days', 1, 31, [0, 32, 365]],
    ['events.max_calls_per_tick', 1, 5, [0, 6, 10]],
    ['events.forbidden_retry_minutes', 15, 1_440, [14, 0, 1_441]],
    ['events.unread_window_days', 1, 365, [0, 366]],
    ['events.sweep_interval_minutes', 15, 1_440, [1, 14, 1_441, -15]],
  ] as const)(
    '%s accepts %i to %i and falls back to the default outside',
    (key, min, max, outside) => {
      const range = EVENTS_NUMBER_RANGES[key];
      // The sweep pair (L3) and the poll pair (L-d) are also checked together: test those keys next to a partner
      // that keeps the ratio low.
      const partner: Record<string, number> =
        key === 'events.sweep_hours'
          ? { 'events.sweep_interval_minutes': 1_440 }
          : key === 'events.sweep_interval_minutes'
            ? { 'events.sweep_hours': 1 }
            : key === 'events.lookback_minutes'
              ? { 'events.poll_interval_seconds': 86_400 }
              : {};
      for (const ok of [min, max]) {
        const r = parseEventsSettings({ ...partner, [key]: ok });
        expect(r.invalid).toEqual([]);
        expect(r.settings[range.field]).toBe(ok);
      }
      for (const bad of [
        ...outside,
        min + 0.5,
        String(min),
        null,
        true,
        Number.NaN,
        Number.POSITIVE_INFINITY,
      ]) {
        const r = parseEventsSettings({ ...partner, [key]: bad });
        expect(r.invalid, `${key}=${String(bad)}`).toEqual([key]);
        expect(r.settings[range.field]).toBe(DEFAULT_EVENTS_SETTINGS[range.field]);
      }
    },
  );

  it('events.sweep_interval_minutes = 0 turns the sweep off (the only key where 0 is valid)', () => {
    expect(parseEventsSettings({ 'events.sweep_interval_minutes': 0 })).toMatchObject({
      settings: { sweepIntervalMinutes: 0 },
      invalid: [],
    });
    for (const [key, range] of Object.entries(EVENTS_NUMBER_RANGES)) {
      if (key === 'events.sweep_interval_minutes') continue;
      expect(parseEventsSettings({ [key]: 0 }).settings[range.field], key).toBe(
        DEFAULT_EVENTS_SETTINGS[range.field],
      );
    }
  });

  it('falls back to both poll defaults when one event would be read again by more than 48 polls (L-d)', () => {
    // 48 re-reads is the limit itself: allowed (48 minutes looked back every 60 s).
    expect(
      parseEventsSettings({ 'events.lookback_minutes': 48, 'events.poll_interval_seconds': 60 }),
    ).toMatchObject({ settings: { lookbackMinutes: 48, pollIntervalSeconds: 60 }, invalid: [] });
    for (const [lookback, poll] of [
      [49, 60],
      [1_440, 60],
      [1_440, 1_799],
      [100, 120],
    ] as const) {
      const r = parseEventsSettings({
        'events.lookback_minutes': lookback,
        'events.poll_interval_seconds': poll,
      });
      expect(r.settings, `${lookback} min every ${poll} s`).toMatchObject({
        lookbackMinutes: DEFAULT_EVENTS_SETTINGS.lookbackMinutes,
        pollIntervalSeconds: DEFAULT_EVENTS_SETTINGS.pollIntervalSeconds,
      });
      expect(r.invalid.sort()).toEqual(['events.lookback_minutes', 'events.poll_interval_seconds']);
    }
    // One key alone against the other's default: 60 minutes looked back every 60 s is 60 re-reads.
    expect(parseEventsSettings({ 'events.lookback_minutes': 60 }).settings.lookbackMinutes).toBe(
      15,
    );
    // The production and dev values pass (15 min every 60 s or every 600 s).
    expect(parseEventsSettings({ 'events.poll_interval_seconds': 600 }).invalid).toEqual([]);
    expect(parseEventsSettings(seededEventsSettings()).invalid).toEqual([]);
  });

  it('falls back to both sweep defaults when one event would be read again by more than 48 sweeps (L3)', () => {
    expect(SWEEP_REREAD_MAX).toBe(48);
    // 48 re-reads is the limit itself: allowed.
    expect(
      parseEventsSettings({ 'events.sweep_hours': 12, 'events.sweep_interval_minutes': 15 }),
    ).toMatchObject({ settings: { sweepHours: 12, sweepIntervalMinutes: 15 }, invalid: [] });
    for (const [hours, interval] of [
      [168, 60],
      [24, 15],
      [13, 15],
      [168, 209],
    ] as const) {
      const r = parseEventsSettings({
        'events.sweep_hours': hours,
        'events.sweep_interval_minutes': interval,
      });
      expect(r.settings, `${hours} h every ${interval} min`).toMatchObject({
        sweepHours: DEFAULT_EVENTS_SETTINGS.sweepHours,
        sweepIntervalMinutes: DEFAULT_EVENTS_SETTINGS.sweepIntervalMinutes,
      });
      expect(r.invalid.sort()).toEqual(['events.sweep_hours', 'events.sweep_interval_minutes']);
    }
    // One sweep key alone against the other's default: 168 h every 60 min is 168 re-reads.
    expect(parseEventsSettings({ 'events.sweep_hours': 168 }).settings.sweepHours).toBe(24);
    // A sweep that is off is not checked.
    expect(
      parseEventsSettings({ 'events.sweep_hours': 168, 'events.sweep_interval_minutes': 0 }),
    ).toMatchObject({ settings: { sweepHours: 168, sweepIntervalMinutes: 0 }, invalid: [] });
    // The seeded production and dev values pass.
    expect(parseEventsSettings(seededEventsSettings()).invalid).toEqual([]);
    expect(
      parseEventsSettings({ 'events.sweep_hours': 24, 'events.sweep_interval_minutes': 360 })
        .invalid,
    ).toEqual([]);
  });

  it('ignores other keys and inherited names, and reports only present invalid keys', () => {
    const values = Object.create({ 'events.max_calls_per_tick': 99 }) as Record<string, unknown>;
    values['budget.max_share'] = 1;
    values['events.backfill_days'] = 400;
    const r = parseEventsSettings(values);
    expect(r.invalid).toEqual(['events.backfill_days']);
    expect(r.settings.maxCallsPerTick).toBe(3);
  });
});
