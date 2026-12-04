import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiCallLog } from '../src/budget/api-call-store.js';
import { isAuthFailure, isSharedAuthFailure } from '../src/poll/live-poller.js';
import { makeDbRig, type DbRig } from './poll-rig.js';

/** D21-01 (DATOMS reference of 21 Oct 2026): per-endpoint pauses and the scope of a refused key. */

const apiError = (status: number, authScope?: 'all' | 'endpoint') =>
  Object.assign(new Error(`DATOMS x failed: HTTP ${status}`), {
    name: 'DatomsApiError',
    kind: 'auth',
    status,
    ...(authScope ? { authScope } : {}),
  });

describe('D21-01: a 403 from sites or events does not trip the shared 15-minute pause', () => {
  it('401, and 403 from the list or bulk, trip it; an endpoint-scoped 403 does not', () => {
    expect(isSharedAuthFailure(apiError(401, 'all'))).toBe(true);
    expect(isSharedAuthFailure(apiError(403, 'all'))).toBe(true);
    // An older error without a scope (or another source) still trips it: fail safe.
    expect(isSharedAuthFailure(apiError(403))).toBe(true);
    const sites = apiError(403, 'endpoint');
    expect(isAuthFailure(sites)).toBe(true); // still recorded as an auth failure of that run
    expect(isSharedAuthFailure(sites)).toBe(false);
    expect(isSharedAuthFailure(new Error('x'))).toBe(false);
    expect(
      isSharedAuthFailure(
        Object.assign(new Error('x'), { name: 'DatomsApiError', kind: 'server', authScope: 'all' }),
      ),
    ).toBe(false);
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'D21-01: the call log restores usage and pauses per group',
  { timeout: 120_000 },
  () => {
    let rig: DbRig;

    beforeAll(async () => {
      rig = await makeDbRig();
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      await rig.admin.query('TRUNCATE integration.api_call');
    });

    it('writes the mode, so sites and events calls are their own groups (never counted as bulk)', async () => {
      const log = new ApiCallLog(rig.db);
      const now = Date.now();
      const base = {
        at: now - 30_000,
        status: 200,
        durationMs: 1,
        credits: 0,
        requests: 1,
        correlationId: 'c',
      };
      await log.append({ ...base, endpoint: 'telemetry.bulk', mode: 'fleet', credits: 22 });
      await log.append({ ...base, endpoint: 'assets.list', mode: 'assets' });
      await log.append({ ...base, endpoint: 'sites.list', mode: 'sites' });
      await log.append({ ...base, endpoint: 'events.list', mode: 'events' });
      expect(log.drain()).toEqual({ bulkCalls: 1, bulkCredits: 22, listCalls: 1 });
      const groups = new Map(
        (await log.loadBuckets(now - 3_600_000)).map((b) => [b.group, b] as const),
      );
      expect([...groups.keys()].sort()).toEqual(['assets', 'bulk', 'events', 'sites']);
      expect(groups.get('bulk')).toMatchObject({ requests: 1, credits: 22 });
      expect(groups.get('events')).toMatchObject({ requests: 1, credits: 0 });
    });

    it('loadBlocks returns each running pause under its own group (429s and 503s with Retry-After)', async () => {
      const now = Date.now();
      await rig.admin.query(
        `INSERT INTO integration.api_call (at, source_system, endpoint, http_status, credits, rate_limit) VALUES
         ($1, 'datoms', 'assets.list',    429, 0, '{"mode": "assets", "retryAfterMs": 600000}'),
         ($1, 'datoms', 'telemetry.bulk', 503, 0, '{"mode": "id", "retryAfterMs": 300000}'),
         ($1, 'datoms', 'events.list',    429, 0, '{"mode": "events", "retryAfterMs": 1000}'),
         ($1, 'datoms', 'telemetry.bulk', 503, 0, '{"mode": "fleet"}')`,
        [new Date(now - 10_000)],
      );
      const blocks = await log().loadBlocks();
      expect(blocks.assets).toBeGreaterThan(now + 500_000);
      expect(blocks.bulk).toBeGreaterThan(now + 200_000);
      expect(blocks.bulk).toBeLessThan(now + 300_000);
      expect(blocks.events).toBeUndefined(); // already over
      expect(blocks.sites).toBeUndefined();
    });

    it('an old row without a mode keeps the old rule (assets.list is the list, the rest is bulk)', async () => {
      await rig.admin.query(
        `INSERT INTO integration.api_call (at, source_system, endpoint, http_status, credits, rate_limit) VALUES
         (now(), 'datoms', 'assets.list', 429, 0, '{"retryAfterMs": 600000}')`,
      );
      const blocks = await log().loadBlocks();
      expect(Object.keys(blocks)).toEqual(['assets']);
    });

    const log = () => new ApiCallLog(rig.db);
  },
);
