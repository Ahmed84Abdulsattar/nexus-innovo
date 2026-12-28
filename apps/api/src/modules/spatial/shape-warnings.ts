/**
 * "At most once per key per interval", in memory, for one API process (P2-48a review).
 *
 * The buildings list is polled by many users, so a stored row that the answer cannot give as stored would write
 * the same warn line on every read. This lets the first one through and holds the rest back for an hour. Nothing
 * is stored outside the process: after a restart, or on another instance, the line is written once more.
 *
 * The memory is bounded. When the map is full, the keys whose hour has passed are dropped first, then the oldest
 * one. A key dropped early can log again before its hour is over; that only happens with more than `maxKeys` bad
 * rows at once, and never grows the map.
 */
export const SHAPE_WARNING_INTERVAL_MS = 60 * 60 * 1000;
export const SHAPE_WARNING_MAX_KEYS = 10_000;

export class OncePerInterval {
  /** Key to the time it was last let through. Kept in that order: a key is put at the end each time. */
  private readonly lastAt = new Map<string, number>();

  constructor(
    private readonly intervalMs: number = SHAPE_WARNING_INTERVAL_MS,
    private readonly maxKeys: number = SHAPE_WARNING_MAX_KEYS,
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
