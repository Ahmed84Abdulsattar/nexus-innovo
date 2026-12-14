import { createHash } from 'node:crypto';
import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { conflict } from '../../common/http/problem-code.js';
import type {
  AdminProject,
  AdminProjectCreate,
  AdminProjectListItem,
  AdminProjectListQuery,
  AdminProjectUpdate,
  FieldOrigin,
  GeoJsonPolygon,
} from '@nexus/shared';
import { FIELD_ORIGINS } from '@nexus/shared';
import { sql } from 'kysely';
import type { AuditContext } from '../../common/audit/audit-context.js';
import type { JsonObject, JsonValue } from '../../common/audit/sanitize.js';
import { AuditWriter } from '../../common/audit/audit-writer.js';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { AccessChangedBus } from '../admin-access/access-changed.js';
import { decodeCursor, encodeCursor, isoTs, isUuid } from '../admin-access/support.js';
import { escapeLike } from '../projects/projects.repository.js';
import { sourcesOfProject } from './admin-project-sources.repository.js';
import { adminWrite } from '../../common/db/admin-write.js';
import {
  assertCodeFree,
  assertDistrictExists,
  assertNameFree,
  assertNotRetired,
  assertTimeZoneKnown,
  knownTimeZones,
  lockProject,
  lockProjectIdentity,
  NEEDS_ALL_PROJECTS,
  round6,
} from './support.js';

/** Longest text a response field takes (the schema bound), so one over-long stored value cannot fail a whole list. */
const clip = (value: string | null): string | null => (value === null ? null : value.slice(0, 600));

/**
 * A stored field owner (`location_origin`, `type_origin`). The CHECK constraints allow only these two values; anything
 * else is a broken database and fails loudly rather than being reported or audited as something it is not.
 */
function fieldOrigin(value: string): FieldOrigin {
  const found = FIELD_ORIGINS.find((o) => o === value);
  if (found === undefined) throw new Error('Unexpected field owner value in core.project.');
  return found;
}

/** The core.project columns in the order the select builds them. */
function projectQuery(db: Database) {
  return db
    .selectFrom('core.project as p')
    .leftJoin('core.district as d', 'd.id', 'p.district_id')
    .select([
      'p.id',
      'p.name',
      'p.code',
      'p.state',
      'p.state_origin',
      'p.project_type',
      'p.district_id',
      'd.name as district_name',
      'd.emirate',
      'p.address',
      'p.timezone',
      'p.client_name',
      'p.consultant_name',
      'p.manager_name',
      sql<number | null>`p.latitude::float8`.as('latitude'),
      sql<number | null>`p.longitude::float8`.as('longitude'),
      'p.location_origin',
      'p.type_origin',
      sql<boolean>`(p.boundary IS NOT NULL)`.as('has_boundary'),
      isoTs('p.retired_at').as('retired_at'),
      isoTs('p.created_at').as('created_at'),
      // Microsecond text: the keyset of other lists and what a client compares.
      isoTs('p.updated_at').as('updated_at'),
      sql<number>`(SELECT count(*)::int FROM core.project_source s
                    WHERE s.project_id = p.id AND s.unlinked_at IS NULL)`.as('active_source_count'),
      sql<number>`(SELECT count(*)::int FROM core.asset a
                    WHERE a.project_id = p.id AND a.retired_at IS NULL)`.as('asset_count'),
    ]);
}

type ProjectRow = Awaited<ReturnType<ReturnType<typeof projectQuery>['executeTakeFirstOrThrow']>>;

/** The ISO text the isoTs helper makes is accepted by z.iso.datetime(): it has the `Z` and microseconds. */
function toListItem(row: ProjectRow): AdminProjectListItem {
  const state = row.state as AdminProjectListItem['state'];
  return {
    id: row.id,
    name: row.name.slice(0, 600),
    code: clip(row.code),
    state,
    stateOrigin: row.state_origin as AdminProjectListItem['stateOrigin'],
    type: clip(row.project_type),
    districtId: row.district_id,
    district: clip(row.district_name),
    emirate: clip(row.emirate),
    address: clip(row.address),
    latitude: row.latitude,
    longitude: row.longitude,
    locationOrigin: fieldOrigin(row.location_origin),
    typeOrigin: fieldOrigin(row.type_origin),
    hasBoundary: row.has_boundary,
    timezone: row.timezone,
    clientName: clip(row.client_name),
    consultantName: clip(row.consultant_name),
    managerName: clip(row.manager_name),
    retiredAt: row.retired_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    activeSourceCount: row.active_source_count,
    assetCount: row.asset_count,
    awaitingSource: row.active_source_count === 0,
  };
}

