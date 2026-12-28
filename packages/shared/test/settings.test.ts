import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_EDITABLE_SETTINGS,
  AUTODESK_TOKEN_TIMEOUT_MS_FALLBACK,
  AUTODESK_TOKEN_TIMEOUT_MS_MAX,
  AUTODESK_TOKEN_TIMEOUT_MS_MIN,
  classifySettingKey,
  DEPLOY_ONLY_NOT_YET_SEEDED,
  DEPLOY_ONLY_SETTING_KEYS,
  isAdminEditableSettingKey,
  parseAdminSettingValue,
  parseAutodeskTokenTimeoutMs,
} from '../src/settings.js';

/** Every key INSERTed into core.setting by db/schema.sql (the final state of all migrations). */
function seededSettingKeys(): string[] {
  const sql = readFileSync(
    fileURLToPath(new URL('../../../db/schema.sql', import.meta.url)),
    'utf8',
  );
  const start = sql.indexOf('INSERT INTO core.setting');
  expect(start).toBeGreaterThan(-1);
  const end = sql.indexOf(';\n', start);
  return [...sql.slice(start, end).matchAll(/^\s*\('([^']+)'\s*,/gm)].map((m) => m[1]!);
}

describe('settings allowlist (Q53)', () => {
  it('classifies every core.setting key seeded in db/schema.sql as editable or deploy-only', () => {
    const keys = seededSettingKeys();
    expect(keys.length).toBeGreaterThan(20);
    const unclassified = keys.filter((k) => classifySettingKey(k) === 'unknown');
    expect(
      unclassified,
      `classify these keys in packages/shared/src/settings.ts: ${unclassified.join(', ')}`,
    ).toEqual([]);
  });

  it('keeps the two lists free of duplicates and overlaps, and every deploy-only key is really seeded', () => {
    const editable = Object.keys(ADMIN_EDITABLE_SETTINGS);
    expect(new Set(DEPLOY_ONLY_SETTING_KEYS).size).toBe(DEPLOY_ONLY_SETTING_KEYS.length);
    expect(
      editable.filter((k) => (DEPLOY_ONLY_SETTING_KEYS as readonly string[]).includes(k)),
    ).toEqual([]);
    const seeded = seededSettingKeys();
    expect(
      DEPLOY_ONLY_SETTING_KEYS.filter(
        (k) =>
          !seeded.includes(k) && !(DEPLOY_ONLY_NOT_YET_SEEDED as readonly string[]).includes(k),
      ),
    ).toEqual([]);
  });

  it('allows only the listed keys, in any case or padding', () => {
    for (const k of [
      'display.stale_after_seconds',
      ' Display.Offline_After_Seconds ',
      'catalogue.interval_minutes',
      'audit.sign_in_gap_minutes',
    ]) {
      expect(isAdminEditableSettingKey(k)).toBe(true);
    }
  });

  it('refuses sensitive, unknown, empty and look-alike keys', () => {
    for (const k of [
      'budget.max_share',
      ' Budget.Max_Share',
      'poll.subset_external_ids',
      'poll.interval_seconds',
      'privacy.location_withheld_category_ids',
      'privacy.location_reviewed_category_ids',
      'retention.packet_days',
      'catalogue.retire_after_misses',
      'linking.anything',
      'access.admin_check_recent_days',
      'display.stale_after_seconds.x',
      'display.stale_after_seconds2',
      'made.up',
      '',
    ]) {
      expect(isAdminEditableSettingKey(k), k).toBe(false);
    }
  });

  it('refuses inherited object keys', () => {
    for (const k of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(isAdminEditableSettingKey(k)).toBe(false);
      expect(classifySettingKey(k)).toBe('unknown');
    }
  });

  describe('value schemas', () => {
    it('accept numbers inside the bounds', () => {
      expect(parseAdminSettingValue('display.stale_after_seconds', 300)).toEqual({
        ok: true,
        key: 'display.stale_after_seconds',
        value: 300,
      });
      expect(parseAdminSettingValue(' catalogue.interval_minutes', 60).ok).toBe(true);
      expect(parseAdminSettingValue('audit.sign_in_gap_minutes', 60).ok).toBe(true);
      expect(parseAdminSettingValue('display.offline_after_seconds', 86_400).ok).toBe(true);
    });

    it.each([
      ['display.stale_after_seconds', 59],
      ['display.stale_after_seconds', 3_601],
      ['display.offline_after_seconds', 3_599],
      ['display.offline_after_seconds', 2_592_001],
      ['catalogue.interval_minutes', 14],
      ['catalogue.interval_minutes', 1_441],
      ['audit.sign_in_gap_minutes', 0],
      ['audit.sign_in_gap_minutes', 1.5],
      ['audit.sign_in_gap_minutes', '60'],
      ['audit.sign_in_gap_minutes', null],
      ['audit.sign_in_gap_minutes', Number.NaN],
    ])('reject %s = %j', (key, value) => {
      const r = parseAdminSettingValue(key, value);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe('invalid_value');
    });

    it('reject a key that is not on the allowlist, whatever the value', () => {
      const r = parseAdminSettingValue('budget.max_share', 1);
      expect(r).toMatchObject({ ok: false, reason: 'not_editable' });
    });
  });
});

describe('bim.autodesk_token_timeout_ms (P2-37 part 2)', () => {
  it('takes a whole number inside the bounds, and falls back to 5,000 for anything else', () => {
    expect([
      AUTODESK_TOKEN_TIMEOUT_MS_MIN,
      AUTODESK_TOKEN_TIMEOUT_MS_MAX,
      AUTODESK_TOKEN_TIMEOUT_MS_FALLBACK,
    ]).toEqual([1_000, 10_000, 5_000]);
    expect(parseAutodeskTokenTimeoutMs(undefined)).toEqual({ timeoutMs: 5_000, invalid: false });
    for (const good of [1_000, 5_000, 8_000, 10_000]) {
      expect(parseAutodeskTokenTimeoutMs(good)).toEqual({ timeoutMs: good, invalid: false });
    }
    for (const bad of [999, 10_001, 0, -1, 2_500.5, '5000', null, true, [5_000], {}, Number.NaN]) {
      expect(parseAutodeskTokenTimeoutMs(bad)).toEqual({ timeoutMs: 5_000, invalid: true });
    }
  });

  it('the seeded value and its description name the same bounds', () => {
    const schema = readFileSync(
      fileURLToPath(new URL('../../../db/schema.sql', import.meta.url)),
      'utf8',
    );
    const row = /\('bim\.autodesk_token_timeout_ms', '(\d+)', '([^']*)'\)/.exec(schema);
    expect(Number(row?.[1])).toBe(AUTODESK_TOKEN_TIMEOUT_MS_FALLBACK);
    expect(row?.[2]).toContain(
      `${String(AUTODESK_TOKEN_TIMEOUT_MS_MIN)} to ${String(AUTODESK_TOKEN_TIMEOUT_MS_MAX)}`,
    );
    expect(row?.[2]).toContain(`${String(AUTODESK_TOKEN_TIMEOUT_MS_FALLBACK)} is used`);
  });
});
