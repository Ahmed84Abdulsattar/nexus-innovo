import type pg from 'pg';

/**
 * Rows of the site layout for the API tests (P2-09, P2-31): buildings, levels, models and model versions, written
 * with an administrator connection. In the product only the worker writes them (ADR 0026); an administrator session
 * passes the source guards of migrations 0028 and 0029, so a test can put a version straight into any status.
 * Nothing here names a real project: every name is made up.
 */

let counter = 0;
/** A new number on every call, for unique names and source keys. */
const next = (): number => (counter += 1);

const one = async (admin: pg.Client, text: string, values: unknown[]): Promise<string> =>
  (await admin.query<{ id: string }>(text, values)).rows[0]!.id;

/** Turns the feature flag of the site layout module (`project.bim`) on or off. */
export async function setSiteLayoutFlag(admin: pg.Client, enabled: boolean): Promise<void> {
  await admin.query(`UPDATE core.feature_flag SET enabled = $1 WHERE key = 'project.bim'`, [
    enabled,
  ]);
}

export function addProject(admin: pg.Client, name: string): Promise<string> {
  return one(admin, `INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [name]);
}

/** A building of the model (source system `bim`), as the worker's sync makes one. */
export function addBuilding(admin: pg.Client, projectId: string, name: string): Promise<string> {
  return one(
    admin,
    `INSERT INTO core.building (project_id, name, source_system, external_id)
       VALUES ($1, $2, 'bim', $3) RETURNING id`,
    [projectId, name, `test-building-${next()}`],
  );
}

export interface ShapeInput {
  /** A GeoJSON Polygon or MultiPolygon, or anything else the column takes. null = no outline. */
  footprint?: unknown;
  footprintKind?: 'outline' | 'bounding_box';
  /** Why there is no outline. Only without a footprint. */
  missingReason?:
    | 'no_georeference'
    | 'outline_not_readable'
    | 'geometry_invalid'
    | 'too_far_from_project'
    | 'no_project_point';
  heightM?: number | null;
  baseElevationM?: number | null;
  /** The model version the shape was read from. */
  sourceVersionId?: string | null;
  updatedAt?: string | null;
}

/**
 * Writes the shape columns of a building as the worker's shape job will (P2-48b): the outline with its kind and
 * source, or the reason there is none, the height, the version and the time. An administrator session passes the
 * source guard.
 */
export async function setShape(
  admin: pg.Client,
  buildingId: string,
  shape: ShapeInput,
): Promise<void> {
  const footprint = shape.footprint ?? null;
  await admin.query(
    `UPDATE core.building
        SET footprint = $2, footprint_source = $3, footprint_kind = $4, footprint_missing_reason = $5,
            height_m = $6, base_elevation_m = $7, shape_source_version_id = $8, shape_updated_at = $9
      WHERE id = $1`,
    [
      buildingId,
      footprint === null ? null : JSON.stringify(footprint),
      footprint === null ? null : 'model',
      footprint === null ? null : (shape.footprintKind ?? 'outline'),
      footprint === null ? (shape.missingReason ?? null) : null,
      shape.heightM ?? null,
      shape.baseElevationM ?? null,
      shape.sourceVersionId ?? null,
      shape.updatedAt ?? null,
    ],
  );
}

export interface LevelInput {
  name: string;
  sortOrder: number;
  /** null = not known (the source is then null too). */
  elevationM?: number | null;
  elevationSource?: 'model' | 'legacy';
  heightM?: number | null;
  bimRef?: object | null;
}

export function addLevel(admin: pg.Client, buildingId: string, level: LevelInput): Promise<string> {
  const elevation = level.elevationM ?? null;
  return one(
    admin,
    `INSERT INTO core.level (building_id, name, sort_order, elevation_m, elevation_source, height_m, bim_ref,
                             source_system, external_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'bim', $8) RETURNING id`,
    [
      buildingId,
      level.name,
      level.sortOrder,
      elevation,
      elevation === null ? null : (level.elevationSource ?? 'model'),
      level.heightM ?? null,
      level.bimRef ? JSON.stringify(level.bimRef) : null,
      `test-level-${next()}`,
    ],
  );
}

export interface ZoneInput {
  name: string;
  kind?: string | null;
  levelId?: string | null;
  /** Stored as given: the tests also store what the worker never would. */
  boundary?: unknown;
}

/** A zone of the model (source system `bim`), as the worker's zone sync makes one. */
export function addZone(admin: pg.Client, projectId: string, zone: ZoneInput): Promise<string> {
  return one(
    admin,
    `INSERT INTO core.zone (project_id, level_id, name, kind, boundary, source_system, external_id)
       VALUES ($1, $2, $3, $4, $5, 'bim', $6) RETURNING id`,
    [
      projectId,
      zone.levelId ?? null,
      zone.name,
      zone.kind ?? null,
      zone.boundary === undefined ? null : JSON.stringify(zone.boundary),
      `test-zone-${next()}`,
    ],
  );
}

export interface ModelInput {
  name: string;
  kind?: 'building' | 'site';
  buildingId?: string | null;
}

export function addModel(admin: pg.Client, projectId: string, model: ModelInput): Promise<string> {
  return one(
    admin,
    `INSERT INTO bim.model (project_id, building_id, kind, name, source_system, external_id)
       VALUES ($1, $2, $3, $4, 'bim', $5) RETURNING id`,
    [
      projectId,
      model.buildingId ?? null,
      model.kind ?? 'building',
      model.name,
      `test-model-${next()}`,
    ],
  );
}

/**
 * The delivery kind the tests give a version that a viewer can open: `aps_viewable`, the only kind the column's
 * CHECK takes since migration 0031 (Q532). Its `provider_ref` holds the two keys the CHECK wants; neither is a
 * secret, and no route of these tests returns it.
 */
export const KNOWN_DELIVERY = 'aps_viewable';
const VIEWABLE_REF = { urn: 'dXJuOnRlc3Q', region: 'EMEA' };

export interface VersionInput {
  versionNo: number;
  status?: 'syncing' | 'ready' | 'failed' | 'superseded' | 'retired';
  delivery?: string;
  /** When the version became the current one. Needed for `ready` and `superseded`. */
  readyAt?: string;
}

export function addVersion(
  admin: pg.Client,
  projectId: string,
  modelId: string,
  version: VersionInput,
): Promise<string> {
  const status = version.status ?? 'ready';
  const delivery = version.delivery ?? KNOWN_DELIVERY;
  const wasCurrent = status === 'ready' || status === 'superseded';
  return one(
    admin,
    `INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery, provider_ref,
                                    status, ready_at, retired_at, failure_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $7 = 'retired' THEN now() END,
               CASE WHEN $7 = 'failed' THEN 'viewable_failed' END)
       RETURNING id`,
    [
      modelId,
      projectId,
      version.versionNo,
      `test-source-version-${next()}`,
      delivery,
      delivery === KNOWN_DELIVERY ? JSON.stringify(VIEWABLE_REF) : null,
      status,
      wasCurrent ? (version.readyAt ?? '2027-01-11T05:10:00.000Z') : null,
    ],
  );
}

export interface SentStatement {
  text: string;
  values: unknown[];
}

const SITE_LAYOUT_TABLE = /core"?\."?(building|level|zone)|bim"?\."?model/;

/**
 * The statements that read the site layout tables (`core.building`, `core.level`, `core.zone`, `bim.model`,
 * `bim.model_version`), out of the calls a spy on `pg.Client.prototype.query` recorded. That is what the API's pool
 * really sent: the text and the values, whether they came as two arguments or as one `{ text, values }`.
 */
export function siteLayoutStatements(calls: readonly (readonly unknown[])[]): SentStatement[] {
  return calls.flatMap(([first, second]): SentStatement[] => {
    const config = (typeof first === 'object' && first !== null ? first : {}) as {
      text?: unknown;
      values?: unknown;
    };
    const text = typeof first === 'string' ? first : config.text;
    const values = typeof first === 'string' ? second : config.values;
    if (typeof text !== 'string' || !SITE_LAYOUT_TABLE.test(text)) return [];
    return [{ text, values: Array.isArray(values) ? (values as unknown[]) : [] }];
  });
}
