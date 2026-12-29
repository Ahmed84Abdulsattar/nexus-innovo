import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, loadConfig } from '../src/config/env.js';
import { ExplorerController } from '../src/modules/explorer/explorer.controller.js';
import type { ExplorerService } from '../src/modules/explorer/explorer.service.js';
import type { ExportLimiter } from '../src/modules/explorer/export-limiter.js';
import {
  EXPORT_SHUTDOWN_CUT_MS,
  ExportSendLimit,
  type SendingResponse,
} from '../src/modules/explorer/export-send-limit.js';
import { TEST_ENV } from './helpers/auth.js';

/**
 * P2-EXPORT-SENDLIMIT: the longest a CSV export request may take, read and send (`export-send-limit.ts`). The
 * timer itself, on a response that is only an event emitter, and the controller with a read that takes its time.
 * The real route over a socket is in `explorer-export-abort-db.test.ts`.
 */
const USER = 'aaaaaaaa-0000-4000-8000-0000000000c1';

class FakeResponse extends EventEmitter implements SendingResponse {
  destroyed = false;
  socket: { bytesWritten: number } | null = null;
  destroys = 0;
  destroy(): void {
    this.destroys += 1;
    this.destroyed = true;
    // Node closes a destroyed response.
    this.emit('close');
  }
}

