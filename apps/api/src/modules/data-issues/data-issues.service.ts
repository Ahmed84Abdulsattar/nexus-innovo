import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  DATA_ISSUE_MAX_RANGE_DAYS,
  DATA_ISSUE_MINE_DEFAULT_RANGE_DAYS,
  HISTORY_MAX_TIME,
  HISTORY_MIN_TIME,
  dataIssueReportedAuditDetailsSchema,
  dataIssueStatusSchema,
  isLocationKey,
  isLocationShown,
  type CreateDataIssueBody,
  type CreateDataIssueResponse,
  type MyDataIssueItem,
  type MyDataIssuePage,
  type MyDataIssuesQuery,
} from '@nexus/shared';
import { ZodValidationException } from 'nestjs-zod';
import { z } from 'zod';
import type { AuditContext } from '../../common/audit/audit-context.js';
import { AuditWriter } from '../../common/audit/audit-writer.js';
import type { AuthPrincipal } from '../../common/auth/request.js';
import { adminWrite } from '../../common/db/admin-write.js';
import { DB } from '../../common/db/database.module.js';
import { TooManyRequestsException } from '../../common/rate-limit/rate-limit.js';
import { loadLiveSettings } from '../project-summary/live-settings.js';
import {
  DataIssuesRepository,
  loadDataIssueSettings,
  type MyReportRow,
  type StoredReport,
} from './data-issues.repository.js';

const DAY_MS = 86_400_000;
const MAX_TEXT = 500;

/** The one text of every parameter refusal: an unknown, hidden or withheld position key look the same. */
export const PARAMETER_NOT_AVAILABLE = 'Parameter not available for this asset.';

/** The 429 text (the `code` is what clients test). */
export const RATE_LIMITED_MESSAGE =
  'You have sent many data issue reports recently. Try again later.';

/**
 * 422 for a parameter the asset does not report, a hidden one, or a position key of an asset whose location is not
 * shown (Q55, Q71). One fixed body for all three (plan DI-03 step 3): the field error names `parameterKey` only.
 */
function parameterNotAvailable(): ZodValidationException {
  return new ZodValidationException(
    new z.ZodError([
      {
        code: 'custom',
        path: ['parameterKey'],
        message: PARAMETER_NOT_AVAILABLE,
        input: undefined,
      },
    ]),
  );
}

/** UTC with microseconds, as the repository writes it. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const cursorSchema = z.strictObject({
  /** reported_at of the last item of the previous page. */
  a: z.string().regex(TIMESTAMP),
  /** id of that item. */
  i: z.uuid(),
  /** The window the first page resolved, so a default window does not slide between pages. */
  f: z.iso.datetime(),
  t: z.iso.datetime(),
  /** The window the cursor belongs to (a hash); another window is 422. */
  h: z.string().regex(/^[0-9a-f]{16}$/),
});
type Cursor = z.infer<typeof cursorSchema>;

const INVALID_CURSOR = 'Invalid cursor.';

function decodeCursor(cursor: string): Cursor {
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    const instant = new Date(parsed.a);
    if (
      Number.isFinite(instant.getTime()) &&
      instant.toISOString().slice(0, 19) === parsed.a.slice(0, 19)
    ) {
      return parsed;
    }
  } catch {
    // falls through to the same error
  }
  throw new UnprocessableEntityException(INVALID_CURSOR);
}

const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');

