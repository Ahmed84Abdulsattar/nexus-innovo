import { Injectable } from '@nestjs/common';

/** After a 401/403 every DATOMS job waits this long before it tries again (a config problem: fix the key). */
export const AUTH_FAILURE_RETRY_MS = 15 * 60_000;

/**
 * One pause for ALL DATOMS jobs (live poll, asset state, catalogue). A refused key in one job
 * must stop the others from hammering DATOMS with the same key (L7).
 */
@Injectable()
export class DatomsAuthGate {
  private until = 0;

  constructor(private readonly now: () => number = Date.now) {}

  trip(): void {
    this.until = this.now() + AUTH_FAILURE_RETRY_MS;
  }

  clear(): void {
    this.until = 0;
  }

  get paused(): boolean {
    return this.now() < this.until;
  }

  /** Milliseconds left in the pause (0 when none). */
  get remainingMs(): number {
    return Math.max(0, this.until - this.now());
  }
}
