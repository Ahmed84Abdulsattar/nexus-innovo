import { Injectable } from '@nestjs/common';
import {
  RetryLaterException,
  TooManyRequestsException,
} from '../../common/rate-limit/rate-limit.js';

/** At most this many of one user's event reads run at the same time in one API replica (security review L5). */
export const MAX_EVENT_READS_PER_USER = 2;
/** Retry-After of a read refused because the user already has MAX_EVENT_READS_PER_USER running, in seconds. */
export const EVENT_READ_BUSY_RETRY_SECONDS = 2;
/** Retry-After of a read the database cancelled at the pool's statement_timeout (57014), in seconds. */
export const EVENT_READ_TIMEOUT_RETRY_SECONDS = 10;
const PG_QUERY_CANCELED = '57014';

/**
 * Guards the three event reads (`GET /events`, `GET /assets/{id}/events`, `GET /events/unread-count`; D21-04h security
 * review L5). Each is bounded by the pool's 5 s statement_timeout, but one user firing many of the most expensive
 * shapes at once could still hold most of the pool:
 *   - an in-process counter allows MAX_EVENT_READS_PER_USER concurrent reads per user; above it the read is 429 with
 *     Retry-After. It is PER API REPLICA on purpose (no shared store): with N replicas a user can run up to 2 x N
 *     reads, still a small bounded share of every replica's pool.
 *   - a statement the database cancelled (57014, statement_timeout) is 503 with Retry-After instead of a 500, like the
 *     explorer export and the admin writes.
 * The web asks for at most one list, one bell and one recent-events box at a time, and only every 60 s.
 */
@Injectable()
export class EventReadLimiter {
  private readonly perUser = new Map<string, number>();

  async run<T>(userId: string, read: () => Promise<T>): Promise<T> {
    const running = this.perUser.get(userId) ?? 0;
    if (running >= MAX_EVENT_READS_PER_USER) {
      throw new TooManyRequestsException(EVENT_READ_BUSY_RETRY_SECONDS);
    }
    this.perUser.set(userId, running + 1);
    try {
      return await read();
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === PG_QUERY_CANCELED) {
        throw new RetryLaterException(EVENT_READ_TIMEOUT_RETRY_SECONDS);
      }
      throw error;
    } finally {
      const left = (this.perUser.get(userId) ?? 1) - 1;
      if (left <= 0) this.perUser.delete(userId);
      else this.perUser.set(userId, left);
    }
  }

  /** Reads running now for this user (tests). */
  running(userId: string): number {
    return this.perUser.get(userId) ?? 0;
  }
}
