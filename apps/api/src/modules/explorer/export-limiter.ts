import { Injectable } from '@nestjs/common';
import { TooManyRequestsException } from '../../common/rate-limit/rate-limit.js';

/** At most this many exports run at the same time in one API instance, and one per user (A-M2b). */
export const MAX_EXPORTS_PER_INSTANCE = 2;
export const MAX_EXPORTS_PER_USER = 1;
/** Retry-After of a refused export, in seconds. */
const RETRY_AFTER_SECONDS = 10;

/**
 * In-process semaphore for the CSV export, which buffers its rows (docs/10). `acquire` returns the
 * release function (call it in `finally`) or throws 429 with Retry-After when the user or the instance
 * is already at its limit. It is per instance on purpose: it protects this process's memory and pool.
 */
@Injectable()
export class ExportLimiter {
  private readonly perUser = new Map<string, number>();
  private running = 0;

  acquire(userId: string): () => void {
    const mine = this.perUser.get(userId) ?? 0;
    if (mine >= MAX_EXPORTS_PER_USER || this.running >= MAX_EXPORTS_PER_INSTANCE) {
      throw new TooManyRequestsException(RETRY_AFTER_SECONDS);
    }
    this.perUser.set(userId, mine + 1);
    this.running += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running -= 1;
      const left = (this.perUser.get(userId) ?? 1) - 1;
      if (left <= 0) this.perUser.delete(userId);
      else this.perUser.set(userId, left);
    };
  }
}
