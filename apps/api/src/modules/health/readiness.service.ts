import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { sql } from 'kysely';
import { DB } from '../../common/db/database.module.js';

/** A caller of /health/ready waits at most this long for the database. */
export const READINESS_TIMEOUT_MS = 2_000;
/** A failing check writes one log line a minute at most, not one per probe. */
export const READINESS_LOG_EVERY_MS = 60_000;
/** The text the alert rule searches for (infra/modules/alerts.bicep, checked by alert-signals.test.mjs). */
export const READINESS_FAILED_TEXT = 'readiness check failed';

/**
 * "Can this replica serve requests?" = "does the database answer?" (S1-09b). One `SELECT 1` through the
 * API's own pool and login, so the check proves the same path every request uses.
 *
 * - Only ONE query exists at a time, however many callers wait (the route is public): the others share it.
 * - A caller waits `READINESS_TIMEOUT_MS`, then gets "not ready". The query itself is left to end by its own
 *   limits (10 s to connect, 5 s statement timeout); until it ends, no second one starts.
 * - The reason never leaves the process: the answer is a boolean, the log line holds an error code only.
 */
@Injectable()
export class ReadinessService {
  private readonly logger = new Logger('Health');
  private query: Promise<string | undefined> | undefined;
  private lastLoggedAt = Number.NEGATIVE_INFINITY;

  constructor(@Inject(DB) private readonly db: Database) {}

  async isReady(): Promise<boolean> {
    this.query ??= this.ping().finally(() => {
      this.query = undefined;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), READINESS_TIMEOUT_MS);
    });
    try {
      const problem = await Promise.race([this.query, timeout]);
      if (problem === undefined) return true;
      this.report(problem);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Undefined when the database answered, otherwise a short code that is safe to log. */
  private async ping(): Promise<string | undefined> {
    try {
      await sql`SELECT 1`.execute(this.db);
      return undefined;
    } catch (error) {
      // A connection error message carries the host name and address: keep the code only.
      const code = (error as { code?: unknown } | null)?.code;
      return typeof code === 'string' && /^[0-9A-Z_]{1,24}$/.test(code) ? code : 'error';
    }
  }

  private report(problem: string): void {
    const now = Date.now();
    if (now - this.lastLoggedAt < READINESS_LOG_EVERY_MS) return;
    this.lastLoggedAt = now;
    this.logger.warn(`${READINESS_FAILED_TEXT}: the database did not answer (${problem})`);
  }
}
