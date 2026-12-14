import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  EVENTS_DEFAULT_RANGE_DAYS,
  EVENTS_MAX_RANGE_DAYS,
  HISTORY_MAX_TIME,
  HISTORY_MIN_TIME,
  UNREAD_COUNT_CAP,
  eventLocationDecision,
  parseEventCategoryFilter,
  redactEventPositions,
  type AssetEventListQuery,
  type EventItem,
  type EventPage,
  type EventRuleParamItem,
  type MarkEventsReadBody,
  type MarkEventsReadResponse,
  type RedactableEvent,
  type UnreadCount,
} from '@nexus/shared';
import { z } from 'zod';
import type { AuthPrincipal } from '../../common/auth/request.js';
import { DB } from '../../common/db/database.module.js';
import { type LiveSettings, loadLiveSettings } from '../project-summary/live-settings.js';
import type { EventScopeFilters } from './event-scope.js';
import { loadEventsReadSettings } from './events-settings.js';
import { type EventPageRow, EventsRepository, type ParameterNameRow } from './events.repository.js';
import { ReadStateRepository } from './read-state.repository.js';

const DAY_MS = 86_400_000;
/** UTC with microseconds, as `utcText` writes it. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const cursorSchema = z.strictObject({
  /** occurred_at of the last item of the previous page. */
  a: z.string().regex(TIMESTAMP),
  /** id of that item. */
  i: z.uuid(),
  /** The window the first page resolved, so a default window does not slide between pages. */
  f: z.iso.datetime(),
  t: z.iso.datetime(),
  /** The filters the cursor belongs to (a hash); another filter set is 422. */
  h: z.string().regex(/^[0-9a-f]{16}$/),
});
type Cursor = z.infer<typeof cursorSchema>;

const INVALID_CURSOR = 'Invalid cursor.';