describe('the send limit of the CSV export (P2-EXPORT-SENDLIMIT)', () => {
  let limit: ExportSendLimit;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    limit = new ExportSendLimit(loadConfig({ ...TEST_ENV, EXPORT_MAX_SEND_SECONDS: '60' }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('cuts a response that is still open at the limit, once, and not a moment before', () => {
    const response = new FakeResponse();
    limit.watch(response, USER);
    vi.advanceTimersByTime(59_999);
    expect(response.destroys).toBe(0);
    vi.advanceTimersByTime(1);
    expect(response.destroys).toBe(1);
    vi.advanceTimersByTime(600_000);
    expect(response.destroys).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('logs one line on a cut: the user id, the limit and the bytes sent, nothing else of the request', () => {
    const response = new FakeResponse();
    response.socket = { bytesWritten: 4096 };
    limit.watch(response, USER);
    vi.advanceTimersByTime(60_000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toEqual([
      `csv_export_cut user=${USER} reason=limit after_ms=60000 sent_bytes=4096: the file was not taken in time, the connection was closed`,
    ]);
  });

  it('logs sent_bytes=0 when the socket has been detached from the response', () => {
    limit.watch(new FakeResponse(), USER);
    vi.advanceTimersByTime(60_000);
    expect(String(warn.mock.calls[0]?.[0])).toContain(' sent_bytes=0:');
  });

  it('clears the timer when the response is sent whole: no cut, no line', () => {
    const response = new FakeResponse();
    limit.watch(response, USER);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    response.emit('close');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(600_000);
    expect(response.destroys).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('clears the timer when the client leaves first', () => {
    const response = new FakeResponse();
    limit.watch(response, USER);
    // The client's own abort: Node destroys the response and closes it.
    response.destroyed = true;
    response.emit('close');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(600_000);
    expect(response.destroys).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('starts no timer for a client that has left already', () => {
    const response = new FakeResponse();
    response.destroyed = true;
    limit.watch(response, USER);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('each export has its own timer', () => {
    const first = new FakeResponse();
    const second = new FakeResponse();
    limit.watch(first, USER);
    vi.advanceTimersByTime(30_000);
    limit.watch(second, USER);
    vi.advanceTimersByTime(30_000);
    expect([first.destroys, second.destroys]).toEqual([1, 0]);
    vi.advanceTimersByTime(30_000);
    expect([first.destroys, second.destroys]).toEqual([1, 1]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('tells the caller when the export is cut: the limit after the start', () => {
    const start = Date.now();
    expect(limit.watch(new FakeResponse(), USER).cutAt).toBe(start + 60_000);
  });

  it('on shutdown, a long time left becomes EXPORT_SHUTDOWN_CUT_MS, and the cut says reason=shutdown', () => {
    limit.maxSendMs = 230_000;
    const response = new FakeResponse();
    response.socket = { bytesWritten: 512 };
    const watch = limit.watch(response, USER);
    vi.advanceTimersByTime(10_000);
    limit.beforeApplicationShutdown();
    expect(watch.cutAt).toBe(Date.now() + EXPORT_SHUTDOWN_CUT_MS);
    vi.advanceTimersByTime(EXPORT_SHUTDOWN_CUT_MS - 1);
    expect(response.destroys).toBe(0);
    vi.advanceTimersByTime(1);
    expect(response.destroys).toBe(1);
    expect(warn.mock.calls).toEqual([
      [
        `csv_export_cut user=${USER} reason=shutdown after_ms=${10_000 + EXPORT_SHUTDOWN_CUT_MS} sent_bytes=512: the API is stopping, the connection was closed`,
      ],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('on shutdown, a shorter time left is kept, with reason=limit', () => {
    const response = new FakeResponse();
    const watch = limit.watch(response, USER);
    vi.advanceTimersByTime(30_000);
    limit.beforeApplicationShutdown();
    expect(watch.cutAt).toBe(Date.now() + 30_000);
    vi.advanceTimersByTime(30_000);
    expect(response.destroys).toBe(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(' reason=limit after_ms=60000 ');
  });

  it('an export that starts while the API is stopping gets EXPORT_SHUTDOWN_CUT_MS at most', () => {
    limit.maxSendMs = 230_000;
    limit.beforeApplicationShutdown();
    const response = new FakeResponse();
    expect(limit.watch(response, USER).cutAt).toBe(Date.now() + EXPORT_SHUTDOWN_CUT_MS);
    vi.advanceTimersByTime(EXPORT_SHUTDOWN_CUT_MS);
    expect(response.destroys).toBe(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(' reason=shutdown ');
  });

  it('shutdown leaves the exports that have ended alone', () => {
    const response = new FakeResponse();
    limit.watch(response, USER);
    response.emit('close');
    limit.beforeApplicationShutdown();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(600_000);
    expect(response.destroys).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('the timer starts with the request: a slow read eats into the send time', async () => {
    let notAfter: (() => number) | undefined;
    const service = {
      exportEnabled: () => Promise.resolve(true),
      exportCsv: (_access: unknown, _body: unknown, _context: unknown, cutAt: () => number) => {
        notAfter = cutAt;
        // The read takes 40 of the 60 seconds.
        return new Promise<{ lines: string[]; rows: number }>((resolve) =>
          setTimeout(() => resolve({ lines: ['a\r\n'], rows: 1 }), 40_000),
        );
      },
    } as unknown as ExplorerService;
    let released = 0;
    const limiter = { acquire: () => () => (released += 1) } as unknown as ExportLimiter;
    const controller = new ExplorerController(service, limiter, limit);
    const response = new FakeResponse();
    const start = Date.now();
    const answer = controller.export(
      { access: { userId: USER } } as never,
      {} as never,
      {} as never,
      { raw: response },
    );
    // The read is told the same time as the timer: the request's start plus the limit.
    await vi.advanceTimersByTimeAsync(0);
    expect(notAfter?.()).toBe(start + 60_000);
    await vi.advanceTimersByTimeAsync(40_000);
    await answer;
    // 20 s are left to send, not 60.
    await vi.advanceTimersByTimeAsync(19_999);
    expect(response.destroys).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(response.destroys).toBe(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(' reason=limit after_ms=60000 ');
    // The close of the cut frees the slot.
    expect(released).toBe(1);
  });

  it('a read that runs out of the request time is cut with the same line, not answered with a 503', async () => {
    const service = {
      exportEnabled: () => Promise.resolve(true),
      // The read's last statement is cancelled at the request's time, a moment before the timer fires.
      exportCsv: () =>
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('expired')), 59_999)),
    } as unknown as ExplorerService;
    const limiter = { acquire: () => () => undefined } as unknown as ExportLimiter;
    const controller = new ExplorerController(service, limiter, limit);
    const response = new FakeResponse();
    const answer = controller.export(
      { access: { userId: USER } } as never,
      {} as never,
      {} as never,
      { raw: response },
    );
    const failed = expect(answer).rejects.toThrow('expired');
    await vi.advanceTimersByTimeAsync(59_999);
    await failed;
    // Not due yet: the error goes out as it is, and the timer still runs.
    expect(response.destroys).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(response.destroys).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('cutIfDue cuts at once when the time is up, once, and leaves an early error alone', () => {
    const due = new FakeResponse();
    const watch = limit.watch(due, USER);
    limit.cutIfDue(watch);
    expect(due.destroys).toBe(0);
    // The clock reaches cutAt, but the timer has not run yet.
    vi.setSystemTime(watch.cutAt);
    limit.cutIfDue(watch);
    expect(due.destroys).toBe(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(' reason=limit after_ms=60000 ');
    vi.advanceTimersByTime(600_000);
    limit.cutIfDue(watch);
    expect(due.destroys).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('EXPORT_MAX_SEND_SECONDS: 230 by default, a whole number from 10 to 540', () => {
    expect(loadConfig({ ...TEST_ENV }).explorer.exportMaxSendSeconds).toBe(230);
    expect(
      loadConfig({ ...TEST_ENV, EXPORT_MAX_SEND_SECONDS: '' }).explorer.exportMaxSendSeconds,
    ).toBe(230);
    for (const ok of ['10', '540']) {
      expect(
        loadConfig({ ...TEST_ENV, EXPORT_MAX_SEND_SECONDS: ok }).explorer.exportMaxSendSeconds,
      ).toBe(Number(ok));
    }
    for (const bad of ['9', '541', '3600', '0', '-1', '1.5', 'ten']) {
      expect(() => loadConfig({ ...TEST_ENV, EXPORT_MAX_SEND_SECONDS: bad }), bad).toThrow(
        ConfigError,
      );
    }
    expect(new ExportSendLimit(loadConfig({ ...TEST_ENV })).maxSendMs).toBe(230_000);
  });
});
