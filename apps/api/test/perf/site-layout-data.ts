import { createHash } from 'node:crypto';
import type pg from 'pg';

/**
 * P2-36a: the made-up site layout of the loading measurement (`06` section 8.2, trimmed by ADR 0026, Q713). A large
 * project is made from a fixed seed by a small generator of our own, so the same seed always gives the same bytes:
 * buildings with an irregular outline, their levels, and on every level its rooms with an outline, as the shape job
 * and the zone sync store them. No dependency, no file is committed, no real data: the positions are around a
 * made-up point, the names are "Building 01", "L01", "Room 1.01".
 *
 * The other projects of the target scale (500 sites, CLAUDE.md) are written by SQL with `generate_series`: their
 * content does not matter to the answers measured, only that they are in the same tables.
 */

/** How large the made-up project is. */
export interface LayoutSize {
  buildings: number;
  levelsPerBuilding: number;
  roomsPerLevel: number;
  /** Points of a building outline, the closing one included (the contract allows 500). */
  outlinePoints: number;
  /** Points of a room outline, the closing one included. */
  roomPoints: number;
}

/**
 * The large project of the measurement: the 20 buildings of 40 levels of `site-layout-perf.test.ts`, with outlines of
 * 50 points, and 50 rooms of 9 points on every level, as the tower of `zones-perf.test.ts` (40,000 rooms in all).
 */
export const LARGE_SITE: LayoutSize = {
  buildings: 20,
  levelsPerBuilding: 40,
  roomsPerLevel: 50,
  outlinePoints: 50,
  roomPoints: 9,
};

/** The fixed seed of every run. A run with another seed is another data set. */
export const LAYOUT_SEED = 3_600_001;

/** The other projects of the target scale: 499 small ones, so 500 projects in all. */
export const OTHER_PROJECTS = 499;

type Position = [number, number];
interface Polygon {
  type: 'Polygon';
  coordinates: Position[][];
}

export interface MadeUpRoom {
  externalId: string;
  name: string;
  number: string;
  boundary: Polygon;
}
export interface MadeUpLevel {
  externalId: string;
  name: string;
  sortOrder: number;
  elevationM: number;
  heightM: number;
  rooms: MadeUpRoom[];
}
export interface MadeUpBuilding {
  externalId: string;
  name: string;
  heightM: number;
  footprint: Polygon;
  levels: MadeUpLevel[];
}
export interface MadeUpLayout {
  seed: number;
  size: LayoutSize;
  buildings: MadeUpBuilding[];
}

/** The made-up point the site is drawn around (longitude, latitude). */
const ORIGIN: Position = [55.1, 24.6];
/** Buildings stand on a grid of this many columns, this far apart (degrees). */
const GRID_COLUMNS = 5;
const GRID_STEP = 0.002;
/** Half the width of a building, in degrees (about 55 m). */
const BUILDING_RADIUS = 0.0005;
const LEVEL_HEIGHT_M = 3.6;

/** mulberry32: a small seeded generator, the same numbers on every machine. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** 7 decimals, as the shape job and the zone sync store a position. */
const round7 = (value: number): number => Math.round(value * 1e7) / 1e7;

/**
 * A closed ring of `points` positions (the last is the first) around `centre`, counter-clockwise (RFC 7946), each at
 * its own distance between 80% and 100% of `radius`. The angles only grow, so the ring never crosses itself.
 */