function decodeCursor(cursor: string): Cursor {
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    // `a` goes into a typed SQL comparison: it must be a real instant that reads back the same.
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

/** The filters a cursor is bound to. */
function filterHash(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

// ---- Mapping a stored event to the response (as stored; redaction at read) ----

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Text as stored, or null when absent, not text, or longer than the bound (never cut: "absent when too long"). */
const textOrNull = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.length <= max ? v : null;

/** A rule value or threshold: a number, a text of at most 256 characters or a boolean as reported; else null. */
const scalarOrNull = (v: unknown): number | string | boolean | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v;
  return textOrNull(v, 256);
};

/** `payload.redaction` written by the worker when it removed something before storing (ADR 0015 section 7). */
function redactedAtIngest(payload: Record<string, unknown>): boolean {
  if (!('redaction' in payload)) return false;
  const r = payload['redaction'];
  if (r === null || r === undefined) return false;
  // An unreadable record says "something was removed" (fail closed: the notice is shown).
  if (!isRecord(r)) return true;
  return Object.values(r).some((v) => v === true || (typeof v === 'number' && v > 0));
}

/**
 * Did the worker withhold this text field before storing (`payload.redaction.messageWithheld` / `ruleNameWithheld`,
 * the flags of `redactEventPositions`)? An unreadable record counts as withheld when the stored field is null.
 */
function withheldAtIngest(
  payload: Record<string, unknown>,
  key: 'messageWithheld' | 'ruleNameWithheld',
  storedIsNull: boolean,
): boolean {
  const r = payload['redaction'];
  if (r === null || r === undefined) return false;
  if (!isRecord(r)) return storedIsNull;
  return r[key] === true;
}

/** A timestamp from the payload (`recordedAt`), as UTC ISO; null when absent or not a time. */
function isoOrNull(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 40) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

interface RedactedRow {
  row: EventPageRow;
  params: { param: string; value: unknown; operator: unknown; threshold: unknown; unit: unknown }[];
  message: string | null;
  ruleName: string | null;
  positionWithheld: boolean;
  messageWithheld: boolean;
  ruleNameWithheld: boolean;
}

/**
 * Applies the location rule at read (ADR 0015 section 7, D21-03d security review M1): `redactEventPositions` with
 * the asset's CURRENT category and the current privacy settings, so an event stored while its category was shown is
 * hidden once the category is withheld. Site events have no category: `locationShown` is false (fail closed).
 */
export function redactRow(
  row: EventPageRow,
  privacy: Pick<LiveSettings, 'reviewedCategoryIds' | 'withheldCategoryIds'>,
): RedactedRow {
  const payload = isRecord(row.payload) ? row.payload : {};
  const rawParams = Array.isArray(payload['ruleParams'])
    ? (payload['ruleParams'] as unknown[])
    : [];
  const ruleName = typeof payload['ruleName'] === 'string' ? payload['ruleName'] : null;
  const decision = eventLocationDecision({
    assetId: row.asset_id,
    categoryId: row.asset_source_type_id,
    reviewed: privacy.reviewedCategoryIds,
    withheld: privacy.withheldCategoryIds,
  });
  const result = redactEventPositions(
    {
      // Elements that are not objects or have no text `param` count as position elements (removed, fail closed).
      // `operator` and `unit` are scrubbed like `value` and `threshold` (Q87; D21-04a security review M1).
      ruleParams: rawParams as RedactableEvent['ruleParams'],
      message: row.message,
      ruleName,
    },
    decision.locationShown,
    { categoryWithheld: decision.categoryWithheld },
  );
  const params: RedactedRow['params'] = [];
  for (const el of result.event.ruleParams as unknown[]) {
    // With the location shown nothing was filtered: keep only well-formed elements.
    if (!isRecord(el) || typeof el['param'] !== 'string' || el['param'].length > 200) continue;
    params.push({
      param: el['param'],
      value: el['value'],
      operator: el['operator'],
      threshold: el['threshold'],
      unit: el['unit'],
    });
  }
  return {
    row,
    params: params.slice(0, 100),
    message: result.event.message,
    ruleName: result.event.ruleName ?? null,
    positionWithheld:
      redactedAtIngest(payload) ||
      result.positionParamsRemoved > 0 ||
      result.positionValuesRemoved > 0 ||
      result.messageWithheld ||
      result.ruleNameWithheld,
    // For a withheld category both flags are always true, so they never tell whether DATOMS sent any text.
    messageWithheld:
      decision.categoryWithheld ||
      result.messageWithheld ||
      (row.message === null && withheldAtIngest(payload, 'messageWithheld', true)),
    ruleNameWithheld:
      decision.categoryWithheld ||
      result.ruleNameWithheld ||
      (ruleName === null && withheldAtIngest(payload, 'ruleNameWithheld', true)),
  };
}

/** Name lookup key of a parameter for a source type (ADR 0011). */
const nameKey = (system: string, typeName: string | null, key: string): string =>
  JSON.stringify([system, typeName, key]);

/** The response item of a redacted row. `names` are the dictionary names by `nameKey`. */
export function toEventItem(r: RedactedRow, names: ReadonlyMap<string, string | null>): EventItem {
  const { row } = r;
  const payload = isRecord(row.payload) ? row.payload : {};
  const ruleParams: EventRuleParamItem[] = r.params.map((p) => ({
    param: p.param,
    displayName:
      row.asset_source_system === null
        ? null
        : textOrNull(
            names.get(nameKey(row.asset_source_system, row.asset_source_type_name, p.param)) ??
              null,
            500,
          ),
    value: scalarOrNull(p.value),
    operator: textOrNull(p.operator, 16),
    threshold: scalarOrNull(p.threshold),
    unit: textOrNull(p.unit, 32),
  }));
  return {
    id: row.id,
    externalId: row.external_id.slice(0, 200),
    sourceSystem: row.source_system.slice(0, 100),
    occurredAt: row.occurred_at,
    recordedAt: isoOrNull(payload['recordedAt']),
    receivedAt: row.received_at,
    category: textOrNull(row.category, 64),
    triggerType: textOrNull(row.source_state, 64),
    entityType: textOrNull(payload['entityType'], 32),
    asset:
      row.asset_id !== null && row.asset_name !== null
        ? {
            id: row.asset_id,
            name: row.asset_name.slice(0, 500),
            externalId: (row.asset_external_id ?? '').slice(0, 200),
          }
        : null,
    project:
      row.scope_project_id !== null && row.project_name !== null
        ? { id: row.scope_project_id, name: row.project_name.slice(0, 500) }
        : null,
    ruleTemplateName: textOrNull(r.ruleName, 512),
    message: textOrNull(r.message, 4096),
    ruleParams,
    positionWithheld: r.positionWithheld,
    messageWithheld: r.messageWithheld,
    ruleNameWithheld: r.ruleNameWithheld,
    read: row.read === true,
  };
}

export interface ListRoute {
  /** Set by `GET /assets/{assetId}/events` (already a lower-case UUID). */
  assetId?: string;
}

/**
 * DATOMS events for the Notifications screens (ADR 0015; D21-04a, D21-04b). Reads Nexus's database only; the
 * number of users never changes DATOMS call volume (hard rule 4).
 */
@Injectable()
export class EventsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(EventsRepository) private readonly events: EventsRepository,
    @Inject(ReadStateRepository) private readonly readState: ReadStateRepository,
  ) {}

  /** 404 with one body for an unknown, out-of-scope or (except for an all-projects admin) retired project. */
  private async requireProject(auth: AuthPrincipal, projectId: string): Promise<string> {
    const id = projectId.toLowerCase();
    if (!(await this.events.projectVisible(auth.access, id))) {
      throw new NotFoundException('Project not found.');
    }
    return id;
  }

  /** 404 with one body for an unknown or invisible asset (the `/assets/{id}/trend` rule). */
  async requireAsset(auth: AuthPrincipal, assetId: string): Promise<string> {
    const id = assetId.toLowerCase();
    if (!(await this.events.assetVisible(auth.access, id))) {
      throw new NotFoundException('Asset not found.');
    }
    return id;
  }

  async list(
    auth: AuthPrincipal,
    route: ListRoute,
    query: AssetEventListQuery & { projectId?: string | undefined; assetId?: string | undefined },
  ): Promise<EventPage> {
    const projectId =
      query.projectId !== undefined ? await this.requireProject(auth, query.projectId) : undefined;
    const assetId =
      route.assetId ??
      (query.assetId !== undefined ? await this.requireAsset(auth, query.assetId) : undefined);
    const categories =
      query.category !== undefined ? (parseEventCategoryFilter(query.category) ?? []) : undefined;
    const unread = query.unread === 'true';

    const decoded = query.cursor !== undefined ? decodeCursor(query.cursor) : null;
    const now = Date.now();
    const to =
      query.to !== undefined ? Date.parse(query.to) : decoded ? Date.parse(decoded.t) : now;
    const from =
      query.from !== undefined
        ? Date.parse(query.from)
        : decoded
          ? Date.parse(decoded.f)
          : to - EVENTS_DEFAULT_RANGE_DAYS * DAY_MS;
    if (!(from < to)) throw new UnprocessableEntityException('`from` must be before `to`.');
    if (to - from > EVENTS_MAX_RANGE_DAYS * DAY_MS) {
      throw new UnprocessableEntityException(
        `The time range is at most ${EVENTS_MAX_RANGE_DAYS} days.`,
      );
    }
    if (from < HISTORY_MIN_TIME || to > HISTORY_MAX_TIME) {
      throw new UnprocessableEntityException('Must be between 2000-01-01 and 2100-12-31.');
    }
    const fromIso = new Date(from).toISOString();
    const toIso = new Date(to).toISOString();
    const hash = filterHash([
      route.assetId !== undefined ? 'asset' : 'all',
      projectId ?? null,
      assetId ?? null,
      categories ?? null,
      unread,
      fromIso,
      toIso,
    ]);
    if (decoded !== null && decoded.h !== hash) {
      throw new UnprocessableEntityException(INVALID_CURSOR);
    }

    const globalReadBefore = await this.events.globalReadBefore(auth.userId);
    let lower = fromIso;
    let projectFloor: string | null = null;
    if (unread) {
      const settings = await loadEventsReadSettings(this.db);
      lower = new Date(Math.max(from, now - settings.unreadWindowDays * DAY_MS)).toISOString();
      projectFloor = await this.events.projectMarkerFloor(auth.access, auth.userId, projectId);
    }
    const filters: EventScopeFilters = {
      from: lower,
      to: toIso,
      projectId,
      assetId,
      categories,
      unreadFor: unread ? { userId: auth.userId, globalReadBefore, projectFloor } : undefined,
      before: decoded ? { at: decoded.a, id: decoded.i } : undefined,
    };
    const limit = query.limit;
    // An empty unread window reads no rows, but still answers `asOf`.
    const { rows, asOf } = await this.events.page(
      auth.access,
      auth.userId,
      filters,
      lower < toIso ? limit + 1 : 0,
      globalReadBefore,
    );
    const page = rows.slice(0, limit);
    const items = await this.toItems(page);
    const last = page[page.length - 1];
    return {
      items,
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ a: last.occurred_at, i: last.id, f: fromIso, t: toIso, h: hash })
          : null,
      window: { from: fromIso, to: toIso },
      asOf,
    };
  }

  private async toItems(rows: EventPageRow[]): Promise<EventItem[]> {
    if (rows.length === 0) return [];
    const privacy = await loadLiveSettings(this.db);
    const redacted = rows.map((r) => redactRow(r, privacy));
    const systems = new Set<string>();
    const keys = new Set<string>();
    for (const r of redacted) {
      if (r.row.asset_source_system === null) continue;
      systems.add(r.row.asset_source_system);
      for (const p of r.params) keys.add(p.param);
    }
    const names = new Map<string, string | null>();
    const found: ParameterNameRow[] = await this.events.parameterNames([...systems], [...keys]);
    for (const n of found) {
      names.set(nameKey(n.source_system, n.source_type_name, n.key), n.display_name);
    }
    return redacted.map((r) => toEventItem(r, names));
  }

  /** The bell (D21-04b): unread visible events of the bell categories within the unread window, capped. */
  async unreadCount(auth: AuthPrincipal, projectId: string | undefined): Promise<UnreadCount> {
    const project =
      projectId !== undefined ? await this.requireProject(auth, projectId) : undefined;
    const settings = await loadEventsReadSettings(this.db);
    const globalReadBefore = await this.events.globalReadBefore(auth.userId);
    const projectFloor = await this.events.projectMarkerFloor(auth.access, auth.userId, project);
    const count = await this.readState.unreadCount(auth.access, auth.userId, {
      from: new Date(Date.now() - settings.unreadWindowDays * DAY_MS).toISOString(),
      projectId: project,
      categories: settings.bellCategories,
      globalReadBefore,
      projectFloor,
    });
    // windowDays is the window this count used (Q113), so the web's link and "Mark all read" match the badge.
    return {
      count: Math.min(count, UNREAD_COUNT_CAP),
      capped: count >= UNREAD_COUNT_CAP,
      windowDays: settings.unreadWindowDays,
    };
  }

  /** `POST /events/read` (D21-04b). */
  async markRead(auth: AuthPrincipal, body: MarkEventsReadBody): Promise<MarkEventsReadResponse> {
    if (body.items !== undefined) {
      const globalReadBefore = await this.events.globalReadBefore(auth.userId);
      const marked = await this.readState.markItems(
        auth.access,
        auth.userId,
        body.items.map((i) => ({ eventId: i.eventId.toLowerCase(), occurredAt: i.occurredAt })),
        globalReadBefore,
      );
      return { marked };
    }
    const project =
      body.projectId !== undefined ? await this.requireProject(auth, body.projectId) : null;
    const readBefore = await this.readState.markAll(auth.userId, project, body.before ?? null);
    return { readBefore };
  }
}
