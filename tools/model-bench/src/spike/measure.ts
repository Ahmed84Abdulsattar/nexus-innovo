import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AutodeskVersionRef } from '../../../../packages/connectors/autodesk-forma/src/connector.js';
import {
  mapVersionDetail,
  mapSvfMetadata,
} from '../../../../packages/connectors/autodesk-forma/src/mapping.js';
import { createAutodeskShapeReader } from '../../../../packages/connectors/autodesk-forma/src/shape-reader.js';
import { placeAutodeskBox } from '../../../../packages/connectors/autodesk-forma/src/shape-transform.js';
import { readZipEntry } from '../../../../packages/connectors/autodesk-forma/src/zip.js';
import { APP_ENV } from '../lib/aps.js';
import { describe } from './find.js';
import {
  measureFindings,
  measureSuggestions,
  type MeasureFacts,
  type PersonStatements,
} from './findings.js';
import { readRooms, type SpikeHttp } from './reads.js';
import type { Recorder } from './recorder.js';
import { countByKind } from './recorder.js';
import type { LonLat, SpikeMeasure, SpikeTarget } from './shared/types.js';
import { checkTokens } from './token-check.js';
import { connectorOver, type SpikeAccess } from './tokens.js';

/**
 * `spike:measure` (P2-41a-PREP): EVERYTHING THE SPIKE CAN LEARN OF ONE MODEL WITHOUT A VIEWER, read-only, through
 * the Nexus connector's own code (`AutodeskFormaConnector`: the manifest, `AECModelData.json`, the `.svf` pack's
 * `metadata.json`; `mapping.ts`; `placeAutodeskBox`; the shape reader), on any URN: a bucket object (the main route)
 * or a Forma version. It keeps the raw files Autodesk sent beside what the connector made of them, counts the
 * requests of each read, tries the browser token choices, and looks for rooms in the model's metadata.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What the raw manifest says that the connector's mapping does not keep: the level data node and the 2D keys. */
export function manifestExtras(body: unknown): {
  levelDataNode?: { role?: string; mime?: string };
  keysOf2dNodes: string[];
} {
  const keys = new Set<string>();
  let levelDataNode: { role?: string; mime?: string } | undefined;
  const visit = (node: unknown, depth: number): void => {
    if (!isRecord(node) || depth > 32) return;
    if (
      typeof node.urn === 'string' &&
      /(^|\/)AECModelData\.json$/.test(node.urn) &&
      !levelDataNode
    ) {
      levelDataNode = {
        ...(typeof node.role === 'string' ? { role: node.role } : {}),
        ...(typeof node.mime === 'string' ? { mime: node.mime } : {}),
      };
    }
    if (node.type === 'geometry' && node.role === '2d')
      for (const key of Object.keys(node)) keys.add(key);
    for (const child of Array.isArray(node.children) ? node.children : []) visit(child, depth + 1);
    for (const child of Array.isArray(node.derivatives) ? node.derivatives : [])
      visit(child, depth + 1);
  };
  visit(body, 0);
  return { ...(levelDataNode ? { levelDataNode } : {}), keysOf2dNodes: [...keys].sort() };
}

/** A `globalOffset` anywhere in `metadata.json` (some packs carry one), as three numbers. */
export function findGlobalOffset(body: unknown): [number, number, number] | undefined {
  const visit = (node: unknown, depth: number): [number, number, number] | undefined => {
    if (!isRecord(node) || depth > 8) return undefined;
    for (const [key, value] of Object.entries(node)) {
      if (/^global ?offset$/i.test(key)) {
        if (isRecord(value) && [value.x, value.y, value.z].every((n) => typeof n === 'number')) {
          return [value.x as number, value.y as number, value.z as number];
        }
        if (
          Array.isArray(value) &&
          value.length === 3 &&
          value.every((n) => typeof n === 'number')
        ) {
          return value as [number, number, number];
        }
      }
      const inner = visit(value, depth + 1);
      if (inner) return inner;
    }
    return undefined;
  };
  return visit(body, 0);
}

