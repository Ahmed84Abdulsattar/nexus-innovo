/**
 * "At most once per key per interval", in memory, for one API process (P2-48a review).
 *
 * For a warn line that many requests would repeat: a stored row that an answer cannot give as stored (a building's
 * shape, P2-48a; a model's link to its host, P2-38) would write the same line on every read. This lets the first
 * one through and holds the rest back for the interval (an hour by default). What the key and the line mean is the
 * caller's. Nothing
 * is stored outside the process: after a restart, or on another instance, the line is written once more.
 *
 * The memory is bounded. When the map is full, the keys whose hour has passed are dropped first, then the oldest
 * one. A key dropped early can log again before its hour is over; that only happens with more than `maxKeys` bad
 * rows at once, and never grows the map.
 */
export const ONCE_PER_INTERVAL_DEFAULT_MS = 60 * 60 * 1000;
export const ONCE_PER_INTERVAL_DEFAULT_MAX_KEYS = 10_000;

export class OncePerInterval {
  /** Key to the time it was last let through. Kept in that order: a key is put at the end each time. */
  private readonly lastAt = new Map<string, number>();

  constructor(
    private readonly intervalMs: number = ONCE_PER_INTERVAL_DEFAULT_MS,
    private readonly maxKeys: number = ONCE_PER_INTERVAL_DEFAULT_MAX_KEYS,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when the caller may log for this key now. It then counts as logged. */
  allow(key: string): boolean {
    const now = this.now();
    const last = this.lastAt.get(key);
    if (last !== undefined && now - last < this.intervalMs) return false;
    this.lastAt.delete(key);
    if (this.lastAt.size >= this.maxKeys) this.makeRoom(now);
    this.lastAt.set(key, now);
    return true;
  }

  /** The number of keys held. For tests. */
  get size(): number {
    return this.lastAt.size;
  }

  private makeRoom(now: number): void {
    // The map is in time order, so the keys whose interval has passed are at the front.
    for (const [key, at] of this.lastAt) {
      if (now - at < this.intervalMs) break;
      this.lastAt.delete(key);
    }
    while (this.lastAt.size >= this.maxKeys) {
      const oldest = this.lastAt.keys().next();
      if (oldest.done) break;
      this.lastAt.delete(oldest.value);
    }
  }
}
