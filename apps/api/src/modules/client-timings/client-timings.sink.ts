import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { CLIENT_TIMINGS_MAX_LINES_PER_MINUTE, type ClientTimingMark } from '@nexus/shared';

/** The name of the metric line (the saved queries of `06` section 8.5 search for it). */
export const CLIENT_TIMING_METRIC = 'nexus.client.timing';
/** The name of the line that counts the marks dropped by the cap of the whole process. */
export const CLIENT_TIMING_DROPPED_METRIC = 'nexus.client.timing.dropped';

const MINUTE_MS = 60_000;

/**
 * A fixed one-minute window for the whole process: at most `cap` lines a window; past it a line is dropped and
 * counted. `drainDropped()` gives, once, the drops of the windows that have ended since it was last called; with
 * `includeOpen` (at shutdown) also those of the window still open.
 */
export class LineCap {
  private windowStart: number;
  private count = 0;
  private dropped = 0;
  private droppedInEndedWindows = 0;

  constructor(
    private readonly cap: number,
    private readonly now: () => number,
    private readonly windowMs = MINUTE_MS,
  ) {
    this.windowStart = now();
  }

  /** True when the line may be written; false when it is dropped (and counted). */
  take(): boolean {
    this.roll();
    if (this.count < this.cap) {
      this.count++;
      return true;
    }
    this.dropped++;
    return false;
  }

  drainDropped(includeOpen = false): number {
    this.roll();
    let n = this.droppedInEndedWindows;
    this.droppedInEndedWindows = 0;
    if (includeOpen) {
      n += this.dropped;
      this.dropped = 0;
    }
    return n;
  }

  private roll(): void {
    const now = this.now();
    if (now - this.windowStart < this.windowMs) return;
    this.droppedInEndedWindows += this.dropped;
    this.dropped = 0;
    this.count = 0;
    this.windowStart = now;
  }
}

/** Where the marks go. A token, so a test can put its own in. */
export const CLIENT_TIMINGS_SINK = Symbol('CLIENT_TIMINGS_SINK');

export interface ClientTimingsSink {
  write(marks: readonly ClientTimingMark[]): void;
}

/**
 * One log line per mark, `{"metric":"nexus.client.timing", "mark": …, "ms": …, …}`, like the `nexus.api.requests`
 * line of the request times (Q715). In Azure the API's console goes to the Log Analytics workspace that Application
 * Insights uses, so one saved query per budget row gives the 75th and 95th percentile per week; on the demo laptop
 * the line is in the API's own log.
 *
 * The line holds the fields of the mark and nothing else: they are copied one by one from a body the strict schema
 * already checked, so no field that the schema does not name can reach the log. Nothing about the caller is written:
 * no user id, name, email, address, correlation id or project (docs/10 "Client timings").
 */
@Injectable()
export class LogClientTimingsSink implements ClientTimingsSink, OnModuleDestroy {
  private readonly logger = new Logger('Metrics');
  /**
   * The per-user limit (10 calls of 20 marks a minute) bounds one user; this bounds the whole process: at most
   * `CLIENT_TIMINGS_MAX_LINES_PER_MINUTE` (2,000) metric lines a minute. Past it the marks are dropped and counted,
   * and one line a minute, `{"metric":"nexus.client.timing.dropped","dropped":N}`, gives the count.
   */
  private readonly cap = new LineCap(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE, () => Date.now());
  private readonly timer = setInterval(() => this.reportDropped(), MINUTE_MS);

  constructor() {
    this.timer.unref();
  }

  write(marks: readonly ClientTimingMark[]): void {
    this.reportDropped();
    for (const mark of marks) {
      if (this.cap.take()) this.logger.log(JSON.stringify(metricLine(mark)));
    }
  }

  /** Writes the count of the marks dropped in the windows that have ended (at shutdown: also the open one). */
  reportDropped(includeOpen = false): void {
    const dropped = this.cap.drainDropped(includeOpen);
    if (dropped > 0) {
      this.logger.log(JSON.stringify({ metric: CLIENT_TIMING_DROPPED_METRIC, dropped }));
    }
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
    this.reportDropped(true);
  }
}

/** The metric line of one mark: a fixed list of fields, in a fixed order. */
export function metricLine(mark: ClientTimingMark): Record<string, string | number> {
  const line: Record<string, string | number> = {
    metric: CLIENT_TIMING_METRIC,
    mark: mark.mark,
    ms: mark.ms,
    delivery: mark.delivery,
    cache: mark.cache,
    network: mark.network,
    device: mark.device,
    app: mark.app,
  };
  if (mark.bytes !== undefined) line['bytes'] = mark.bytes;
  if (mark.fps !== undefined) line['fps'] = mark.fps;
  if (mark.usedMemoryMb !== undefined) line['usedMemoryMb'] = mark.usedMemoryMb;
  if (mark.quality !== undefined) line['quality'] = mark.quality;
  if (mark.resourceId !== undefined) line['resourceId'] = mark.resourceId;
  if (mark.resourceVersion !== undefined) line['resourceVersion'] = mark.resourceVersion;
  return line;
}