export interface MeasureOptions {
  person?: PersonStatements;
  /** Where the raw files go (`out/spike/<label>/raw`). Absent: not written. */
  rawDir?: string;
  rooms?: { tries?: number; waitMs?: number };
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

/** The connector's reference of a target: only the encoded id and the region matter for these reads. */
export function versionRefOf(target: SpikeTarget): AutodeskVersionRef {
  return {
    externalId: target.objectId,
    project: {
      externalId:
        target.forma?.projectExternalId ?? `bucket:${target.bucket?.bucketKey ?? 'unknown'}`,
      hubExternalId: target.forma?.hubExternalId ?? 'bucket',
      region: target.region,
    },
  };
}

export async function measure(
  target: SpikeTarget,
  access: SpikeAccess,
  recorder: Recorder,
  options: MeasureOptions = {},
): Promise<SpikeMeasure> {
  const source = (target.source === 'forma' ? access.serviceAccount : null) ?? access.twoLegged;
  if (!source) {
    throw new Error(
      `No token source: set ${APP_ENV.clientId} and ${APP_ENV.clientSecret} (or APS_*).`,
    );
  }
  const http: SpikeHttp = {
    fetch: recorder.fetch,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  };
  const connector = connectorOver(source, recorder.fetch);
  const version = versionRefOf(target);
  const perRead: SpikeMeasure['calls']['perRead'] = {};
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const mark = recorder.mark();
    const started = performance.now();
    try {
      return await run();
    } finally {
      perRead[name] = {
        requests: recorder.since(mark).length,
        ms: Math.round(performance.now() - started),
      };
    }
  };

  // 1. The manifest, through the connector.
  const manifest = await timed('manifest', () => connector.readManifest(version));
  await recorder.settle();
  // Taken now: later reads (the shape reader, the pass tests) ask for manifests again.
  const manifestBytes = manifest.exists ? (recorder.bodies.get('manifest') ?? null) : null;
  let manifestBody: unknown = null;
  try {
    manifestBody = manifestBytes ? JSON.parse(manifestBytes.toString('utf8')) : null;
  } catch {
    manifestBody = null;
  }
  const extras = manifestExtras(manifestBody);

  // 2. AECModelData.json, through the connector (manifest given: two requests).
  const filesBefore = recorder.files.length;
  let levelRead:
    | Awaited<ReturnType<typeof connector.readLevelData>>
    | { found: false; reason: string; attempts: number };
  try {
    levelRead = await timed('level data (AECModelData.json)', () =>
      connector.readLevelData(version, { manifest }),
    );
  } catch (error) {
    levelRead = { found: false, reason: describe(error), attempts: 0 };
  }
  await recorder.settle();
  const levelBytes =
    recorder.files.length > filesBefore ? recorder.files[recorder.files.length - 1]?.bytes : null;
  let levelBody: unknown = null;
  try {
    levelBody = levelBytes ? JSON.parse(levelBytes.toString('utf8')) : null;
  } catch {
    levelBody = null;
  }

  // 3. The box: the .svf pack's metadata.json, through the connector.
  const svfBefore = recorder.files.length;
  let outline:
    | Awaited<ReturnType<typeof connector.readOutline>>
    | { found: false; reason: string; attempts: number };
  try {
    outline = await timed('outline (.svf pack)', () =>
      connector.readOutline(version, { manifest }),
    );
  } catch (error) {
    outline = { found: false, reason: describe(error), attempts: 0 };
  }
  await recorder.settle();
  const packBytes =
    recorder.files.length > svfBefore ? recorder.files[recorder.files.length - 1]?.bytes : null;
  let metadataBody: unknown = null;
  let metadataBytes: Buffer | null = null;
  if (packBytes) {
    try {
      metadataBytes = readZipEntry(packBytes, 'metadata.json', { maxEntryBytes: 4 * 1024 * 1024 });
      metadataBody = JSON.parse(metadataBytes.toString('utf8'));
    } catch {
      metadataBody = null;
    }
  }
  const svfMeta = metadataBody ? mapSvfMetadata(metadataBody) : undefined;
  const metadataKeys =
    isRecord(metadataBody) && isRecord(metadataBody.metadata)
      ? Object.keys(metadataBody.metadata).sort()
      : [];
  const globalOffset = findGlobalOffset(metadataBody);

