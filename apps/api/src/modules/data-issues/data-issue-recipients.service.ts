import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  DATA_ISSUE_LIST_DEFAULT_RANGE_DAYS,
  DATA_ISSUE_UNREAD_COUNT_CAP,
  dataIssueStatusChangedAuditDetailsSchema,
  dataIssueTextLength,
  type DataIssueItem,
  type DataIssueListQuery,
  type DataIssuePage,
  type DataIssueUnreadCount,
  type MarkDataIssuesReadBody,
  type MarkDataIssuesReadResponse,
  type UpdateDataIssueBody,
} from '@nexus/shared';
import { z } from 'zod';
import type { AuditContext } from '../../common/audit/audit-context.js';
import { AuditWriter } from '../../common/audit/audit-writer.js';
import type { AuthPrincipal } from '../../common/auth/request.js';
import { adminWrite, BUSY_DETAIL } from '../../common/db/admin-write.js';
import { DB } from '../../common/db/database.module.js';
import { invalidCursor } from '../../common/http/field-error.js';
import { conflict } from '../../common/http/problem-code.js';
import { decodeCursor, encodeCursor, filterHash, resolveWindow } from './data-issue-paging.js';
import {
  DataIssueRecipientsRepository,
  type RecipientRow,
} from './data-issue-recipients.repository.js';
import { DataIssuesRepository, loadDataIssueSettings } from './data-issues.repository.js';
import { NOT_FOUND_TEXT, toMyItem } from './data-issues.service.js';

const MAX_TEXT = 500;
const uuidSchema = z.uuid();

/** One stored row as a recipient's item: as stored, with the reporter, the resolver and the caller's read state. */
export function toRecipientItem(r: RecipientRow): DataIssueItem {
  const person = (id: string, name: string | null) => ({
    id,
    displayName: name === null ? null : name.slice(0, MAX_TEXT),
  });
  return {
    ...toMyItem(r),
    asset:
      r.asset_id !== null && r.asset_name !== null
        ? {
            id: r.asset_id,
            name: r.asset_name.slice(0, MAX_TEXT),
            externalId: (r.asset_external_id ?? '').slice(0, 200),
          }
        : null,
    reporter: person(r.reporter_id, r.reporter_name),
    resolvedBy: r.resolved_by === null ? null : person(r.resolved_by, r.resolver_name),
    read: r.read === true,
  };
}

/** The CHECK that compares the trigger's `resolved_at = now()` (the transaction start) with `reported_at`. */
const RESOLVED_AFTER_REPORT_CHECK = 'data_issue_resolved_after_report_chk';

/**
 * A resolve whose transaction started before the report's own `reported_at` (a report committed between this
 * transaction's BEGIN and its UPDATE) breaks the CHECK; nothing changed and a retry passes, so it is the same
 * 409 `data_busy` as a busy row, never a 500.
 */
function resolvedTooEarly(error: unknown): boolean {
  const e = error as { code?: unknown; constraint?: unknown } | null;
  return e?.code === '23514' && e.constraint === RESOLVED_AFTER_REPORT_CHECK;
}

/**
 * Data issue reports, the recipients' side (DI-04; ADR 0016, Q64): the list, the unread count, mark read, and
 * resolve or reopen. Reads and writes Nexus's database only; no DATOMS call, and a report changes no data. Scope is
 * the one rule of data-issue-scope.ts: the report's stored project in the caller's scope and not retired (an
 * all-projects admin also sees retired ones). Unknown, out-of-scope, retired: the one "Not found." 404.
 */
