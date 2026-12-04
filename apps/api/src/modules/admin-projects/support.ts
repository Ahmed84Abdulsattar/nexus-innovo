import { NotFoundException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { conflict, unprocessableWithCode } from '../../common/http/problem-code.js';
import { sql } from 'kysely';

const IDENTITY_LOCK_NAME = 'nexus.admin_projects.identity';

/** The 403 detail for project changes that only an all-projects admin may make (names and codes are global). */
export const NEEDS_ALL_PROJECTS = 'Needs a role with all projects.';

/**
 * Serialises every change that can create a duplicate project name or code (create, rename, restore), for the
 * length of the transaction. The "name or code is free" check runs after it, so it sees what the previous
 * lock holder committed (READ COMMITTED: each statement takes a new snapshot). Names and codes have no unique
 * index on purpose: a source may create a project whose name equals an admin's, and that must not stop the
 * worker (ADR 0012 section 4.3); only the admin API refuses duplicates.
 */
export async function lockProjectIdentity(trx: Database): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${IDENTITY_LOCK_NAME}, 0))`.execute(trx);
}

/** 409 when another active project has the same name (core.normalise_name, ADR 0012 section 4.3). */
export async function assertNameFree(
  trx: Database,
  name: string,
  exceptProjectId: string | null,
): Promise<void> {
  const { rows } = await sql<{ id: string }>`
    SELECT id FROM core.project
     WHERE retired_at IS NULL
       AND core.normalise_name(name) = core.normalise_name(${name})
       AND (${exceptProjectId}::uuid IS NULL OR id <> ${exceptProjectId}::uuid)
     LIMIT 1`.execute(trx);
  if (rows.length > 0) {
    throw conflict('project_name_taken', 'Another active project already has this name.');
  }
}

/** 409 when any project (retired ones too: a code stays reserved) has the same code, ignoring case. */
export async function assertCodeFree(
  trx: Database,
  code: string,
  exceptProjectId: string | null,
): Promise<void> {
  const { rows } = await sql<{ id: string }>`
    SELECT id FROM core.project
     WHERE lower(btrim(code)) = lower(btrim(${code}))
       AND (${exceptProjectId}::uuid IS NULL OR id <> ${exceptProjectId}::uuid)
     LIMIT 1`.execute(trx);
  if (rows.length > 0) {
    throw conflict('project_code_taken', 'Another project already has this code.');
  }
}

/** 422 unless the district exists. */
export async function assertDistrictExists(trx: Database, districtId: string): Promise<void> {
  const row = await trx
    .selectFrom('core.district')
    .select('id')
    .where('id', '=', districtId)
    .executeTakeFirst();
  if (!row) throw unprocessableWithCode('unknown_district', 'Unknown district.');
}

/** How long the zone list of a database is reused. Zones change only with the server's time zone data. */
export const TIME_ZONE_CACHE_MS = 60 * 60_000;
const zoneCache = new WeakMap<Database, { at: number; zones: Promise<ReadonlySet<string>> }>();

/**
 * The IANA zone names the database knows (`pg_timezone_names`), read once and cached per database for
 * TIME_ZONE_CACHE_MS. `pg_timezone_names` scans the zone files on disk and can be slow, so it is read OUTSIDE the
 * admin transaction (QA note): a slow scan must never hold the project locks and turn into a `data_busy` 409.
 * A failed read is not cached.
 */
export function knownTimeZones(db: Database): Promise<ReadonlySet<string>> {
  const hit = zoneCache.get(db);
  if (hit && Date.now() - hit.at < TIME_ZONE_CACHE_MS) return hit.zones;
  const zones = sql<{ name: string }>`SELECT name FROM pg_timezone_names`
    .execute(db)
    .then(({ rows }) => new Set(rows.map((r) => r.name)) as ReadonlySet<string>);
  const entry = { at: Date.now(), zones };
  zoneCache.set(db, entry);
  zones.catch(() => {
    if (zoneCache.get(db) === entry) zoneCache.delete(db);
  });
  return zones;
}

/**
 * 422 unless the name is an IANA zone the database knows (a made-up name would break every AT TIME ZONE). `zones`
 * comes from `knownTimeZones`, read before the transaction starts.
 */
export function assertTimeZoneKnown(zones: ReadonlySet<string>, timeZone: string): void {
  if (!zones.has(timeZone)) {
    throw unprocessableWithCode(
      'unknown_time_zone',
      `Unknown time zone "${timeZone.slice(0, 64)}".`,
    );
  }
}

/**
 * The project row locked for the length of the transaction, or 404. Retired projects are returned too (the
 * caller decides what a retired project allows): `retired` says which.
 */
export async function lockProject(
  trx: Database,
  projectId: string,
): Promise<{ id: string; retired: boolean }> {
  const row = await trx
    .selectFrom('core.project')
    .select(['id', 'retired_at'])
    .where('id', '=', projectId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw new NotFoundException('Project not found.');
  return { id: row.id, retired: row.retired_at !== null };
}

/** 409 for a retired project: nothing is attached to or edited on it until it is restored. */
export function assertNotRetired(project: { retired: boolean }): void {
  if (project.retired) {
    throw conflict('project_retired', 'The project is retired. Restore it first.');
  }
}

/** PostgreSQL unique_violation. */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505'
  );
}

/** A number as numeric(9,6) stores it, so "was it changed?" compares like with like. */
export const round6 = (value: number | null): number | null =>
  value === null ? null : Math.round(value * 1e6) / 1e6;
