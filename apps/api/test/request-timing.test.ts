import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REQUESTS_METRIC,
  RequestTimingService,
} from '../src/common/observability/request-timing.service.js';
import type { RequestRecord } from '../src/common/observability/telemetry.js';
import { createTestApp, type TestApp } from './helpers/auth.js';

const CONNECTION =
  'InstrumentationKey=00000000-0000-4000-8000-00000000a111;IngestionEndpoint=https://uaenorth-0.in.applicationinsights.azure.com/';
const PROJECT = '00000000-0000-4000-8000-00000000b222';

let t: TestApp | undefined;

afterEach(async () => {
  await t?.app.close();
  t = undefined;
  vi.restoreAllMocks();
});

/** The lines of the Metrics logger, parsed. */
function metricLines(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown>[] {
  return spy.mock.calls
    .map((c: unknown[]) => String(c[0]))
    .filter((l: string) => l.startsWith('{') && l.includes(REQUESTS_METRIC))
    .map((l: string) => JSON.parse(l) as Record<string, unknown>);
}

describe('request times in the log (Q292)', () => {
  it('writes one summary line for a window, without the probes, and nothing for an empty window', async () => {
    t = await createTestApp({ withTestRoutes: true });
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const timing = t.app.get(RequestTimingService);
    timing.writeSummary();
    expect(metricLines(log)).toEqual([]);

    const token = await t.token();
    expect((await t.get('/v1/test-auth/any', token)).statusCode).toBe(200);
    expect((await t.get('/v1/test-auth/any')).statusCode).toBe(401);
    expect((await t.get('/v1/no-such-route?token=secret')).statusCode).toBe(404);
    // Probes are not counted.
    expect((await t.get('/health/live')).statusCode).toBe(200);
    expect((await t.get('/health/ready')).statusCode).toBe(503);

    timing.writeSummary();
    const lines = metricLines(log);
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(Object.keys(line)).toEqual([
      'metric',
      'windowSeconds',
      'count',
      'errors5xx',
      'p50Ms',
      'p95Ms',
      'p99Ms',
      'maxMs',
    ]);
    expect(line).toMatchObject({ metric: 'nexus.api.requests', windowSeconds: 60, count: 3 });
    expect(line['errors5xx']).toBe(0);
    for (const key of ['p50Ms', 'p95Ms', 'p99Ms', 'maxMs']) {
      expect(typeof line[key]).toBe('number');
      expect(line[key] as number).toBeGreaterThanOrEqual(0);
    }
    expect(line['p95Ms'] as number).toBeLessThanOrEqual(line['maxMs'] as number);
    // The form the alert query reads (infra/modules/alerts.bicep).
    const text = JSON.stringify(line);
    expect(/"count":(\d+)/.exec(text)?.[1]).toBe('3');
    expect(/"p95Ms":([0-9.]+)/.exec(text)?.[1]).toBe(String(line['p95Ms']));

    // A new window starts empty.
    timing.writeSummary();
    expect(metricLines(log)).toHaveLength(1);
  });

  it('writes the last window when the app stops', async () => {
    t = await createTestApp();
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    expect((await t.get('/v1/me')).statusCode).toBe(401);
    await t.app.close();
    t = undefined;
    expect(metricLines(log)).toMatchObject([{ count: 1 }]);
  });
});

describe('telemetry to Application Insights (Q292)', () => {
  it('is not started without APPLICATIONINSIGHTS_CONNECTION_STRING', async () => {
    const starter = vi.fn();
    t = await createTestApp({ telemetryStarter: starter });
    expect(t.config.telemetry).toBeUndefined();
    expect((await t.get('/v1/me')).statusCode).toBe(401);
    expect(starter).not.toHaveBeenCalled();
  });

  it('sends method, route template, status, time and correlation id, and nothing else', async () => {
    const records: RequestRecord[] = [];
    const stop = vi.fn(() => Promise.resolve());
    const starter = vi.fn(() =>
      Promise.resolve({ recordRequest: (r: RequestRecord) => void records.push(r), stop }),
    );
    t = await createTestApp({
      withTestRoutes: true,
      telemetryStarter: starter,
      env: {
        APPLICATIONINSIGHTS_CONNECTION_STRING: CONNECTION,
        AZURE_CLIENT_ID: '00000000-0000-4000-8000-00000000C333',
      },
    });
    expect(starter).toHaveBeenCalledExactlyOnceWith({
      connectionString: CONNECTION,
      managedIdentityClientId: '00000000-0000-4000-8000-00000000c333',
    });

    // A user without a role and without the default role (ADR 0024 gives every signed-in user `viewer`): the
    // route with the project id in its path answers 403, so the record must hold the template, not the id.
    const app = t;
    app.directory.setDefaultRole(null);
    const token = await app.token();
    let denied: Awaited<ReturnType<typeof app.get>>;
    try {
      denied = await app.get(`/v1/test-auth/projects/${PROJECT}?q=secret-search`, token);
    } finally {
      // Open visibility again, the state every other test expects, whatever the request did.
      app.directory.useOpenVisibility();
    }
    expect(denied.statusCode).toBe(403);
    expect((await t.get('/v1/no-such-route/abc?token=secret')).statusCode).toBe(404);
    expect((await t.get('/health/live')).statusCode).toBe(200);

    expect(records).toHaveLength(2);
    expect(records[0]).toEqual({
      method: 'GET',
      route: '/v1/test-auth/projects/:projectId',
      status: 403,
      durationMs: expect.any(Number) as number,
      correlationId: denied.json<{ correlationId: string }>().correlationId,
    });
    expect(records[1]).toMatchObject({ method: 'GET', route: 'unmatched', status: 404 });
    const sent = JSON.stringify(records);
    for (const secret of [PROJECT, 'secret', 'Bearer', token, 'test.user', '127.0.0.1']) {
      expect(sent).not.toContain(secret);
    }

    expect(stop).not.toHaveBeenCalled();
    await t.app.close();
    t = undefined;
    expect(stop).toHaveBeenCalledOnce();
  });

  it('never stops the API: a failed start and a failing record are logged once, requests go on', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const warnings = (): string[] =>
      warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('telemetry:'));

    t = await createTestApp({
      telemetryStarter: () =>
        Promise.reject(new Error('connect to https://user:pw@example.test/x?key=abc failed')),
      env: { APPLICATIONINSIGHTS_CONNECTION_STRING: CONNECTION },
    });
    expect((await t.get('/v1/me')).statusCode).toBe(401);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('could not start, the API runs without it');
    expect(warnings()[0]).not.toMatch(/user:pw|example\.test|abc/);
    await t.app.close();
    warn.mockClear();

    t = await createTestApp({
      telemetryStarter: () =>
        Promise.resolve({
          recordRequest: () => {
            throw new Error('broken');
          },
          stop: () => Promise.reject(new Error('cannot flush')),
        }),
      env: { APPLICATIONINSIGHTS_CONNECTION_STRING: CONNECTION },
    });
    for (let i = 0; i < 3; i += 1) expect((await t.get('/v1/me')).statusCode).toBe(401);
    expect(warnings()).toEqual(['telemetry: a record could not be written (Error: broken)']);
    await t.app.close();
    t = undefined;
    expect(warnings().at(-1)).toContain('could not send the last records');
  });
});