const windowHash = (parts: unknown[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

const isoOrNull = (d: Date | null): string | null => (d === null ? null : d.toISOString());
const clip = (v: string | null): string | null => (v === null ? null : v.slice(0, MAX_TEXT));

/** One stored row as a `mine` item: as stored; the resolver is never returned to the reporter. */
export function toMyItem(r: MyReportRow): MyDataIssueItem {
  return {
    id: r.id,
    reportedAt: r.reported_at,
    project: { id: r.project_id, name: r.project_name.slice(0, MAX_TEXT) },
    asset:
      r.asset_id !== null && r.asset_name !== null
        ? { id: r.asset_id, name: r.asset_name.slice(0, MAX_TEXT) }
        : null,
    parameter:
      r.parameter_key !== null
        ? { key: r.parameter_key, displayName: clip(r.parameter_display_name) }
        : null,
    dataFrom: isoOrNull(r.data_from),
    dataTo: isoOrNull(r.data_to),
    context: r.context,
    description: r.description,
    status: dataIssueStatusSchema.parse(r.status),
    resolvedAt: isoOrNull(r.resolved_at),
    resolutionNote: r.resolution_note,
  };
}

/** What `create` did: stored a new report (201) or found the same one sent within 60 s (200). */
export interface CreateResult {
  created: boolean;
  report: CreateDataIssueResponse;
}

const toResponse = (r: StoredReport): CreateDataIssueResponse => ({
  id: r.id,
  reportedAt: r.reported_at,
  status: dataIssueStatusSchema.parse(r.status),
});

/**
 * Data issue reports, the reporter's side (DI-03; ADR 0016, Q64). Reads and writes Nexus's database only; no DATOMS
 * call, and nothing about the data changes. The description is user free text: stored cleaned (the DTO's
 * `dataIssueTextSchema`), never logged, never audited.
 */
@Injectable()
export class DataIssuesService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(DataIssuesRepository) private readonly repo: DataIssuesRepository,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  /**
   * `POST /data-issues` (plan DI-03), in one transaction: project, asset, parameter, then under the per-user
   * advisory lock the duplicate guard (Q111) and the per-user limits, then insert and audit. Every 404 has the one
   * "Not found." body, every parameter 422 the one fixed body. A failed audit write rolls the report back. A busy
   * database (including the 1 s lock_timeout of the per-user lock) is 409 `data_busy` (nothing stored), never a 500.
   */
  async create(
    auth: AuthPrincipal,
    body: CreateDataIssueBody,
    context: AuditContext,
  ): Promise<CreateResult> {
    const access = auth.access;
    const userId = auth.userId;
    const projectId = body.projectId.toLowerCase();
    const assetId = body.assetId?.toLowerCase() ?? null;
    const parameterKey = body.parameterKey ?? null;
    const dataFrom =
      body.dataFrom !== undefined ? new Date(Date.parse(body.dataFrom)).toISOString() : null;
    const dataTo =
      body.dataTo !== undefined ? new Date(Date.parse(body.dataTo)).toISOString() : null;

    return adminWrite(
      this.db.transaction().execute(async (trx) => {
        const db = trx as Database;
        // 1. The project: in scope and not retired (all-projects admin: retired too).
        if (!(await this.repo.projectReportable(db, access, projectId))) {
          throw new NotFoundException('Not found.');
        }
        // 2. The asset (Q110): no time, in this project now; a time, inside a period of this project (a past one
        // only for holders of telemetry.history). Never retired, never without a project.
        let assetTypeId: string | null = null;
        let seenSince: string | null = null;
        if (assetId !== null) {
          const range = dataFrom !== null ? { from: dataFrom, to: dataTo } : null;
          const asset = await this.repo.reportableAsset(
            db,
            access,
            projectId,
            assetId,
            range,
            access.permissions.has('telemetry.history'),
          );
          if (asset === null) throw new NotFoundException('Not found.');
          assetTypeId = asset.source_type_id;
          seenSince = asset.rule === 'period' ? asset.period_from : null;
        }
        // 3. The parameter: one the asset reports, not hidden (seen during the matched period when the asset is
        // reportable only through a past one); a position key only where positions are shown. The settings are read
        // for every request with a key, so the answer takes the same work whatever the key (security review I3).
        if (parameterKey !== null) {
          if (assetId === null) throw parameterNotAvailable(); // the DTO refuses this first
          const live = await loadLiveSettings(db);
          const reported = await this.repo.parameterReported(db, assetId, parameterKey, seenSince);
          const shown =
            !isLocationKey(parameterKey) ||
            isLocationShown(live.reviewedCategoryIds, live.withheldCategoryIds, assetTypeId);
          if (!reported || !shown) throw parameterNotAvailable();
        }
        // 4. Serialise this user's reports (lock_timeout 1 s, then 409 data_busy), so two requests at the limit
        // cannot both pass and a click storm stores one report.
        await this.repo.lockUser(db, userId);
        const report = {
          project_id: projectId,
          asset_id: assetId,
          parameter_key: parameterKey,
          data_from: dataFrom,
          data_to: dataTo,
          context: body.context,
          description: body.description,
          reported_by: userId,
        };
        // 5. The same report again within 60 s (a double click or a retry): the existing one, no second audit row.
        // Before the limits (Q111, Ahmed 2026-12-14), so a double click at the limit gets 200, not 429.
        const duplicate = await this.repo.recentDuplicate(db, access, report);
        if (duplicate !== null) return { created: false, report: toResponse(duplicate) };
        // 6. The per-user limits.
        const settings = await loadDataIssueSettings(db);
        const counts = await this.repo.recentCounts(db, userId);
        const waits: number[] = [];
        if (counts.hour >= settings.maxPerUserPerHour) {
          waits.push(
            await this.repo.secondsUntilUnder(
              db,
              userId,
              'hour',
              counts.hour,
              settings.maxPerUserPerHour,
            ),
          );
        }
        if (counts.day >= settings.maxPerUserPerDay) {
          waits.push(
            await this.repo.secondsUntilUnder(
              db,
              userId,
              'day',
              counts.day,
              settings.maxPerUserPerDay,
            ),
          );
        }
        if (waits.length > 0) {
          throw new TooManyRequestsException(Math.max(1, ...waits), {
            code: 'data_issue_rate_limited',
            message: RATE_LIMITED_MESSAGE,
          });
        }
        // 7. Insert, then the audit row in the same transaction (strict details: no free text can slip in).
        const stored = await this.repo.insert(db, report);
        const details = dataIssueReportedAuditDetailsSchema.parse({
          projectId,
          assetId,
          parameterKey,
          context: body.context,
        });
        await this.audit.record(
          { action: 'data_issue.reported', target: { type: 'data_issue', id: stored.id }, details },
          context,
          db,
        );
        return { created: true, report: toResponse(stored) };
      }),
    );
  }

  /** `GET /data-issues/mine`: the caller's own reports in projects they can still see, newest first. */
  async mine(auth: AuthPrincipal, query: MyDataIssuesQuery): Promise<MyDataIssuePage> {
    const decoded = query.cursor !== undefined ? decodeCursor(query.cursor) : null;
    // The default end is the database's clock (reported_at is too), never the API's (QA D1). A cursor pins it.
    const to =
      query.to !== undefined
        ? Date.parse(query.to)
        : decoded
          ? Date.parse(decoded.t)
          : (await this.repo.databaseNow()).getTime();
    const from =
      query.from !== undefined
        ? Date.parse(query.from)
        : decoded
          ? Date.parse(decoded.f)
          : to - DATA_ISSUE_MINE_DEFAULT_RANGE_DAYS * DAY_MS;
    if (!(from < to)) throw new UnprocessableEntityException('`from` must be before `to`.');
    if (to - from > DATA_ISSUE_MAX_RANGE_DAYS * DAY_MS) {
      throw new UnprocessableEntityException(
        `The time range is at most ${DATA_ISSUE_MAX_RANGE_DAYS} days.`,
      );
    }
    if (from < HISTORY_MIN_TIME || to > HISTORY_MAX_TIME) {
      throw new UnprocessableEntityException('Must be between 2000-01-01 and 2100-12-31.');
    }
    const fromIso = new Date(from).toISOString();
    const toIso = new Date(to).toISOString();
    const hash = windowHash(['mine', fromIso, toIso]);
    if (decoded !== null && decoded.h !== hash) {
      throw new UnprocessableEntityException(INVALID_CURSOR);
    }
    const limit = query.limit;
    const rows = await this.repo.mine(auth.access, auth.userId, {
      from: fromIso,
      to: toIso,
      before: decoded ? { at: decoded.a, id: decoded.i } : undefined,
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toMyItem),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ a: last.reported_at, i: last.id, f: fromIso, t: toIso, h: hash })
          : null,
      window: { from: fromIso, to: toIso },
    };
  }
}
