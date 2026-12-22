import { createServer, type Server, type Socket, AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { healthReadySchema } from '@nexus/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  READINESS_FAILED_TEXT,
  READINESS_TIMEOUT_MS,
  ReadinessService,
} from '../src/modules/health/readiness.service.js';
import { createTestApp, type TestApp } from './helpers/auth.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('with a database that refuses the connection', () => {
  // TEST_ENV points at 127.0.0.1:1, where nothing listens.
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.app.close();
  });

  it('GET /health/live answers 200 without a token (@Public), and never asks the database', async () => {
    const res = await t.get('/health/live');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('GET /health/ready answers 503 without a token, with a body that says nothing else', async () => {
    const res = await t.get('/health/ready');
    expect(res.statusCode).toBe(503);
    expect(res.body).toBe('{"status":"unavailable"}');
    expect(healthReadySchema.parse(res.json())).toEqual({ status: 'unavailable' });
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['cache-control']).toBe('no-store');
    // The security headers of every other answer are on this one too.
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    // Liveness is not touched by it.
    expect((await t.get('/health/live')).statusCode).toBe(200);
  });

  it('is not under /v1', async () => {
    expect((await t.get('/v1/health/ready')).statusCode).toBe(404);
  });

  it('logs the failure once a minute at most, with a code and no host, address or URL', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const service = t.app.get(ReadinessService);
    // Start from "never logged", whatever the tests above did.
    (service as unknown as { lastLoggedAt: number }).lastLoggedAt = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < 3; i += 1) expect(await service.isReady()).toBe(false);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('readiness'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      new RegExp(`^${READINESS_FAILED_TEXT}: the database did not answer \\([0-9A-Za-z_]+\\)$`),
    );
    expect(lines[0]).not.toMatch(/127\.0\.0\.1|localhost|postgres|nexus_api|:\/\//);
  });
});

describe('with a database that accepts the connection and never answers', () => {
  let trap: Server;
  const sockets: Socket[] = [];
  let t: TestApp;

  beforeAll(async () => {
    trap = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
    const port = (trap.address() as AddressInfo).port;
    t = await createTestApp({
      env: { DATABASE_URL: `postgres://nexus_api_local@127.0.0.1:${port}/nexus_unit_tests` },
    });
  });

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => trap.close(resolve));
    await t.app.close();
  });

  it('answers 503 after the short timeout, and many callers share one database query', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const startedAt = performance.now();
    const answers = await Promise.all(Array.from({ length: 20 }, () => t.get('/health/ready')));
    const took = performance.now() - startedAt;
    for (const res of answers) {
      expect(res.statusCode).toBe(503);
      expect(res.body).toBe('{"status":"unavailable"}');
    }
    expect(took).toBeGreaterThanOrEqual(READINESS_TIMEOUT_MS - 50);
    expect(took).toBeLessThan(READINESS_TIMEOUT_MS + 2_500);
    // The first query is still waiting for the trap: a second round starts no new one.
    expect((await t.get('/health/ready')).statusCode).toBe(503);
    expect(sockets).toHaveLength(1);
    // Liveness answers at once all the while.
    const liveAt = performance.now();
    expect((await t.get('/health/live')).statusCode).toBe(200);
    expect(performance.now() - liveAt).toBeLessThan(500);
  });
});
