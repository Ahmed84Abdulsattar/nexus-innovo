import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { DB } from '../db/database.module.js';
import type { AuditContext } from './audit-context.js';
import type { AuditEvent } from './audit-events.js';
import { boundedText, REDACTED, sanitizeDetails, SECRET_KEY, type JsonObject } from './sanitize.js';

/**
 * The one writer of audit.log in the API (S1-04, R-05). Sign-in (PostgresAccessDirectory) and every
 * admin change, setting edit and CSV export go through `record`.
 *
 * Changes are audited in the SAME transaction as the change, so a change without its audit row (or an
 * audit row for a change that rolled back) cannot exist:
 *
 *   await db.transaction().execute(async (trx) => {
 *     ...the change, using trx...
 *     await audit.record(event, ctx, trx);
 *   });
 *
 * `record` throws when the insert fails, so the change rolls back. Only sign-in uses `recordBestEffort`
 * (a missing partition must not lock everybody out; see docs/08 section 2 step 6).
 *
 * Rows are insert-only: the nexus_api role has INSERT and SELECT on audit.log and nothing else
 * (db/roles.sql). Details are cleaned by sanitizeDetails: no tokens, passwords or secret-looking
 * keys, at most 8 KB.
 */
@Injectable()
export class AuditWriter {
  private readonly logger = new Logger(AuditWriter.name);

  /** How many best-effort writes failed since start (the log line has event=audit.write_failed). */
  writeFailures = 0;

  constructor(@Inject(DB) private readonly db: Database) {}

  /** `executor` is the transaction of the change (or omitted for a stand-alone row). */
  async record(
    event: AuditEvent,
    context: AuditContext,
    executor: Database = this.db,
  ): Promise<void> {
    const details = this.detailsOf(event, context);
    await executor
      .insertInto('audit.log')
      .values({
        user_id: context.actor?.userId ?? null,
        action: boundedText(event.action, 100) ?? event.action,
        target_type: boundedText(event.target.type, 100),
        target_id: boundedText(event.target.id, 200),
        details,
        ip: context.ip ?? null,
        user_agent: boundedText(context.userAgent, 512),
        correlation_id: boundedText(context.requestId, 100),
      })
      .execute();
  }

  /** Never throws: a failed write is counted and logged as event=audit.write_failed (alert on it). */
  async recordBestEffort(event: AuditEvent, context: AuditContext): Promise<boolean> {
    try {
      await this.record(event, context);
      return true;
    } catch (error) {
      this.writeFailures += 1;
      this.logger.error(
        JSON.stringify({
          event: 'audit.write_failed',
          action: event.action,
          userId: context.actor?.userId ?? null,
          failures: this.writeFailures,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return false;
    }
  }

  /**
   * The stored details: the event's own, plus a snapshot of who did it (the user row can change its
   * name later; the audit row must keep what was true then).
   */
  private detailsOf(event: AuditEvent, context: AuditContext): JsonObject | null {
    let details: Record<string, unknown> = { ...event.details };
    if (event.action === 'settings.changed' && SECRET_KEY.test(event.details.key)) {
      details = { ...details, before: REDACTED, after: REDACTED };
    }
    const sanitized = sanitizeDetails(details);
    if (!context.actor || sanitized.truncated) return sanitized.value;
    const actor: JsonObject = {};
    if (context.actor.oid) actor['oid'] = context.actor.oid;
    const name = boundedText(context.actor.displayName, 200);
    if (name) actor['displayName'] = name;
    return { ...sanitized.value, actor };
  }
}