/** Request field -> core.project column. `state` also sets state_origin (handled where it is used). */
const COLUMN_OF = {
  name: 'name',
  code: 'code',
  state: 'state',
  type: 'project_type',
  districtId: 'district_id',
  address: 'address',
  latitude: 'latitude',
  longitude: 'longitude',
  boundary: 'boundary',
  timezone: 'timezone',
  clientName: 'client_name',
  consultantName: 'consultant_name',
  managerName: 'manager_name',
} as const;
type Field = keyof typeof COLUMN_OF;
const FIELDS = Object.keys(COLUMN_OF) as Field[];

/** Audit key of a field. A bare `code` key is redacted by the audit writer (it looks like an auth code). */
const AUDIT_KEY: Record<Field, string> = {
  name: 'name',
  code: 'projectCode',
  state: 'state',
  type: 'projectType',
  districtId: 'districtId',
  address: 'address',
  latitude: 'latitude',
  longitude: 'longitude',
  boundary: 'boundary',
  timezone: 'timezone',
  clientName: 'clientName',
  consultantName: 'consultantName',
  managerName: 'managerName',
};

type Values = Record<Field, string | number | GeoJsonPolygon | null>;

/** What the audit row keeps of a value: the polygon is summarised (it can be 2,000 positions). */
function auditValue(field: Field, value: Values[Field]): JsonValue {
  if (field === 'boundary') {
    const polygon = value as GeoJsonPolygon | null;
    if (polygon === null) return null;
    // The shape is fixed (type, coordinates), so the JSON text is canonical: the hash shows that two edits differ.
    const hash = createHash('sha256')
      .update(JSON.stringify({ type: polygon.type, coordinates: polygon.coordinates }))
      .digest('hex');
    return `Polygon, ${polygon.coordinates.reduce((n, ring) => n + ring.length, 0)} positions, sha256 ${hash}`;
  }
  return value as JsonValue;
}

