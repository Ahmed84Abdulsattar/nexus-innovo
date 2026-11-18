import { sanitizeErrorText } from '@nexus/connectors-core';
import {
  livePollDetailsSchema,
  assetStateDetailsSchema,
  syncRunDetailsSchema,
} from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import { safeError } from '../src/maintenance/run-maintenance.js';
import {
  BUCKET_MS,
  FUTURE_TOLERANCE_MS,
  bucketStartMs,
  dataTypeOf,
  isClosedBucket,
  isDue,
  isNewer,
  isTooFarInFuture,
  parameterKey,
  roundCoordinate,
  typeIntervalMs,
} from '../src/poll/poll-rules.js';
import { PollSettingsError, assertLiveScope } from '../src/poll/poll-settings.js';

const NOW = Date.parse('2026-11-18T10:00:00Z');

describe('poll rules: which packets are written', () => {
  it('a packet is written only when its ts is strictly newer than the stored one', () => {
    const ts = new Date(NOW);
    expect(isNewer(ts, undefined)).toBe(true);
    expect(isNewer(ts, NOW - 1)).toBe(true);
    expect(isNewer(ts, NOW)).toBe(false); // same ts: skipped
    expect(isNewer(ts, NOW + 1)).toBe(false); // older: skipped
  });

  it('a ts more than 10 minutes ahead of the server clock is rejected', () => {
    expect(FUTURE_TOLERANCE_MS).toBe(600_000);
    expect(isTooFarInFuture(new Date(NOW + FUTURE_TOLERANCE_MS), NOW)).toBe(false);
    expect(isTooFarInFuture(new Date(NOW + FUTURE_TOLERANCE_MS + 1), NOW)).toBe(true);
    expect(isTooFarInFuture(new Date(NOW - 86_400_000), NOW)).toBe(false);
  });

  it('data types come from the JSON type of the first value, never from names', () => {
    expect(dataTypeOf(1.5)).toBe('number');
    expect(dataTypeOf(0)).toBe('number');
    expect(dataTypeOf('on')).toBe('text');
    expect(dataTypeOf(false)).toBe('boolean');
    expect(dataTypeOf({ a: 1 })).toBe('json');
    expect(dataTypeOf([1])).toBe('json');
    expect(dataTypeOf(null)).toBeUndefined();
    expect(dataTypeOf(undefined)).toBeUndefined();
  });

  it('parameters are keyed per source type and key, never by key alone (ADR 0011)', () => {
    expect(parameterKey('DG Set', 'hz')).not.toBe(parameterKey('AC Sub-Meter', 'hz'));
    expect(parameterKey(null, 'hz')).not.toBe(parameterKey('', 'hz'));
  });

  it('coordinates are compared as stored (6 decimals)', () => {
    expect(roundCoordinate(25.0773904)).toBe(25.07739);
    expect(roundCoordinate(25.0773906)).toBe(25.077391);
  });
});

describe('poll rules: closed buckets and late packets', () => {
  const bucket = bucketStartMs(Date.parse('2026-11-18T10:07:30Z'));
  it('buckets are 5 minutes, aligned to the hour', () => {
    expect(new Date(bucket).toISOString()).toBe('2026-11-18T10:05:00.000Z');
    expect(BUCKET_MS).toBe(300_000);
  });

  it('a bucket is closed at its end plus the grace; before that a packet in it is not late', () => {
    const grace = 2 * 60_000;
    const end = bucket + BUCKET_MS;
    expect(isClosedBucket(bucket, end + grace - 1, grace)).toBe(false);
    expect(isClosedBucket(bucket, end + grace, grace)).toBe(true);
    expect(isClosedBucket(bucket, end + grace + 3_600_000, grace)).toBe(true);
  });
});

