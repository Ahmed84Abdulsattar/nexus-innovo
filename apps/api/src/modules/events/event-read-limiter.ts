import { Injectable } from '@nestjs/common';
import { PG_QUERY_CANCELED } from '../../common/db/admin-write.js';
import {
  RetryLaterException,
  TooManyRequestsException,
} from '../../common/rate-limit/rate-limit.js';

/**
 * At most this many of one user's event reads run at the same time in one API replica (security review L5, re-check
 * Low-2). The web alone can make 3 at once: the project page with `?asset=` mounts the bell, the project's recent
 * events and the asset's recent events, each asking again every 60 s. A second Notifications tab adds more, so the cap
 * leaves room for that and the web retries a 429 once after Retry-After (apps/web useEvents.ts).
 */
export const MAX_EVENT_READS_PER_USER = 4;
/**
 * At most this many of one user's `POST /events/read` run at the same time in one API replica (re-check Nit-1). It is
 * a separate counter, so a write never waits for the user's polling reads. The web sends its batches one after the
 * other; 2 leaves room for a row opened while "Mark all read" runs.
 */
export const MAX_EVENT_WRITES_PER_USER = 2;
/** Retry-After of a request refused because the user already has the maximum running, in seconds. */
export const EVENT_READ_BUSY_RETRY_SECONDS = 2;
/** Retry-After of a statement the database cancelled at the pool's statement_timeout (57014), in seconds. */
export const EVENT_READ_TIMEOUT_RETRY_SECONDS = 10;

/**
 * Guards the event endpoints (D21-04h security review L5 and its re-check). Each statement is bounded by the pool's
 * 5 s statement_timeout, but one user firing many of the most expensive shapes at once could still hold most of the
 * pool:
 *   - the three reads (`GET /events`, `GET /assets/{id}/events`, `GET /events/unread-count`) share an in-process
 *     counter of MAX_EVENT_READS_PER_USER per user, and `POST /events/read` has its own of MAX_EVENT_WRITES_PER_USER;
 *     above it the request is 429 with Retry-After. Both are PER API REPLICA on purpose (no shared store): with N
 *     replicas a user can run up to 4 x N reads and 2 x N writes, still a small bounded share of every replica's pool.
 *   - a statement the database cancelled (57014, statement_timeout) is 503 with Retry-After instead of a 500, like the
 *     explorer export and the admin writes.
 */
@Injectable()
export class EventReadLimiter {
  private readonly reads = new Map<string, number>();
  private readonly writes = new Map<string, number>();

  /** Runs one event read of `userId`. */
  run<T>(userId: string, read: () => Promise<T>): Promise<T> {
    return this.guard(this.reads, MAX_EVENT_READS_PER_USER, userId, read);
  }

  /** Runs one `POST /events/read` of `userId`. */
  write<T>(userId: string, write: () => Promise<T>): Promise<T> {
    return this.guard(this.writes, MAX_EVENT_WRITES_PER_USER, userId, write);
  }

  /** Reads running now for this user (tests). */
  running(userId: string): number {
    return this.reads.get(userId) ?? 0;
  }

  /** Writes running now for this user (tests). */
  writing(userId: string): number {
    return this.writes.get(userId) ?? 0;
  }

  private async guard<T>(
    counts: Map<string, number>,
    max: number,
    userId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const running = counts.get(userId) ?? 0;
    if (running >= max) throw new TooManyRequestsException(EVENT_READ_BUSY_RETRY_SECONDS);
    counts.set(userId, running + 1);
    try {
      return await work();
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === PG_QUERY_CANCELED) {
        throw new RetryLaterException(EVENT_READ_TIMEOUT_RETRY_SECONDS);
      }
      throw error;
    } finally {
      const left = (counts.get(userId) ?? 1) - 1;
      if (left <= 0) counts.delete(userId);
      else counts.set(userId, left);
    }
  }
}