/** Two values as the database would hold them (coordinates rounded to 6 places, the polygon by its JSON). */
function same(field: Field, a: Values[Field], b: Values[Field]): boolean {
  if (field === 'latitude' || field === 'longitude')
    return round6(a as number | null) === round6(b as number | null);
  if (field === 'boundary') return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

@Injectable()
export class AdminProjectsRepository {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditWriter,
    private readonly bus: AccessChangedBus,
  ) {}

  // ---- Reads (inside the caller's project scope) ----

  async list(
    access: AccessContext,
    query: AdminProjectListQuery,
  ): Promise<{ items: AdminProjectListItem[]; next: string | null }> {
    let qb = withProjectScope(projectQuery(this.db), access, 'p.id');
    if (query.status === 'active') qb = qb.where('p.retired_at', 'is', null);
    if (query.status === 'retired') qb = qb.where('p.retired_at', 'is not', null);
    if (query.state) qb = qb.where('p.state', '=', query.state);
    if (query.q) {
      const pattern = `%${escapeLike(query.q)}%`;
      qb = qb.where(
        sql<boolean>`(p.name ILIKE ${pattern} ESCAPE '\\' OR p.code ILIKE ${pattern} ESCAPE '\\')`,
      );
    }
    if (query.awaitingSource) {
      const hasLink = sql<boolean>`EXISTS (SELECT 1 FROM core.project_source s
                                            WHERE s.project_id = p.id AND s.unlinked_at IS NULL)`;
      qb = qb.where(query.awaitingSource === 'true' ? sql<boolean>`NOT ${hasLink}` : hasLink);
    }
    if (query.cursor) {
      const after = decodeCursor(query.cursor, { value: () => true, id: isUuid });
      qb = qb.where(sql<boolean>`(p.name, p.id) > (${after.value}::text, ${after.id}::uuid)`);
    }
    const rows = await qb
      .orderBy('p.name')
      .orderBy('p.id')
      .limit(query.limit + 1)
      .execute();
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toListItem),
      next: rows.length > query.limit && last ? encodeCursor(last.name, last.id) : null,
    };
  }

  /** null when the project does not exist (retired ones are returned) or is out of the caller's scope. */
  async find(access: AccessContext, projectId: string): Promise<AdminProject | null> {
    const row = await withProjectScope(projectQuery(this.db), access, 'p.id')
      .where('p.id', '=', projectId)
      .executeTakeFirst();
    if (!row) return null;
    return this.detail(this.db, row, access);
  }

  private async detail(
    executor: Database,
    row: ProjectRow,
    access: AccessContext | null,
  ): Promise<AdminProject> {
    const boundaryRow = await executor
      .selectFrom('core.project')
      .select('boundary')
      .where('id', '=', row.id)
      .executeTakeFirst();
    const { hasBoundary: _has, ...item } = toListItem(row);
    void _has;
    return {
      ...item,
      boundary: (boundaryRow?.boundary ?? null) as GeoJsonPolygon | null,
      sources: await sourcesOfProject(executor, row.id, access),
    };
  }

  /** Read-back of a row this transaction wrote (the caller's permission and scope were checked by the guards). */
  private async readBack(trx: Database, projectId: string): Promise<AdminProject> {
    const row = await projectQuery(trx).where('p.id', '=', projectId).executeTakeFirstOrThrow();
    return this.detail(trx, row, null);
  }

  // ---- Writes: each in one transaction with its audit row (a failed audit write rolls the change back) ----

  /** 409 on a duplicate name (active projects) or code; 422 for an unknown district or time zone. */
  async create(input: AdminProjectCreate, ctx: AuditContext): Promise<AdminProject> {
    // Read before the transaction: the zone scan never runs while the identity lock is held (QA note).
    const zones = input.timezone ? await knownTimeZones(this.db) : null;
    return adminWrite(
      this.db.transaction().execute(async (trx) => {
        await lockProjectIdentity(trx);
        if (input.districtId) await assertDistrictExists(trx, input.districtId);
        if (input.timezone && zones) assertTimeZoneKnown(zones, input.timezone);
        await assertNameFree(trx, input.name, null);
        if (input.code) await assertCodeFree(trx, input.code, null);

        const inserted = await trx
          .insertInto('core.project')
          .values({
            name: input.name,
            code: input.code ?? null,
            state: input.state ?? 'unknown',
            state_origin: 'admin',
            project_type: input.type ?? null,
            district_id: input.districtId ?? null,
            address: input.address ?? null,
            latitude: input.latitude ?? null,
            longitude: input.longitude ?? null,
            boundary: input.boundary ? JSON.stringify(input.boundary) : null,
            timezone: input.timezone ?? 'Asia/Dubai',
            client_name: input.clientName ?? null,
            consultant_name: input.consultantName ?? null,
            manager_name: input.managerName ?? null,
          })
          .returning('id')
          .executeTakeFirstOrThrow();

        const created = await this.readBack(trx, inserted.id);
        const after: JsonObject = {};
        for (const field of FIELDS) {
          after[AUDIT_KEY[field]] = auditValue(field, created[field] as Values[Field]);
        }
        after['stateOrigin'] = created.stateOrigin;
        after['locationOrigin'] = created.locationOrigin;
        after['typeOrigin'] = created.typeOrigin;
        await this.audit.record(
          {
            action: 'admin.project_changed',
            target: { type: 'project', id: inserted.id },
            details: { change: 'created', projectId: inserted.id, before: null, after },
          },
          ctx,
          trx,
        );
        return created;
      }),
    );
  }

  /**
   * 404 unknown id; 409 retired project or duplicate name / code; 422 unknown district / time zone; 403 when a caller
   * without all projects changes the name or the code (L7: names and codes are global, so the duplicate check would
   * reveal projects outside the caller's scope). Same values = no-op.
   */
  async update(
    projectId: string,
    patch: AdminProjectUpdate,
    ctx: AuditContext,
    caller: { allProjects: boolean },
  ): Promise<AdminProject> {
    // Read before the transaction: the zone scan never runs while the project locks are held (QA note).
    const zones = patch.timezone !== undefined ? await knownTimeZones(this.db) : null;
    return adminWrite(
      this.db.transaction().execute(async (trx) => {
        await lockProjectIdentity(trx);
        const project = await lockProject(trx, projectId);
        assertNotRetired(project);

        const current = await trx
          .selectFrom('core.project')
          .selectAll()
          .where('id', '=', projectId)
          .executeTakeFirstOrThrow();
        const before: Values = {
          name: current.name,
          code: current.code,
          state: current.state,
          type: current.project_type,
          districtId: current.district_id,
          address: current.address,
          latitude: current.latitude === null ? null : Number(current.latitude),
          longitude: current.longitude === null ? null : Number(current.longitude),
          boundary: (current.boundary ?? null) as GeoJsonPolygon | null,
          timezone: current.timezone,
          clientName: current.client_name,
          consultantName: current.consultant_name,
          managerName: current.manager_name,
        };

        const changed: Field[] = [];
        const next: Partial<Values> = {};
        for (const field of FIELDS) {
          const wanted = patch[field] as Values[Field] | undefined;
          if (wanted === undefined || same(field, before[field], wanted)) continue;
          changed.push(field);
          next[field] = wanted;
        }
        if (changed.length === 0) return this.readBack(trx, projectId);
        if (!caller.allProjects && (changed.includes('name') || changed.includes('code'))) {
          throw new ForbiddenException(NEEDS_ALL_PROJECTS);
        }

        if (changed.includes('districtId') && next.districtId) {
          await assertDistrictExists(trx, next.districtId as string);
        }
        if (changed.includes('timezone')) {
          assertTimeZoneKnown(zones ?? new Set(), next.timezone as string);
        }
        if (changed.includes('name')) await assertNameFree(trx, next.name as string, projectId);
        if (changed.includes('code') && next.code) {
          await assertCodeFree(trx, next.code as string, projectId);
        }

        const set: Record<string, unknown> = {};
        for (const field of changed) {
          const value = next[field];
          set[COLUMN_OF[field]] = field === 'boundary' && value ? JSON.stringify(value) : value;
        }
        // An admin who sets the state owns it from now on: a source never overwrites it (R-63).
        if (changed.includes('state')) set['state_origin'] = 'admin';
        // The database trigger makes an edited position or type admin-owned (D21-06); read back what it set.
        const owners = await trx
          .updateTable('core.project')
          .set(set)
          .where('id', '=', projectId)
          .returning(['location_origin', 'type_origin'])
          .executeTakeFirstOrThrow();

        const beforeAudit: JsonObject = {};
        const afterAudit: JsonObject = {};
        for (const field of changed) {
          beforeAudit[AUDIT_KEY[field]] = auditValue(field, before[field]);
          afterAudit[AUDIT_KEY[field]] = auditValue(field, next[field] ?? null);
        }
        const ownerChanges: [string, FieldOrigin, FieldOrigin][] = [
          [
            'locationOrigin',
            fieldOrigin(current.location_origin),
            fieldOrigin(owners.location_origin),
          ],
          ['typeOrigin', fieldOrigin(current.type_origin), fieldOrigin(owners.type_origin)],
        ];
        for (const [key, was, now] of ownerChanges) {
          if (was === now) continue;
          beforeAudit[key] = was;
          afterAudit[key] = now;
        }
        await this.audit.record(
          {
            action: 'admin.project_changed',
            target: { type: 'project', id: projectId },
            details: { change: 'updated', projectId, before: beforeAudit, after: afterAudit },
          },
          ctx,
          trx,
        );
        return this.readBack(trx, projectId);
      }),
    );
  }

  /**
   * Retire (`retired = true`: set retired_at) or restore a project. Never a delete (CLAUDE.md rule 8). 404 unknown;
   * 409 while a link made by a source (`created`) is in force: the worker owns the retirement of those projects
   * (ADR 0012 section 4.3), or when restoring would duplicate the name of an active project. Same state = no-op.
   * 403 when a caller without all projects restores a project (L7: the name check of a restore is global).
   */
  async setRetired(
    projectId: string,
    retired: boolean,
    ctx: AuditContext,
    caller: { allProjects: boolean },
  ): Promise<AdminProject> {
    const result = await adminWrite(
      this.db.transaction().execute(async (trx) => {
        await lockProjectIdentity(trx);
        const project = await lockProject(trx, projectId);
        if (project.retired === retired)
          return { item: await this.readBack(trx, projectId), changed: false };
        if (!retired && !caller.allProjects) throw new ForbiddenException(NEEDS_ALL_PROJECTS);

        const created = await trx
          .selectFrom('core.project_source')
          .select('id')
          .where('project_id', '=', projectId)
          .where('link_method', '=', 'created')
          .where('unlinked_at', 'is', null)
          .executeTakeFirst();
        if (created) {
          throw conflict(
            'project_has_created_link',
            'This project was created from a source site that is still linked. Unlink it first, or let the source retire it.',
          );
        }
        const row = await trx
          .selectFrom('core.project')
          .select(['name', isoTs('retired_at').as('retired_at')])
          .where('id', '=', projectId)
          .executeTakeFirstOrThrow();
        if (!retired) await assertNameFree(trx, row.name, projectId);
        const stamp = retired ? sql<Date>`now()` : null;
        const updated = await trx
          .updateTable('core.project')
          .set({ retired_at: stamp })
          .where('id', '=', projectId)
          .returning(isoTs('retired_at').as('retired_at'))
          .executeTakeFirst();
        if (!updated) throw new NotFoundException('Project not found.');
        await this.audit.record(
          {
            action: 'admin.project_changed',
            target: { type: 'project', id: projectId },
            details: {
              change: retired ? 'retired' : 'unretired',
              projectId,
              before: { retiredAt: row.retired_at },
              after: { retiredAt: updated.retired_at },
            },
          },
          ctx,
          trx,
        );
        return { item: await this.readBack(trx, projectId), changed: true };
      }),
    );
    if (result.changed) {
      // The live connections of `project:{id}` are closed (or may rejoin) once the change is committed.
      this.bus.emit({ action: 'admin.project_changed', userIds: [], projectIds: [projectId] });
    }
    return result.item;
  }
}