  // 4. The placement, by the connector's own transform.
  let placementOut: SpikeMeasure['placement'] = { placed: false, why: 'no box' };
  if (outline.found) {
    const placed = placeAutodeskBox(outline);
    placementOut = placed.placed
      ? {
          placed: true,
          ring: (placed.geometry.coordinates[0] ?? []) as LonLat[],
          bottomM: placed.box.bottomM,
          topM: placed.box.topM,
        }
      : {
          placed: false,
          why: placed.why,
          outlineMissing: placed.outlineMissing,
          ...(placed.box ? { bottomM: placed.box.bottomM, topM: placed.box.topM } : {}),
        };
  } else {
    placementOut = { placed: false, why: outline.reason };
  }

  // 5. The shape reader, end to end, as the worker would run it.
  let shapeRead: SpikeMeasure['shapeRead'] = null;
  try {
    const started = performance.now();
    const read = await timed('shape reader (end to end)', () =>
      createAutodeskShapeReader(connector).readShape(version),
    );
    const ms = Math.round(performance.now() - started);
    shapeRead = read.found
      ? {
          found: true,
          ...(read.outline ? { outlineKind: read.outline.kind } : {}),
          ...(read.outlineMissing ? { outlineMissing: read.outlineMissing } : {}),
          attempts: read.attempts ?? 1,
          ms,
        }
      : { found: false, reason: read.reason, attempts: read.attempts ?? 1, ms };
  } catch (error) {
    shapeRead = { found: false, reason: describe(error), attempts: 0, ms: 0 };
  }

  // 6. The catalogue's view of it (the sheets, the levels, the plan ties), by the connector's own mapping.
  const levelData = levelRead.found
    ? (levelRead as Extract<typeof levelRead, { found: true }>)
    : undefined;
  const detail = mapVersionDetail(manifest, levelData, 0);
  const byGuid = new Map(manifest.viewables.map((v) => [v.guid, v]));
  const sheets = detail.views
    .filter((view) => view.dimension === '2d')
    .map((view) => ({
      guid: view.externalId,
      name: view.name,
      ...(byGuid.get(view.externalId)?.viewableId
        ? { viewableId: byGuid.get(view.externalId)?.viewableId as string }
        : {}),
      ...(view.kind ? { kind: view.kind } : {}),
      levelGuids: detail.planTies
        .filter((t) => t.viewExternalId === view.externalId)
        .map((t) => t.levelGuid),
    }));
  const viewports = levelData?.viewports ?? [];
  const viewableIds = new Set(
    manifest.viewables
      .filter((v) => v.role === '2d')
      .flatMap((v) => (v.viewableId ? [v.viewableId] : [])),
  );
  const levelGuids = new Set((levelData?.levels ?? []).flatMap((l) => (l.guid ? [l.guid] : [])));
  const named = new Set(
    viewports.flatMap((v) => [v.viewGuid, v.sheetGuid]).filter((g): g is string => g !== undefined),
  );

  // 7. Rooms, by the metadata GETs (no job).
  let rooms: SpikeMeasure['rooms'];
  try {
    rooms = manifest.exists
      ? await timed('rooms (metadata)', () =>
          readRooms(http, source, target.urn, target.region, options.rooms ?? {}),
        )
      : {
          checked: false,
          reason: 'no manifest',
          categories: [],
          roomLike: [],
          boundaryProperties: [],
        };
  } catch (error) {
    rooms = {
      checked: false,
      reason: describe(error),
      categories: [],
      roomLike: [],
      boundaryProperties: [],
    };
  }

  // 8. The browser token choices.
  let tokenChecks: SpikeMeasure['tokenChecks'] = [];
  try {
    tokenChecks = manifest.exists
      ? await timed('token pass tests', () => checkTokens(http, target, access))
      : [];
  } catch {
    tokenChecks = [];
  }