function ring(centre: Position, radius: number, points: number, next: () => number): Position[] {
  const corners = points - 1;
  const out: Position[] = [];
  for (let i = 0; i < corners; i++) {
    const angle = (2 * Math.PI * i) / corners;
    const r = radius * (0.8 + 0.2 * next());
    out.push([round7(centre[0] + r * Math.cos(angle)), round7(centre[1] + r * Math.sin(angle))]);
  }
  out.push([out[0]![0], out[0]![1]]);
  return out;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** The made-up layout of `size`, from `seed`. Pure: the same arguments give the same value. */
export function makeSiteLayout(seed: number, size: LayoutSize): MadeUpLayout {
  const next = random(seed);
  const columns = Math.ceil(Math.sqrt(size.roomsPerLevel));
  const buildings: MadeUpBuilding[] = [];
  for (let b = 1; b <= size.buildings; b++) {
    const centre: Position = [
      ORIGIN[0] + ((b - 1) % GRID_COLUMNS) * GRID_STEP,
      ORIGIN[1] + Math.floor((b - 1) / GRID_COLUMNS) * GRID_STEP,
    ];
    const levels: MadeUpLevel[] = [];
    for (let l = 1; l <= size.levelsPerBuilding; l++) {
      const rooms: MadeUpRoom[] = [];
      // The rooms of a level on a grid inside the building, each with an outline of its own.
      const cell = (1.2 * BUILDING_RADIUS) / columns;
      for (let r = 1; r <= size.roomsPerLevel; r++) {
        const at: Position = [
          centre[0] - 0.6 * BUILDING_RADIUS + (((r - 1) % columns) + 0.5) * cell,
          centre[1] - 0.6 * BUILDING_RADIUS + (Math.floor((r - 1) / columns) + 0.5) * cell,
        ];
        rooms.push({
          externalId: `perf-b${pad(b)}-l${pad(l)}-r${pad(r)}`,
          name: `Room ${l}.${pad(r)}`,
          number: `${l}.${pad(r)}`,
          boundary: { type: 'Polygon', coordinates: [ring(at, cell / 2, size.roomPoints, next)] },
        });
      }
      levels.push({
        externalId: `perf-b${pad(b)}-l${pad(l)}`,
        name: `L${pad(l)}`,
        sortOrder: l,
        elevationM: Math.round((l - 1) * LEVEL_HEIGHT_M * 100) / 100,
        heightM: LEVEL_HEIGHT_M,
        rooms,
      });
    }
    buildings.push({
      externalId: `perf-b${pad(b)}`,
      name: `Building ${pad(b)}`,
      heightM: Math.round(size.levelsPerBuilding * LEVEL_HEIGHT_M * 100) / 100,
      footprint: {
        type: 'Polygon',
        coordinates: [ring(centre, BUILDING_RADIUS, size.outlinePoints, next)],
      },
      levels,
    });
  }
  return { seed, size, buildings };
}

/** The SHA-256 of the layout as JSON: the fingerprint the report prints, so two runs can be compared. */
export function layoutFingerprint(layout: MadeUpLayout): string {
  return createHash('sha256').update(JSON.stringify(layout)).digest('hex');
}

/**
 * Writes `layout` as the sync would into a new project named `projectName`, and gives its id. Through an
 * administrator connection of a test database: in the product only the worker writes these rows. Each building
 * has a model with a current `aps_viewable` version, and its shape points at that version, as the shape job sets it.
 */
export async function writeSiteLayout(
  admin: pg.Client,
  projectName: string,
  layout: MadeUpLayout,
): Promise<string> {
  const project = (
    await admin.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [
      projectName,
    ])
  ).rows[0]!.id;
  const buildings = layout.buildings.map((b) => ({
    external_id: b.externalId,
    name: b.name,
    height_m: b.heightM,
    footprint: b.footprint,
  }));
  await admin.query(
    `INSERT INTO core.building (project_id, name, source_system, external_id)
     SELECT $1, x.name, 'bim', x.external_id FROM jsonb_to_recordset($2::jsonb) AS x(name text, external_id text)`,
    [project, JSON.stringify(buildings)],
  );
  const levels = layout.buildings.flatMap((b) =>
    b.levels.map((l) => ({
      building: b.externalId,
      external_id: l.externalId,
      name: l.name,
      sort_order: l.sortOrder,
      elevation_m: l.elevationM,
      height_m: l.heightM,
    })),
  );
  // The levels of one building together, as a sync writes them.
  await admin.query(
    `INSERT INTO core.level (building_id, name, sort_order, elevation_m, elevation_source, height_m,
                             source_system, external_id, model_level_guid)
     SELECT b.id, x.name, x.sort_order, x.elevation_m, 'model', x.height_m, 'bim', x.external_id,
            'guid-' || x.external_id
       FROM jsonb_to_recordset($2::jsonb)
            AS x(building text, external_id text, name text, sort_order int, elevation_m numeric, height_m numeric)
       JOIN core.building b ON b.project_id = $1 AND b.external_id = x.building
      ORDER BY x.building, x.sort_order`,
    [project, JSON.stringify(levels)],
  );
  await admin.query(
    `INSERT INTO bim.model (project_id, building_id, kind, name, source_system, external_id)
     SELECT b.project_id, b.id, 'building', b.name || ' model', 'bim', 'model-' || b.external_id
       FROM core.building b WHERE b.project_id = $1`,
    [project],
  );
  await admin.query(
    `INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery, provider_ref,
                                    status, ready_at)
     SELECT m.id, m.project_id, 1, 'perf-version-1', 'aps_viewable',
            '{"urn":"dXJuOnBlcmYtbWFkZS11cA","region":"EMEA"}'::jsonb, 'ready', now()
       FROM bim.model m WHERE m.project_id = $1`,
    [project],
  );
  await admin.query(
    `UPDATE core.building b
        SET footprint = x.footprint, footprint_source = 'model', footprint_kind = 'outline',
            footprint_missing_reason = NULL, height_m = x.height_m, shape_updated_at = now(),
            shape_source_version_id = v.id
       FROM jsonb_to_recordset($2::jsonb) AS x(external_id text, footprint jsonb, height_m numeric),
            bim.model m
       JOIN bim.model_version v ON v.model_id = m.id AND v.status = 'ready'
      WHERE b.project_id = $1 AND b.external_id = x.external_id AND m.building_id = b.id`,
    [project, JSON.stringify(buildings)],
  );
  const rooms = layout.buildings.flatMap((b) =>
    b.levels.flatMap((l) =>
      l.rooms.map((r) => ({
        level: l.externalId,
        external_id: r.externalId,
        name: r.name,
        number: r.number,
        boundary: r.boundary,
      })),
    ),
  );
  // The rooms of one model together, as the zone sync writes them.
  await admin.query(
    `INSERT INTO core.zone (project_id, level_id, name, kind, boundary, bim_ref, source_system, external_id)
     SELECT $1, l.id, x.name, 'Room', x.boundary,
            jsonb_build_object('modelId', l.building_id, 'roomId', x.external_id, 'number', x.number),
            'bim', x.external_id
       FROM jsonb_to_recordset($2::jsonb)
            AS x(level text, external_id text, name text, number text, boundary jsonb)
       JOIN core.level l ON l.external_id = x.level
       JOIN core.building b ON b.id = l.building_id AND b.project_id = $1
      ORDER BY x.level, x.external_id`,
    [project, JSON.stringify(rooms)],
  );
  return project;
}