@Injectable()
export class DataIssueRecipientsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(DataIssueRecipientsRepository) private readonly repo: DataIssueRecipientsRepository,
    @Inject(DataIssuesRepository) private readonly reports: DataIssuesRepository,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  /** A `projectId` filter: visible (in scope, not retired unless all-projects admin), else the one 404. */
  private async requireProject(auth: AuthPrincipal, projectId: string): Promise<string> {
    const id = projectId.toLowerCase();
    if (!(await this.reports.projectReportable(this.db, auth.access, id))) {
      throw new NotFoundException(NOT_FOUND_TEXT);
    }
    return id;
  }

  /** `GET /data-issues`: the caller's visible reports, newest first. */
  async list(auth: AuthPrincipal, query: DataIssueListQuery): Promise<DataIssuePage> {
    const projectId =
      query.projectId !== undefined ? await this.requireProject(auth, query.projectId) : undefined;
    const assetId = query.assetId?.toLowerCase();
    const unread = query.unread === 'true';
    const decoded = query.cursor !== undefined ? decodeCursor(query.cursor, unread ? 1 : 0) : null;
    const unreadWindowDays = unread
      ? (await loadDataIssueSettings(this.db)).unreadWindowDays
      : undefined;
    // Unread without `from`: the window of the unread count, so the two hold the same set (Q121). At most 365 days,
    // so always inside the longest range. A cursor keeps the window of its first page.
    const window = await resolveWindow(
      query,
      decoded,
      unreadWindowDays ?? DATA_ISSUE_LIST_DEFAULT_RANGE_DAYS,
      () => this.reports.databaseNow(),
    );
    const filters = [
      'recipients',
      projectId ?? null,
      assetId ?? null,
      query.status,
      unread,
      window.from,
      window.to,
    ];
    // The default `from` of the unread list comes from the database clock rounded UP to a millisecond, so it can lie up
    // to 1 ms after the exact unread limit, and the count would hold a report the list misses (QA B1). Only then the
    // read starts 1 ms earlier; the exact limit in SQL (`unreadFor`) still decides. Whether `from` was the default is
    // known on the first page only, so the cursor's hash carries it: a later page may name the window itself.
    const defaultHash = unread ? filterHash([...filters, 'default from']) : undefined;
    const defaultFrom =
      decoded !== null ? decoded.h === defaultHash : unread && query.from === undefined;
    const hash = defaultFrom && defaultHash !== undefined ? defaultHash : filterHash(filters);
    if (decoded !== null && decoded.h !== hash) {
      throw invalidCursor();
    }
    const limit = query.limit;
    const rows = await this.repo.list(auth.access, auth.userId, {
      projectId,
      assetId,
      status: query.status,
      unreadWindowDays,
      from: defaultFrom ? new Date(Date.parse(window.from) - 1).toISOString() : window.from,
      to: window.to,
      before: decoded ? { at: decoded.a, id: decoded.i } : undefined,
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toRecipientItem),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ a: last.reported_at, i: last.id, f: window.from, t: window.to, h: hash })
          : null,
      window,
    };
  }

  /** `GET /data-issues/unread-count`: open, recent, not own, not read; capped at 100 with `capped`; `windowDays` is its window. */
  async unreadCount(
    auth: AuthPrincipal,
    projectId: string | undefined,
  ): Promise<DataIssueUnreadCount> {
    const project =
      projectId !== undefined ? await this.requireProject(auth, projectId) : undefined;
    const settings = await loadDataIssueSettings(this.db);
    const count = await this.repo.unreadCount(auth.access, auth.userId, {
      projectId: project,
      windowDays: settings.unreadWindowDays,
    });
    return {
      count: Math.min(count, DATA_ISSUE_UNREAD_COUNT_CAP),
      capped: count >= DATA_ISSUE_UNREAD_COUNT_CAP,
      windowDays: settings.unreadWindowDays,
    };
  }

  /**
   * `POST /data-issues/read`: `ids` (invisible ones ignored silently) or `all` (open, unread, in the unread window,
   * at most 1,000 per call). Rows go in id order, so overlapping calls cannot deadlock. Not audited (user read state).
   */
  async markRead(
    auth: AuthPrincipal,
    body: MarkDataIssuesReadBody,
  ): Promise<MarkDataIssuesReadResponse> {
    if (body.ids !== undefined) {
      const ids = [...new Set(body.ids.map((i) => i.toLowerCase()))].sort();
      const marked = await adminWrite(this.repo.markIds(auth.access, auth.userId, ids));
      return { marked, more: false };
    }
    const project =
      body.projectId !== undefined ? await this.requireProject(auth, body.projectId) : undefined;
    const settings = await loadDataIssueSettings(this.db);
    return adminWrite(
      this.repo.markAll(auth.access, auth.userId, {
        projectId: project,
        windowDays: settings.unreadWindowDays,
      }),
    );
  }

  /**
   * `PATCH /data-issues/{id}`: resolve (with an optional cleaned note) or reopen. One short transaction: the
   * compare-and-set UPDATE first (nothing slow before it), then, only when it changed the row, the caller's read row
   * (Q210: who changes the status has read the report) and the audit row `data_issue.status_changed` (strict details:
   * ids, statuses and the note's length, never the note), then the item.
   * `resolved_by` is the caller from the token; the body is strict, so `resolvedBy` or any other key is 422.
   * The same status (also a racing resolver that lost) is a 200 no-op with no read or audit row. Busy is 409 `data_busy`.
   */
  async update(
    auth: AuthPrincipal,
    rawId: string,
    body: UpdateDataIssueBody,
    context: AuditContext,
  ): Promise<DataIssueItem> {
    if (!uuidSchema.safeParse(rawId).success) throw new NotFoundException(NOT_FOUND_TEXT);
    const id = rawId.toLowerCase();
    const note = body.status === 'resolved' ? (body.note ?? null) : null;
    try {
      return await adminWrite(
        this.db.transaction().execute(async (trx) => {
          const db = trx as Database;
          await this.repo.writeSettings(db);
          const changed = await this.repo.setStatus(
            db,
            auth.access,
            id,
            body.status === 'resolved'
              ? { status: 'resolved', resolved_by: auth.userId, resolution_note: note }
              : { status: 'open' },
          );
          if (changed !== null) {
            await this.repo.markChangedRead(db, auth.access, auth.userId, changed.id);
            const details = dataIssueStatusChangedAuditDetailsSchema.parse({
              projectId: changed.project_id,
              before: body.status === 'resolved' ? 'open' : 'resolved',
              after: body.status,
              noteLength: note === null ? 0 : dataIssueTextLength(note),
            });
            await this.audit.record(
              {
                action: 'data_issue.status_changed',
                target: { type: 'data_issue', id: changed.id },
                details,
              },
              context,
              db,
            );
          }
          const row = await this.repo.item(db, auth.access, auth.userId, id);
          if (row === null) throw new NotFoundException(NOT_FOUND_TEXT);
          return toRecipientItem(row);
        }),
      );
    } catch (error) {
      if (resolvedTooEarly(error)) throw conflict('data_busy', BUSY_DETAIL);
      throw error;
    }
  }
}
