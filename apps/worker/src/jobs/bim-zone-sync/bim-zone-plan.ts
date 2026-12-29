import type { SourceModelZone } from '@nexus/connectors-core';
import { cleanZoneBoundary, type CleanZoneBoundary, type ZoneBoundaryRefusal } from '@nexus/shared';

/**
 * What one read of a model's rooms and areas changes in `core.zone` (P2-51, ADR 0026). Pure: no database, no clock.
 *
 * - A room is a zone keyed by `<source item id>:<room id>` (like a level of the model, `05` section 8.6a), so the
 *   key is unique everywhere and stable over versions and renames.
 * - The name, the number and the kind are as the model gives them. Nothing is worked out: no status, no colour.
 * - The level is found by the model's own level reference (`core.level.model_level_guid` of the model's building).
 *   A room on a level Nexus does not know, or with no level reference, makes no zone.
 * - The boundary is stored only when it is clean geometry (`cleanZoneBoundary`) and not too far from the project.
 *   Otherwise the zone has no boundary and is still listed on its floor.
 * - A row is never deleted: a room that is gone is retired, and one that is back is live again on the SAME row.
 * - A row that did not change is not written.
 */

/** Text bounds of one room. A row outside them is not a real room: it is counted and left out. */
export const ZONE_EXTERNAL_ID_MAX = 200;
export const ZONE_NAME_MAX = 300;
export const ZONE_KIND_MAX = 100;
export const ZONE_NUMBER_MAX = 100;
/** More rooms than this in one model is not a real answer: nothing is changed. */
export const ZONES_PER_MODEL_MAX = 20_000;

/** `core.zone.bim_ref` of a zone of the model. */
export interface ZoneBimRef {
  /** `bim.model.id`. */
  modelId: string;
  /** The room's own id inside the model. */
  roomId: string;
  /** The room number as the model gives it. Absent when it has none. */
  number?: string;
}

export interface StoredZone {
  id: string;
  projectId: string;
  externalId: string;
  levelId: string | null;
  name: string;
  kind: string | null;
  boundary: unknown;
  bimRef: unknown;
  retired: boolean;
}

export interface ZoneRow {
  externalId: string;
  levelId: string;
  name: string;
  kind: string | null;
  boundary: CleanZoneBoundary | null;
  bimRef: ZoneBimRef;
}

export interface ZonePlanInput {
  model: { id: string; projectId: string; sourceItemExternalId: string };
  /** The live levels of the model's building: the level's id inside the model to `core.level.id`. */
  levelByGuid: ReadonlyMap<string, string>;
  /** The project's point, when it has one: a boundary too far from it is not stored. */
  projectPoint?: { longitude: number; latitude: number };
  maxDistanceM: number;
  zones: readonly SourceModelZone[];
  /** Rows the source dropped itself. Not 0: the list may miss a room, so nothing is retired. */
  invalidRows: number;
  /** Every stored zone of the model, live or retired, and every stored zone with one of the read keys. */
  stored: readonly StoredZone[];
}

export interface ZonePlan {
  inserts: ZoneRow[];
  /** Changed rows, and retired rows that are back (`retired_at` goes to null). */
  updates: (ZoneRow & { id: string; revived: boolean })[];
  /** Ids of live zones whose room is gone. */
  retires: string[];
  counts: {
    read: number;
    unchanged: number;
    invalid: number;
    /** Rooms on a level Nexus does not know. */
    unknownLevel: number;
    /** Rooms with no level reference. */
    noLevel: number;
    /** Rooms whose key is stored under another project: the row is left as it is. */
    otherProject: number;
    /** Boundaries given and not stored, by reason. */
    boundaryRefused: Partial<Record<ZoneBoundaryRefusal | 'too_far_from_project', number>>;
    /** True when the list may be incomplete: nothing was retired. */
    retireSkipped: boolean;
  };
}

export const zoneExternalId = (sourceItemExternalId: string, roomId: string): string =>
  `${sourceItemExternalId}:${roomId}`;

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length >= 1 && value.length <= max ? value : undefined;

