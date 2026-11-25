import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import type { AuditItem } from '@nexus/shared';
import { sql } from 'kysely';
import { DB } from '../../common/db/database.module.js';
import { escapeLike } from '../projects/projects.repository.js';

export const AUDIT_REPOSITORY = Symbol('AUDIT_REPOSITORY');

export interface AuditFilters {
  /** Inclusive lower bound of `at`. */
  from: Date;
  /** Exclusive upper bound of `at`. */
  to: Date;
  actor?: string | undefined;
  /** An exact action, or a prefix when it ends with `*`. */
  action?: string | undefined;
  targetType?: string | undefined;
  targetId?: string | undefined;
}

export interface AuditKeyset {
  /** `at` of the last row of the previous page, microsecond precision, UTC (`...SS.ffffffZ`). */
  at: string;
  /** audit.log.id of that row, digits only. */
  id: string;
}

export interface AuditPageResult {
  items: AuditItem[];
  next: AuditKeyset | null;
}

/**
 * Reads of audit.log. The audit log is admin-wide and has no project column, so there is no
 * withProjectScope here: access is the audit.read permission alone (docs/08 section 3; only the
 * admin role has it). Every query has a time filter, so only the monthly partitions in range are read.
 */
export interface AuditRepository {
  list(filters: AuditFilters, limit: number, after: AuditKeyset | null): Promise<AuditPageResult>;
}

const MAX_TEXT = 600;
const clip = (value: string | null): string | null =>
  value === null ? null : value.slice(0, MAX_TEXT);

@Injectable()
export class PostgresAuditRepository implements AuditRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  async list(
    filters: AuditFilters,
    limit: number,
    after: AuditKeyset | null,
  ): Promise<AuditPageResult> {
    // The list is a read for an admin screen: it must never hold a connection for long.
    const rows = await this.db.transaction().execute(async (trx) => {
      await sql`SET LOCAL statement_timeout = '5s'`.execute(trx);
      let query = trx
        .selectFrom('audit.log as l')
        .leftJoin('access.app_user as u', 'u.id', 'l.user_id')
        .where('l.at', '>=', filters.from)
        .where('l.at', '<', filters.to);
      if (filters.actor) query = query.where('l.user_id', '=', filters.actor);
      if (filters.action !== undefined) {
        if (filters.action.endsWith('*')) {
          const prefix = `${escapeLike(filters.action.slice(0, -1))}%`;
          query = query.where(sql<boolean>`l.action LIKE ${prefix} ESCAPE '\\'`);
        } else {
          query = query.where('l.action', '=', filters.action);
        }
      }
      if (filters.targetType) query = query.where('l.target_type', '=', filters.targetType);
      if (filters.targetId) query = query.where('l.target_id', '=', filters.targetId);
      if (after) {
        query = query.where(
          sql<boolean>`(l.at, l.id) < (${after.at}::timestamptz, ${after.id}::bigint)`,
        );
      }

      return query
        .select([
          sql<string>`l.id::text`.as('id'),
          sql<string>`to_char(l.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('at'),
          'l.user_id',
          'u.display_name',
          'u.email',
          'l.action',
          'l.target_type',
          'l.target_id',
          'l.details',
          sql<string | null>`host(l.ip)`.as('ip'),
          'l.user_agent',
          'l.correlation_id',
        ])
        .orderBy('l.at', 'desc')
        .orderBy('l.id', 'desc')
        .limit(limit + 1)
        .execute();
    });

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        at: r.at,
        actor: r.user_id
          ? { userId: r.user_id, displayName: clip(r.display_name), email: clip(r.email) }
          : null,
        action: r.action.slice(0, 200),
        targetType: clip(r.target_type),
        targetId: clip(r.target_id),
        details:
          r.details === null
            ? null
            : typeof r.details === 'object' && !Array.isArray(r.details)
              ? r.details
              : { value: r.details },
        ip: clip(r.ip),
        userAgent: clip(r.user_agent),
        requestId: clip(r.correlation_id),
      })),
      next: rows.length > limit && last ? { at: last.at, id: last.id } : null,
    };
  }
}
