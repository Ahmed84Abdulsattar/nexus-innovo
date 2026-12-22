import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Controller, Get, type OnApplicationShutdown } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Public } from '../src/common/auth/decorators.js';
import { enableGracefulShutdown, SHUTDOWN_SIGNALS } from '../src/common/http/shutdown.js';
import { createTestApp } from './helpers/auth.js';

/** Lets the test see when the slow handler runs and when the shutdown hooks ran. */
const seen = {
  started: undefined as (() => void) | undefined,
  finishedAt: 0,
  hookAt: 0,
};
const SLOW_MS = 1500;

@Controller('test-slow')
class SlowController implements OnApplicationShutdown {
  /** Stands for the database pool: it must close only after the running request got its answer. */
  onApplicationShutdown(): void {
    seen.hookAt = performance.now();
  }

  @Public()
  @Get()
  async slow(): Promise<{ done: true }> {
    seen.started?.();
    await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
    seen.finishedAt = performance.now();
    return { done: true };
  }
}

interface Answer {
  status: number;
  body: string;
}

/** One request on its own connection (no keep-alive), so every call needs the listening socket. */
function call(port: number, path: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, agent: false, headers: { connection: 'close' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the API stops cleanly on SIGTERM (Q291)', () => {
  it('main.ts switches the shutdown hooks on, for SIGTERM and SIGINT', () => {
    const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
    expect(main).toMatch(/\n {2}enableGracefulShutdown\(app\);\n/);
    // Before listen: a signal that arrives while the server starts must already be handled.
    expect(main.indexOf('enableGracefulShutdown(app)')).toBeLessThan(main.indexOf('app.listen('));
    expect(SHUTDOWN_SIGNALS).toEqual(['SIGTERM', 'SIGINT']);
  });

  it('answers the request that was running, refuses new ones, then runs the shutdown hooks', async () => {
    const t = await createTestApp({ controllers: [SlowController] });
    enableGracefulShutdown(t.app);
    await t.app.listen(0, '127.0.0.1');
    const port = (t.app.getHttpServer().address() as AddressInfo).port;

    // Nest ends the process with the same signal once everything is closed; the test process must live.
    const killed = new Promise<[number, string | number | undefined]>((resolve) => {
      vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        resolve([pid, signal]);
        return true;
      });
    });
    const before = process.listeners('SIGTERM').length;
    expect(before).toBeGreaterThan(0);

    expect((await call(port, '/health/live')).status).toBe(200);

    const started = new Promise<void>((resolve) => (seen.started = resolve));
    const slow = call(port, '/v1/test-slow');
    await started;
    const sentAt = performance.now();
    // Node hands the signal name to the listener; emit it the same way.
    process.emit('SIGTERM', 'SIGTERM');

    // New requests never reach a handler while the slow one is still running. Three answers are possible in
    // the first instant: a connection that was accepted just before the socket closed is either reaped as idle
    // (reset) or gets Fastify's own 503; after that every connection is refused.
    const codes: string[] = [];
    while (codes.at(-1) !== 'ECONNREFUSED' && performance.now() - sentAt < SLOW_MS) {
      try {
        const answer = await call(port, '/health/live');
        expect(answer.status).toBe(503);
        expect(answer.body).not.toContain('"status":"ok"');
        codes.push('503');
      } catch (error) {
        codes.push((error as NodeJS.ErrnoException).code ?? 'unknown');
      }
    }
    expect(codes.at(-1)).toBe('ECONNREFUSED');
    expect(codes.filter((c) => !['ECONNREFUSED', 'ECONNRESET', '503'].includes(c))).toEqual([]);
    expect(performance.now() - sentAt).toBeLessThan(SLOW_MS);
    expect(seen.finishedAt).toBe(0);

    // The request that started before the signal still gets its whole answer.
    const answer = await slow;
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ done: true });

    // Then Nest ends the process with the signal it got, and no listener is left behind.
    const [pid, signal] = await killed;
    expect(pid).toBe(process.pid);
    expect(signal).toBe('SIGTERM');
    expect(seen.finishedAt).toBeGreaterThan(0);
    expect(seen.hookAt).toBeGreaterThanOrEqual(seen.finishedAt);
    expect(process.listeners('SIGTERM').length).toBe(before - 1);
  });
});
