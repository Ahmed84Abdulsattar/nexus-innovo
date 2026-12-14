import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  classifySettingKey,
  DATA_ISSUE_SETTING_KEYS,
  DEFAULT_DATA_ISSUE_SETTINGS,
  isAdminEditableSettingKey,
  parseAdminSettingValue,
  parseDataIssueSettings,
} from '../src/index.js';

/** The data_issue.* settings (ADR 0016, migration 0021): deploy-only, parsed by parseDataIssueSettings. */

const HOUR = 'data_issue.max_per_user_per_hour';
const DAY = 'data_issue.max_per_user_per_day';
const WINDOW = 'data_issue.unread_window_days';

function seededValues(): Record<string, unknown> {
  const sql = readFileSync(
    fileURLToPath(new URL('../../../db/schema.sql', import.meta.url)),
    'utf8',
  );
  const out: Record<string, unknown> = {};
  for (const m of sql.matchAll(/^\s*\('(data_issue\.[a-z_]+)',\s*'([^']*)',/gm)) {
    out[m[1]!] = JSON.parse(m[2]!);
  }
  return out;
}

describe('data issue settings', () => {
  it('are seeded in db/schema.sql with the default values, and all three are deploy-only', () => {
    const seeded = seededValues();
    expect(Object.keys(seeded).sort()).toEqual([...DATA_ISSUE_SETTING_KEYS].sort());
    const { settings, invalid } = parseDataIssueSettings(seeded);
    expect(invalid).toEqual([]);
    expect(settings).toEqual(DEFAULT_DATA_ISSUE_SETTINGS);
    expect(DEFAULT_DATA_ISSUE_SETTINGS).toEqual({
      maxPerUserPerHour: 10,
      maxPerUserPerDay: 30,
      unreadWindowDays: 30,
    });
    for (const key of DATA_ISSUE_SETTING_KEYS) {
      expect(classifySettingKey(key)).toBe('deploy_only');
      expect(classifySettingKey(` ${key.toUpperCase()} `)).toBe('deploy_only');
      expect(isAdminEditableSettingKey(key)).toBe(false);
      expect(parseAdminSettingValue(key, 5)).toMatchObject({ ok: false, reason: 'not_editable' });
    }
  });

  it('takes the defaults for missing keys, silently', () => {
    expect(parseDataIssueSettings({})).toEqual({
      settings: DEFAULT_DATA_ISSUE_SETTINGS,
      invalid: [],
    });
  });

  it('accepts whole numbers inside each range, at both ends', () => {
    expect(parseDataIssueSettings({ [HOUR]: 1, [DAY]: 1, [WINDOW]: 1 }).settings).toEqual({
      maxPerUserPerHour: 1,
      maxPerUserPerDay: 1,
      unreadWindowDays: 1,
    });
    expect(parseDataIssueSettings({ [HOUR]: 100, [DAY]: 1000, [WINDOW]: 365 })).toEqual({
      settings: { maxPerUserPerHour: 100, maxPerUserPerDay: 1000, unreadWindowDays: 365 },
      invalid: [],
    });
  });

  it.each([
    [HOUR, 0],
    [HOUR, 101],
    [HOUR, 2.5],
    [HOUR, '10'],
    [HOUR, null],
    [HOUR, Number.NaN],
    [DAY, 0],
    [DAY, 1001],
    [DAY, -1],
    [DAY, [30]],
    [WINDOW, 0],
    [WINDOW, 366],
    [WINDOW, true],
    [WINDOW, { days: 30 }],
  ])('falls back to the default for %s = %j and reports the key only', (key, value) => {
    const { settings, invalid } = parseDataIssueSettings({ [key]: value });
    expect(settings).toEqual(DEFAULT_DATA_ISSUE_SETTINGS);
    expect(invalid).toEqual([key]);
  });

  it('cross-field rule: a daily limit below the hourly one lowers the hourly limit to it (never raises one; Q103)', () => {
    expect(parseDataIssueSettings({ [HOUR]: 20, [DAY]: 5 })).toEqual({
      settings: { maxPerUserPerHour: 5, maxPerUserPerDay: 5, unreadWindowDays: 30 },
      invalid: [HOUR, DAY],
    });
    // An invalid daily value falls back to 30 first; a valid hourly 50 is then lowered to 30.
    expect(parseDataIssueSettings({ [HOUR]: 50, [DAY]: 0 })).toEqual({
      settings: { maxPerUserPerHour: 30, maxPerUserPerDay: 30, unreadWindowDays: 30 },
      invalid: [DAY, HOUR],
    });
    // Equal is fine.
    expect(parseDataIssueSettings({ [HOUR]: 7, [DAY]: 7 }).invalid).toEqual([]);
  });

  it('ignores other keys and inherited properties', () => {
    const values = Object.create({ [HOUR]: 99 }) as Record<string, unknown>;
    values['events.unread_window_days'] = 1;
    expect(parseDataIssueSettings(values)).toEqual({
      settings: DEFAULT_DATA_ISSUE_SETTINGS,
      invalid: [],
    });
  });
});
