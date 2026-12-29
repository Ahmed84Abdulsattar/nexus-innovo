/** What one window of requests looked like. Times in milliseconds, rounded to one decimal. */
export interface RequestSummary {
  count: number;
  /** Answers with a 5xx status. */
  errors5xx: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

/** Above this many requests in one window a random sample of this size stands for all of them. */
export const MAX_SAMPLES = 10_000;

const round = (ms: number): number => Math.round(ms * 10) / 10;

/** Nearest-rank percentile of an ascending list. */
function percentile(sorted: number[], p: number): number {
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? 0;
}

/**
 * Response times of one window, in memory. `record` is on the path of every request, so it only pushes a
 * number; the sorting happens once a window in `flush`. Memory is bounded: after `MAX_SAMPLES` requests a
 * uniform random sample is kept (reservoir sampling), while the count, the 5xx count and the maximum stay exact.
 */
export class RequestStats {
  private samples: number[] = [];
  private count = 0;
  private errors5xx = 0;
  private maxMs = 0;

  constructor(private readonly random: () => number = Math.random) {}

  record(durationMs: number, status: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    this.count += 1;
    if (status >= 500) this.errors5xx += 1;
    if (durationMs > this.maxMs) this.maxMs = durationMs;
    if (this.samples.length < MAX_SAMPLES) {
      this.samples.push(durationMs);
      return;
    }
    const slot = Math.floor(this.random() * this.count);
    if (slot < MAX_SAMPLES) this.samples[slot] = durationMs;
  }

  /** The summary of the window, or undefined when no request came. Starts a new window. */
  flush(): RequestSummary | undefined {
    if (this.count === 0) return undefined;
    const sorted = this.samples.sort((a, b) => a - b);
    const summary: RequestSummary = {
      count: this.count,
      errors5xx: this.errors5xx,
      p50Ms: round(percentile(sorted, 50)),
      p95Ms: round(percentile(sorted, 95)),
      p99Ms: round(percentile(sorted, 99)),
      maxMs: round(this.maxMs),
    };
    this.samples = [];
    this.count = 0;
    this.errors5xx = 0;
    this.maxMs = 0;
    return summary;
  }
}