/** Metres between two points on the sphere. Good to well under a metre at these distances. */
export function distanceM(a: readonly [number, number], b: readonly [number, number]): number {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The middle of the corners of the first outer ring: enough to tell "on this site" from "somewhere else". */
function middleOf(boundary: CleanZoneBoundary): [number, number] {
  const ring = (
    boundary.type === 'Polygon' ? boundary.coordinates[0] : boundary.coordinates[0]?.[0]
  ) as [number, number][];
  const corners = ring.slice(0, -1);
  let x = 0;
  let y = 0;
  for (const [lon, lat] of corners) {
    x += lon;
    y += lat;
  }
  return [x / corners.length, y / corners.length];
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** jsonb does not keep the order of an object's members; compare a small flat object by its members. */
const sameRef = (stored: unknown, ref: ZoneBimRef): boolean => {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return false;
  const s = stored as Record<string, unknown>;
  const keys = Object.keys(s);
  return (
    keys.length === Object.keys(ref).length &&
    s['modelId'] === ref.modelId &&
    s['roomId'] === ref.roomId &&
    s['number'] === ref.number
  );
};
/** A boundary has exactly `type` then `coordinates`; arrays keep their order in jsonb. */
const sameBoundary = (stored: unknown, boundary: CleanZoneBoundary | null): boolean => {
  if (boundary === null || stored === null || stored === undefined) {
    return boundary === null && (stored === null || stored === undefined);
  }
  if (typeof stored !== 'object') return false;
  const s = stored as { type?: unknown; coordinates?: unknown };
  return s.type === boundary.type && same(s.coordinates, boundary.coordinates);
};

export function planZones(input: ZonePlanInput): ZonePlan {
  const counts: ZonePlan['counts'] = {
    read: input.zones.length,
    unchanged: 0,
    invalid: 0,
    unknownLevel: 0,
    noLevel: 0,
    otherProject: 0,
    boundaryRefused: {},
    retireSkipped: false,
  };
  const refuse = (reason: ZoneBoundaryRefusal | 'too_far_from_project'): void => {
    counts.boundaryRefused[reason] = (counts.boundaryRefused[reason] ?? 0) + 1;
  };

  const storedByKey = new Map(input.stored.map((z) => [z.externalId, z]));
  const inserts: ZoneRow[] = [];
  const updates: ZonePlan['updates'] = [];
  /** Keys the model still has, whether or not a zone is made for them. */
  const seen = new Set<string>();
  /** Keys that keep their zone. */
  const kept = new Set<string>();

  for (const zone of input.zones) {
    const roomId = text(zone.externalId, ZONE_EXTERNAL_ID_MAX);
    const name = text(zone.name, ZONE_NAME_MAX);
    const kind = zone.kind === undefined ? null : text(zone.kind, ZONE_KIND_MAX);
    const number = zone.number === undefined ? null : text(zone.number, ZONE_NUMBER_MAX);
    const levelGuid = zone.levelGuid === undefined ? null : text(zone.levelGuid, 500);
    if (
      roomId === undefined ||
      name === undefined ||
      kind === undefined ||
      number === undefined ||
      levelGuid === undefined
    ) {
      counts.invalid += 1;
      continue;
    }
    const externalId = zoneExternalId(input.model.sourceItemExternalId, roomId);
    if (seen.has(externalId)) {
      // The same room twice in one list: the first one stands.
      counts.invalid += 1;
      continue;
    }
    seen.add(externalId);

    if (levelGuid === null) {
      counts.noLevel += 1;
      continue;
    }
    const levelId = input.levelByGuid.get(levelGuid);
    if (levelId === undefined) {
      counts.unknownLevel += 1;
      continue;
    }

    let boundary: CleanZoneBoundary | null = null;
    if (zone.boundary !== undefined && zone.boundary !== null) {
      const clean = cleanZoneBoundary(zone.boundary);
      if (!clean.ok) refuse(clean.reason);
      else if (
        input.projectPoint !== undefined &&
        distanceM(middleOf(clean.boundary), [
          input.projectPoint.longitude,
          input.projectPoint.latitude,
        ]) > input.maxDistanceM
      ) {
        refuse('too_far_from_project');
      } else boundary = clean.boundary;
    }

    const bimRef: ZoneBimRef = {
      modelId: input.model.id,
      roomId,
      ...(number !== null ? { number } : {}),
    };
    const row: ZoneRow = { externalId, levelId, name, kind, boundary, bimRef };
    const stored = storedByKey.get(externalId);
    if (stored === undefined) {
      inserts.push(row);
      kept.add(externalId);
      continue;
    }
    if (stored.projectId !== input.model.projectId) {
      // The worker never moves a zone to another project. The row stays as it is.
      counts.otherProject += 1;
      kept.add(externalId);
      continue;
    }
    kept.add(externalId);
    const changed =
      stored.retired ||
      stored.levelId !== levelId ||
      stored.name !== name ||
      stored.kind !== kind ||
      !sameBoundary(stored.boundary, boundary) ||
      !sameRef(stored.bimRef, bimRef);
    if (changed) updates.push({ ...row, id: stored.id, revived: stored.retired });
    else counts.unchanged += 1;
  }

  // A room that is gone, or that can no longer be put on a floor, is retired. Only after a list that is whole.
  const whole = input.invalidRows === 0 && counts.invalid === 0;
  const retires: string[] = [];
  for (const stored of input.stored) {
    if (stored.retired || kept.has(stored.externalId)) continue;
    if (stored.projectId !== input.model.projectId) continue;
    const ref = stored.bimRef as { modelId?: unknown } | null;
    if (ref === null || typeof ref !== 'object' || ref.modelId !== input.model.id) continue;
    if (!whole) {
      counts.retireSkipped = true;
      continue;
    }
    retires.push(stored.id);
  }
  return { inserts, updates, retires, counts };
}
