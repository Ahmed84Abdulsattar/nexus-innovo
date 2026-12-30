import { Logger } from '@nestjs/common';
import { CLIENT_TIMINGS_MAX_LINES_PER_MINUTE, type ClientTimingMark } from '@nexus/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_TIMING_DROPPED_METRIC,
  CLIENT_TIMING_METRIC,
  LineCap,
  LogClientTimingsSink,
} from '../src/modules/client-timings/client-timings.sink.js';

/**
 * P2-36a review L3: the cap of the whole process on the timing lines. The per-user limit (10 calls of 20 marks a
 * minute) bounds one user; this bounds them all: at most 2,000 metric lines a minute, the rest dropped and counted,
 * and one line a minute with the count.
 */
const MARK: ClientTimingMark = {
  mark: 'model.first_visible',
  ms: 2_400,
  delivery: 'aps_viewable',
  cache: 'cold',
  network: '4g',
  device: 'desktop',
  app: '0.0.0',
};

describe('LineCap', () => {
  it('takes up to the cap a window, drops and counts the rest, and gives the count once the window has ended', () => {
    let now = 1_000_000;
    const cap = new LineCap(3, () => now);
    expect([cap.take(), cap.take(), cap.take(), cap.take(), cap.take()]).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
    // The window has not ended: no count yet.
    expect(cap.drainDropped()).toBe(0);
    now += 59_999;
    expect(cap.take()).toBe(false);
    expect(cap.drainDropped()).toBe(0);
    now += 1;
    // A new window: the 3 drops of the last one, once; and lines pass again.
    expect(cap.drainDropped()).toBe(3);
    expect(cap.drainDropped()).toBe(0);
    expect(cap.take()).toBe(true);
    expect(cap.take()).toBe(true);
    expect(cap.take()).toBe(true);
    expect(cap.take()).toBe(false);
    // At shutdown the open window counts too.
    expect(cap.drainDropped()).toBe(0);
    expect(cap.drainDropped(true)).toBe(1);
    expect(cap.drainDropped(true)).toBe(0);
  });
});

describe('LogClientTimingsSink, the cap of the whole process', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it(`writes at most ${CLIENT_TIMINGS_MAX_LINES_PER_MINUTE} lines a minute, then one line with the count of the drops`, () => {
    let now = 5_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const lines: string[] = [];
    vi.spyOn(Logger.prototype, 'log').mockImplementation((message: unknown) => {
      lines.push(String(message));
    });
    const sink = new LogClientTimingsSink();
    try {
      // 101 users' worth of full calls: 2,020 marks in the same minute.
      for (let call = 0; call < 101; call++) sink.write(Array.from({ length: 20 }, () => MARK));
      expect(lines).toHaveLength(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE);
      expect(lines.every((l) => JSON.parse(l).metric === CLIENT_TIMING_METRIC)).toBe(true);

      // Still the same minute: no count yet.
      sink.reportDropped();
      expect(lines).toHaveLength(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE);

      // The next minute: one line with the count, then the mark itself.
      now += 60_000;
      sink.write([MARK]);
      expect(lines.slice(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE).map((l) => JSON.parse(l))).toEqual([
        { metric: CLIENT_TIMING_DROPPED_METRIC, dropped: 20 },
        expect.objectContaining({ metric: CLIENT_TIMING_METRIC, mark: 'model.first_visible' }),
      ]);

      // The count is given once; with no drops there is no count line.
      now += 60_000;
      sink.reportDropped();
      expect(lines).toHaveLength(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE + 2);
    } finally {
      sink.onModuleDestroy();
    }
  });

  it('gives the count at the minute even when no mark comes after (the timer), and on shutdown', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      const lines: string[] = [];
      vi.spyOn(Logger.prototype, 'log').mockImplementation((message: unknown) => {
        lines.push(String(message));
      });
      const sink = new LogClientTimingsSink();
      for (let call = 0; call < 100; call++) sink.write(Array.from({ length: 20 }, () => MARK));
      sink.write([MARK, MARK, MARK]);
      expect(lines).toHaveLength(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE);
      vi.advanceTimersByTime(60_000);
      expect(JSON.parse(lines.at(-1) as string)).toEqual({
        metric: CLIENT_TIMING_DROPPED_METRIC,
        dropped: 3,
      });

      // Drops of the window still open at shutdown are not lost.
      for (let call = 0; call < 101; call++) sink.write(Array.from({ length: 20 }, () => MARK));
      vi.advanceTimersByTime(30_000);
      const before = lines.length;
      sink.onModuleDestroy();
      expect(lines.length).toBe(before + 1);
      expect(JSON.parse(lines.at(-1) as string)).toEqual({
        metric: CLIENT_TIMING_DROPPED_METRIC,
        dropped: 20,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
