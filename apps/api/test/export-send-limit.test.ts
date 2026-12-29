import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, loadConfig } from '../src/config/env.js';
import {
  ExportSendLimit,
  type SendingResponse,
} from '../src/modules/explorer/export-send-limit.js';
import { TEST_ENV } from './helpers/auth.js';

/**
 * P2-EXPORT-SENDLIMIT: the longest a CSV export may take to send (`export-send-limit.ts`). The timer itself, on
 * a response that is only an event emitter. The real route over a socket is in `explorer-export-abort-db.test.ts`.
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
      `csv_export_cut user=${USER} after_ms=60000 sent_bytes=4096: the file was not taken in time, the connection was closed`,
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

  it('EXPORT_MAX_SEND_SECONDS: 230 by default, a whole number from 10 to 3600', () => {
    expect(loadConfig({ ...TEST_ENV }).explorer.exportMaxSendSeconds).toBe(230);
    expect(
      loadConfig({ ...TEST_ENV, EXPORT_MAX_SEND_SECONDS: '' }).explorer.exportMaxSendSeconds,
    ).toBe(230);
    for (const ok of ['10', '3600']) {
      expect(
        loadConfig({ ...TEST_ENV, EXPORT_MAX_SEND_SECONDS: ok }).explorer.exportMaxSendSeconds,
      ).toBe(Number(ok));
    }
    for (const bad of ['9', '3601', '0', '-1', '1.5', 'ten']) {
      expect(() => loadConfig({ ...TEST_ENV, EXPORT_MAX_SEND_SECONDS: bad }), bad).toThrow(
        ConfigError,
      );
    }
    expect(new ExportSendLimit(loadConfig({ ...TEST_ENV })).maxSendMs).toBe(230_000);
  });
});
