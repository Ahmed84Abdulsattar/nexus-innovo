import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { AUDIT_ACTIONS } from '@nexus/shared';
import { DB } from '../db/database.module.js';
import type { AuditContext } from './audit-context.js';
import { IDENTIFYING_KEYS, type AuditEvent } from './audit-events.js';
import {
  boundedText,
  REDACTED,
  sanitizeDetails,
  isSecretKey,
  type JsonObject,
} from './sanitize.js';

/** Actions that are written on their own, outside a change's transaction (nothing is being changed). */
const STANDALONE_ACTIONS: ReadonlySet<string> = new Set(['auth.sign_in', 'dev.token_issued']);

/**
 * The one writer of audit.log in the API (S1-04, R-05). Sign-in (PostgresAccessDirectory) and every
 * admin change, setting edit and CSV export go through it.
 *
 * Changes are audited in the SAME transaction as the change, so a change without its audit row (or an
 * audit row for a change that rolled back) cannot exist:
 *
 *   await db.transaction().execute(async (trx) => {
 *     ...the change, using trx...
 *     await audit.record(event, ctx, trx);
 *   });
 *
 * `record` needs the transaction and throws when the insert fails, so the change rolls back. Only
 * sign-in (and the local dev token) use `recordStandalone`, which never throws: a missing partition
 * must not lock everybody out (docs/08 section 2 step 6).
 *
 * Rows are insert-only for the nexus_api role, and it can only fill the eight columns of
 * db/roles.sql (no `at`, no `id`). Details are cleaned by sanitizeDetails: no tokens, passwords or
 * secret-looking keys, at most 8 KB including the actor snapshot.
 */
@Injectable()
export class AuditWriter {
  private readonly logger = new Logger(AuditWriter.name);

  /** How many standalone writes failed since start (the log line has event=audit.write_failed). */
  writeFailures = 0;

  constructor(@Inject(DB) private readonly db: Database) {}

  /** `executor` is the transaction of the change; the row commits or rolls back with it. */
  async record(event: AuditEvent, context: AuditContext, executor: Database): Promise<void> {
    await this.insert(event, context, executor);
  }

  /** Sign-in only (see STANDALONE_ACTIONS). Never throws: a failed write is counted and logged as event=audit.write_failed. */
  async recordStandalone(event: AuditEvent, context: AuditContext): Promise<boolean> {
    try {
      if (!STANDALONE_ACTIONS.has(event.action)) {
        throw new Error(`${event.action} must be recorded inside the transaction of its change`);
      }
      await this.insert(event, context, this.db);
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

  private async insert(
    event: AuditEvent,
    context: AuditContext,
    executor: Database,
  ): Promise<void> {
    // Checked at run time too: types do not stop a cast or a plain JS caller.
    if (!(AUDIT_ACTIONS as readonly string[]).includes(event.action)) {
      throw new Error(`Unknown audit action: ${String(event.action).slice(0, 100)}`);
    }
    await executor
      .insertInto('audit.log')
      .values({
        user_id: context.actor?.userId ?? null,
        action: event.action,
        target_type: boundedText(event.target.type, 100),
        target_id: boundedText(event.target.id, 200),
        details: this.detailsOf(event, context),
        ip: context.ip ?? null,
        user_agent: boundedText(context.userAgent, 512),
        correlation_id: boundedText(context.requestId, 100),
      })
      .execute();
  }

  /**
   * The stored details: the event's own, plus a snapshot of who did it (the user row can change its
   * name later; the audit row must keep what was true then) and the caller's own correlation id.
   * The size bound is measured with those included.
   */
  private detailsOf(event: AuditEvent, context: AuditContext): JsonObject | null {
    let details: Record<string, unknown> = { ...event.details };
    if (event.action === 'settings.changed' && isSecretKey(event.details.key)) {
      details = { ...details, before: REDACTED, after: REDACTED };
    }
    if (context.clientCorrelationId) details['clientCorrelationId'] = context.clientCorrelationId;
    let actor: JsonObject | undefined;
    if (context.actor) {
      actor = Object.create(null) as JsonObject;
      if (context.actor.oid) actor['oid'] = context.actor.oid;
      const name = boundedText(context.actor.displayName, 200);
      if (name) actor['displayName'] = name;
    }
    return sanitizeDetails(details, {
      identifying: [...IDENTIFYING_KEYS, 'clientCorrelationId'],
      ...(actor ? { actor } : {}),
    }).value;
  }
}