describe('poll rules: per-type intervals and the slow-down (ADR 0006)', () => {
  it('a type uses its own interval, else the default, times the slow-down', () => {
    expect(typeIntervalMs(null, 60, 1)).toBe(60_000);
    expect(typeIntervalMs(undefined, 60, 2)).toBe(120_000);
    expect(typeIntervalMs(300, 60, 1)).toBe(300_000);
    expect(typeIntervalMs(300, 60, 5)).toBe(1_500_000);
  });

  it('a group is due the first time, and again after its interval (with a little slack)', () => {
    expect(isDue(undefined, 60_000, NOW)).toBe(true);
    expect(isDue(NOW - 59_000, 60_000, NOW)).toBe(true); // 2 s of slack
    expect(isDue(NOW - 30_000, 60_000, NOW)).toBe(false);
    expect(isDue(NOW - 120_000, 300_000, NOW)).toBe(false);
    expect(isDue(NOW - 299_000, 300_000, NOW)).toBe(true);
  });
});

describe('L5: the subset guard', () => {
  it('outside prod a live poll needs a subset list, and fails closed without one', () => {
    for (const env of ['local', 'dev'] as const) {
      expect(() => assertLiveScope(env, 'live', null)).toThrow(PollSettingsError);
      expect(() => assertLiveScope(env, 'live', ['1'])).not.toThrow();
      expect(() => assertLiveScope(env, 'live', [])).not.toThrow(); // an empty list polls nothing
      expect(() => assertLiveScope(env, 'fixtures', null)).not.toThrow();
    }
  });
  it('prod may poll the full fleet', () => {
    expect(() => assertLiveScope('prod', 'live', null)).not.toThrow();
  });
  it('the error text names the setting and no value', () => {
    try {
      assertLiveScope('dev', 'live', null);
    } catch (e) {
      expect((e as Error).message).toContain('poll.subset_external_ids');
    }
  });
});

describe('L2: one sanitiser', () => {
  it('URLs, key=value secrets, Bearer tokens and network details are removed by the shared function', () => {
    const msg = sanitizeErrorText(
      new Error(
        'call https://api.datoms.io/v4/x?token=abc failed, Authorization: Bearer s3cr3t password=hunter2',
      ),
    );
    expect(msg).not.toMatch(/api\.datoms\.io|abc|s3cr3t|hunter2/);
    const net = Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:5432'), {
      code: 'ECONNREFUSED',
    });
    expect(sanitizeErrorText(net)).toBe('Error ECONNREFUSED');
    expect(sanitizeErrorText(Object.assign(new Error('x'), { code: '23505' }))).toBe(
      'Error (SQLSTATE 23505)',
    );
  });

  it('safeError delegates to it (same redaction, capped at 200)', () => {
    const e = new Error('Bearer abc.def token=xyz https://h/p ' + 'x'.repeat(400));
    const out = safeError(e);
    expect(out).not.toMatch(/abc\.def|xyz|https:/);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(safeError(Object.assign(new Error('m'), { code: 'ENOTFOUND' }))).toBe('Error ENOTFOUND');
  });
});

describe('sync_run details for the new jobs', () => {
  it('live_poll and asset_state details are members of the typed union', () => {
    const live = {
      job: 'live_poll' as const,
      requestMode: 'ids' as const,
      requested: 4,
      rows: 4,
      written: 4,
      unchanged: 0,
      rejectedFuture: 0,
      unknownIds: 0,
      retiredSkipped: 0,
      noData: 0,
      invalid: 0,
      historySkipped: 0,
      newParameters: 3,
      newAssetParameters: 9,
      oldestTsWritten: '2026-11-18T10:00:00.000Z',
      lateBuckets: [],
      slowdown: 1 as const,
      durationMs: 120,
      warnings: [{ code: 'unknown_ids' as const, count: 2 }],
    };
    expect(livePollDetailsSchema.parse(live)).toEqual(live);
    expect(syncRunDetailsSchema.parse(live).job).toBe('live_poll');
    const state = {
      job: 'asset_state' as const,
      seen: 74,
      complete: true,
      unknown: 0,
      statusChanged: 22,
      locationChanged: 20,
      newStatusLabels: 4,
    };
    expect(assetStateDetailsSchema.parse(state)).toEqual(state);
    expect(syncRunDetailsSchema.parse(state).job).toBe('asset_state');
    expect(() => syncRunDetailsSchema.parse({ ...live, slowdown: 3 })).toThrow();
  });
});