/**
 * The other projects of the target scale, each a small site: 2 buildings of 10 levels with 10 square rooms on each
 * level. 499 of them add 998 buildings, 9,980 levels and 99,800 zones to the tables the reads use.
 */
export async function writeOtherProjects(admin: pg.Client, count: number): Promise<void> {
  await admin.query(
    `INSERT INTO core.project (name)
     SELECT 'P2-36a other project ' || lpad(n::text, 3, '0') FROM generate_series(1, $1::int) n`,
    [count],
  );
  await admin.query(
    `INSERT INTO core.building (project_id, name, source_system, external_id)
     SELECT p.id, 'Building ' || b, 'bim', 'other-' || p.id || '-' || b
       FROM core.project p CROSS JOIN generate_series(1, 2) b
      WHERE p.name LIKE 'P2-36a other project %'`,
  );
  await admin.query(
    `INSERT INTO core.level (building_id, name, sort_order, elevation_m, elevation_source, height_m,
                             source_system, external_id, model_level_guid)
     SELECT b.id, 'L' || lpad(l::text, 2, '0'), l, (l - 1) * 3.6, 'model', 3.6, 'bim',
            b.external_id || '-' || l, 'guid-' || l
       FROM core.building b CROSS JOIN generate_series(1, 10) l
      WHERE b.external_id LIKE 'other-%'
      ORDER BY b.project_id, b.name, l`,
  );
  await admin.query(
    `INSERT INTO core.zone (project_id, level_id, name, kind, boundary, bim_ref, source_system, external_id)
     SELECT b.project_id, l.id, 'Room ' || l.sort_order || '.' || r, 'Room',
            jsonb_build_object('type', 'Polygon', 'coordinates', jsonb_build_array(jsonb_build_array(
              jsonb_build_array(54.0 + r * 0.0001, 24.0), jsonb_build_array(54.0 + r * 0.0001 + 0.00005, 24.0),
              jsonb_build_array(54.0 + r * 0.0001 + 0.00005, 24.00005), jsonb_build_array(54.0 + r * 0.0001, 24.00005),
              jsonb_build_array(54.0 + r * 0.0001, 24.0)))),
            jsonb_build_object('modelId', b.id, 'roomId', l.external_id || '-' || r, 'number', l.sort_order || '.' || r),
            'bim', l.external_id || '-r' || r
       FROM core.building b
       JOIN core.level l ON l.building_id = b.id
      CROSS JOIN generate_series(1, 10) r
      WHERE b.external_id LIKE 'other-%'
      ORDER BY b.project_id, l.sort_order, r`,
  );
}