  const rootKeys = isRecord(levelBody) ? Object.keys(levelBody).sort() : [];
  const linked =
    isRecord(levelBody) && Array.isArray(levelBody.linkedDocuments)
      ? levelBody.linkedDocuments.length
      : null;
  const facts: MeasureFacts = {
    label: target.label,
    measuredAt: (options.now?.() ?? new Date()).toISOString(),
    target,
    grant: source.grant,
    manifest: {
      exists: manifest.exists,
      ...(manifest.state ? { state: manifest.state } : {}),
      ...(manifest.progress ? { progress: manifest.progress } : {}),
      ...(manifest.region ? { region: manifest.region } : {}),
      outputTypes: manifest.outputTypes,
      viewables3d: manifest.viewables.filter((v) => v.role === '3d').length,
      viewables2d: manifest.viewables.filter((v) => v.role === '2d').length,
      ...extras,
    },
    levelData: {
      found: levelRead.found,
      ...(levelRead.found ? {} : { reason: (levelRead as { reason: string }).reason }),
      levels: (levelData?.levels ?? []).map((l) => ({
        name: l.name,
        ...(l.guid !== undefined ? { guid: l.guid } : {}),
        ...(l.elevation !== undefined ? { elevation: l.elevation } : {}),
        ...(l.height !== undefined ? { height: l.height } : {}),
        ...(l.buildingStory !== undefined ? { buildingStory: l.buildingStory } : {}),
      })),
      keys: rootKeys,
      viewports: viewports.length,
      viewportsWithLevel: viewports.filter((v) => v.levelGuid !== undefined).length,
      linkedDocuments: linked,
      ...(levelData?.georeference.refPointTransformation
        ? { refPointTransformation: levelData.georeference.refPointTransformation }
        : {}),
      locationParameterKeys: Object.keys(levelData?.georeference.locationParameters ?? {}).sort(),
    },
    sheets,
    ties: {
      viewportViewMatches: viewports.filter(
        (v) => v.viewGuid !== undefined && viewableIds.has(v.viewGuid),
      ).length,
      viewportSheetMatches: viewports.filter(
        (v) => v.sheetGuid !== undefined && viewableIds.has(v.sheetGuid),
      ).length,
      viewportsNamingAKnownLevel: viewports.filter(
        (v) => v.levelGuid !== undefined && levelGuids.has(v.levelGuid),
      ).length,
      twoDWithoutViewport: [...viewableIds].filter((id) => !named.has(id)).length,
      planTies: detail.planTies.length,
    },
    svf: {
      found: outline.found,
      ...(outline.found ? {} : { reason: outline.reason }),
      metadataKeys,
      ...(svfMeta?.boundingBox ? { boundingBox: svfMeta.boundingBox } : {}),
      ...(svfMeta?.distanceUnit !== undefined ? { distanceUnit: svfMeta.distanceUnit } : {}),
      ...(svfMeta?.worldUpVector !== undefined ? { worldUpVector: svfMeta.worldUpVector } : {}),
      ...(svfMeta?.positionLL84 ? { positionLL84: svfMeta.positionLL84 } : {}),
      ...(svfMeta?.refPointLMV ? { refPointLMV: svfMeta.refPointLMV } : {}),
      ...(svfMeta?.angleToTrueNorth !== undefined
        ? { angleToTrueNorth: svfMeta.angleToTrueNorth }
        : {}),
      ...(svfMeta?.refPointTransform !== undefined
        ? { refPointTransform: svfMeta.refPointTransform }
        : {}),
      ...(globalOffset ? { globalOffset } : {}),
    },
    placement: placementOut,
    shapeRead,
    rooms,
    calls: {
      perRead,
      byClass: countByKind(recorder.requests),
      rateLimitHeaders: { ...recorder.rateLimitHeaders },
    },
    tokenChecks,
    rawFiles: [],
  };

  // The raw files, as Autodesk sent them, for the record (this machine only).
  if (options.rawDir) {
    await mkdir(options.rawDir, { recursive: true });
    const write = async (name: string, bytes: Buffer | null | undefined): Promise<void> => {
      if (!bytes) return;
      await writeFile(path.join(options.rawDir as string, name), bytes);
      facts.rawFiles.push(name);
    };
    await write('manifest.json', manifestBytes);
    await write('AECModelData.json', levelBytes);
    await write('metadata.json', metadataBytes);
  }

  return {
    ...facts,
    findings: measureFindings(facts, options.person),
    suggestions: measureSuggestions(facts, options.person),
    person: {
      locationUnset: options.person?.locationUnset === true,
      revitDefaults: [...(options.person?.revitDefaults ?? [])],
    },
  };
}
