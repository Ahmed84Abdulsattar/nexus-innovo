import { Injectable, Logger } from '@nestjs/common';
import type { ClientTimingMark } from '@nexus/shared';

/** The name of the metric line (the saved queries of `06` section 8.5 search for it). */
export const CLIENT_TIMING_METRIC = 'nexus.client.timing';

/** Where the marks go. A token, so a test can put its own in. */
export const CLIENT_TIMINGS_SINK = Symbol('CLIENT_TIMINGS_SINK');

export interface ClientTimingsSink {
  write(marks: readonly ClientTimingMark[]): void;
}

/**
 * One log line per mark, `{"metric":"nexus.client.timing", "mark": …, "ms": …, …}`, like the `nexus.api.requests`
 * line of the request times (Q680). In Azure the API's console goes to the Log Analytics workspace that Application
 * Insights uses, so one saved query per budget row gives the 75th and 95th percentile per week; on the demo laptop
 * the line is in the API's own log.
 *
 * The line holds the fields of the mark and nothing else: they are copied one by one from a body the strict schema
 * already checked, so no field that the schema does not name can reach the log. Nothing about the caller is written:
 * no user id, name, email, address, correlation id or project (docs/10 "Client timings").
 */
@Injectable()
export class LogClientTimingsSink implements ClientTimingsSink {
  private readonly logger = new Logger('Metrics');

  write(marks: readonly ClientTimingMark[]): void {
    for (const mark of marks) this.logger.log(JSON.stringify(metricLine(mark)));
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
