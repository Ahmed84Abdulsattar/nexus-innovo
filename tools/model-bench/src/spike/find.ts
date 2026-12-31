import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AutodeskFormaConnector } from '../../../../packages/connectors/autodesk-forma/src/connector.js';
import { encodeVersionUrn } from '../../../../packages/connectors/autodesk-forma/src/endpoints.js';
import { UsageError } from '../lib/args.js';
import { SPIKE_DIR } from '../lib/paths.js';
import {
  bucketObjectOf,
  listBuckets,
  listObjects,
  objectIdOf,
  translationState,
  type BucketObject,
  type SpikeHttp,
} from './reads.js';
import type { LonLat, SpikeTarget } from './shared/types.js';
import type { TokenSource } from './tokens.js';

/**
 * `spike:find` (P2-41a-PREP): WHAT CAN THE APPLICATION READ, AND WHICH MODEL DOES THE SPIKE READ. Read-only.
 *
 * 1. THE BUCKETS (the main route): Innovo uploads its models to buckets of the APS application, where Autodesk keeps
 *    them translated. Every bucket the application owns (in both regions), its objects (name and size), and for each
 *    object the state of its translation (one manifest GET each, at most `maxManifests`).
 * 2. FORMA (the second route): the hubs and projects the account can see (names), and with `project`, the newest
 *    Revit version in that project, through the Nexus connector's own walk.
 *
 * It picks one model (a translated object, or the newest Forma version), and another the account can read (for the
 * pass test of a one-file token), and writes `out/spike/<label>.target.json`. Names and sizes go to the terminal and
 * to that file on this machine only (`out/` is git-ignored).
 */

export interface FoundObject extends BucketObject {
  region: string;
  manifestStatus: number | null;
  state?: string;
  progress?: string;
  outputTypes: string[];
}

export interface FoundForma {
  hubs: {
    externalId: string;
    name?: string;
    projects: { externalId: string; name: string; region?: string; jobNumber?: string }[];
  }[];
  hubsNotRead: { externalId: string; name?: string; reason: string }[];
  picked?: SpikeTarget['forma'] & { versionExternalId: string; region: string };
  /** Other Revit versions seen in the project (newest first), for the pass test. */
  others: { versionExternalId: string; path?: string }[];
  error?: string;
}

export interface FindResult {
  buckets: {
    bucketKey: string;
    region: string;
    policyKey?: string;
    listStatus: number;
    truncated: boolean;
  }[];
  bucketListStatus: Record<string, number>;
  objects: FoundObject[];
  forma: FoundForma | null;
}

const REVIT = /\.rvt$/i;

/** A translated object first, an SVF one before an SVF2-only one (its box is readable), a Revit file, the largest. */
export function rankObjects(objects: readonly FoundObject[]): FoundObject[] {
  const score = (o: FoundObject): number =>
    (o.state === 'success' ? 8 : 0) +
    (o.outputTypes.includes('svf') ? 4 : 0) +
    (REVIT.test(o.objectKey) ? 2 : 0);
  return [...objects].sort(
    (a, b) =>
      score(b) - score(a) ||
      (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0) ||
      a.objectKey.localeCompare(b.objectKey),
  );
}

export async function findBuckets(
  http: SpikeHttp,
  source: TokenSource,
  options: {
    regions?: readonly string[];
    maxObjects?: number;
    maxManifests?: number;
    bucket?: string;
  } = {},
): Promise<Pick<FindResult, 'buckets' | 'bucketListStatus' | 'objects'>> {
  const regions = options.regions ?? ['US', 'EMEA'];
  const buckets: FindResult['buckets'] = [];
  const bucketListStatus: Record<string, number> = {};
  const objects: FoundObject[] = [];
  let manifests = 0;
  for (const region of regions) {
    const list = await listBuckets(http, source, region);
    bucketListStatus[region] = list.status;
    for (const bucket of list.buckets) {
      if (options.bucket !== undefined && bucket.bucketKey !== options.bucket) continue;
      const listed = await listObjects(http, source, bucket.bucketKey, options.maxObjects ?? 200);
      buckets.push({
        bucketKey: bucket.bucketKey,
        region,
        ...(bucket.policyKey ? { policyKey: bucket.policyKey } : {}),
        listStatus: listed.status,
        truncated: listed.truncated,
      });
      for (const object of listed.objects) {
        objects.push({ ...object, region, manifestStatus: null, outputTypes: [] });
      }
    }
  }
  // The Revit files' translations first: they are what the spike reads.
  const order = [...objects].sort(
    (a, b) => Number(REVIT.test(b.objectKey)) - Number(REVIT.test(a.objectKey)),
  );
  for (const object of order) {
    if (manifests >= (options.maxManifests ?? 40)) break;
    manifests += 1;
    const state = await translationState(http, source, object.urn, object.region);
    object.manifestStatus = state.status;
    if (state.state) object.state = state.state;
    if (state.progress) object.progress = state.progress;
    object.outputTypes = state.outputTypes;
  }
  return { buckets, bucketListStatus, objects };
}

/** Forma: hubs and projects, and with `project` (a name or an id), the newest Revit version there. */
export async function findForma(
  connector: AutodeskFormaConnector,
  options: { project?: string; maxDepth?: number; maxFiles?: number } = {},
): Promise<FoundForma> {
  const out: FoundForma = { hubs: [], hubsNotRead: [], others: [] };
  const byHub = new Map<string, FoundForma['hubs'][number]>();
  try {
    for await (const page of connector.listProjects()) {
      for (const project of page.projects) {
        let hub = byHub.get(project.hubExternalId);
        if (!hub) {
          hub = {
            externalId: project.hubExternalId,
            ...(project.hubName ? { name: project.hubName } : {}),
            projects: [],
          };
          byHub.set(project.hubExternalId, hub);
          out.hubs.push(hub);
        }
        hub.projects.push({
          externalId: project.externalId,
          name: project.name,
          ...(project.region ? { region: project.region } : {}),
          // Q600: where a project's job number comes from, as the connector reads it today.
          ...(project.jobNumber ? { jobNumber: project.jobNumber } : {}),
        });
      }
      for (const hub of page.hubsNotRead ?? []) out.hubsNotRead.push(hub);
    }
  } catch (error) {
    out.error = `the project list failed: ${describe(error)}`;
    return out;
  }
  if (options.project === undefined) return out;
  const wanted = options.project.trim().toLowerCase();
  const hub = out.hubs.find((one) =>
    one.projects.some(
      (p) => p.externalId === options.project || p.name.trim().toLowerCase() === wanted,
    ),
  );
  const project = hub?.projects.find(
    (p) => p.externalId === options.project || p.name.trim().toLowerCase() === wanted,
  );
  if (!hub || !project) {
    out.error = 'no project of that name or id';
    return out;
  }
  const ref = {
    externalId: project.externalId,
    hubExternalId: hub.externalId,
    ...(project.region ? { region: project.region } : {}),
  };
  const files: { externalId: string; path: string }[] = [];
  try {
    for await (const page of connector.walkFolders(ref, undefined, {
      maxDepth: options.maxDepth ?? 8,
      fileTypes: ['rvt'],
    })) {
      for (const item of page.items) {
        if (item.kind === 'file' && files.length < (options.maxFiles ?? 30)) {
          files.push({ externalId: item.externalId, path: item.path });
        }
      }
      if (files.length >= (options.maxFiles ?? 30)) break;
    }
  } catch (error) {
    out.error = `the folder walk failed: ${describe(error)}`;
    return out;
  }
  const versions: {
    versionExternalId: string;
    path: string;
    itemExternalId: string;
    versionNo: number;
    at: number;
    createdAt?: string;
  }[] = [];
  for (const file of files) {
    try {
      const list = await connector.listVersions({ externalId: file.externalId, project: ref });
      const newest = [...list.versions].sort((a, b) => b.versionNo - a.versionNo)[0];
      if (!newest) continue;
      versions.push({
        versionExternalId: newest.externalId,
        path: file.path,
        itemExternalId: file.externalId,
        versionNo: newest.versionNo,
        at: newest.sourceCreatedAt?.getTime() ?? 0,
        ...(newest.sourceCreatedAt ? { createdAt: newest.sourceCreatedAt.toISOString() } : {}),
      });
    } catch {
      // One file's list failing does not stop the pick.
    }
  }
  versions.sort((a, b) => b.at - a.at);
  const [first, ...rest] = versions;
  if (!first) {
    out.error = 'no Revit file with a version was found';
    return out;
  }
  const region =
    connector.viewableRef({ externalId: first.versionExternalId, project: ref })?.region ?? 'US';
  out.picked = {
    hubExternalId: hub.externalId,
    projectExternalId: project.externalId,
    projectName: project.name,
    itemExternalId: first.itemExternalId,
    path: first.path,
    versionNo: first.versionNo,
    ...(first.createdAt ? { createdAt: first.createdAt } : {}),
    versionExternalId: first.versionExternalId,
    region,
  };
  out.others = rest.map((v) => ({ versionExternalId: v.versionExternalId, path: v.path }));
  return out;
}

/** The target of a bucket object, with another translated one for the pass test. */
export function bucketTarget(
  label: string,
  picked: FoundObject,
  all: readonly FoundObject[],
  now = new Date(),
): SpikeTarget {
  const other = rankObjects(all).find(
    (o) => o.objectId !== picked.objectId && o.manifestStatus === 200,
  );
  return {
    label,
    source: 'bucket',
    urn: picked.urn,
    objectId: picked.objectId,
    region: picked.region,
    bucket: {
      bucketKey: picked.bucketKey,
      objectKey: picked.objectKey,
      ...(picked.sizeBytes !== undefined ? { sizeBytes: picked.sizeBytes } : {}),
    },
    ...(other
      ? {
          other: { urn: other.urn, objectId: other.objectId, why: 'another object of the buckets' },
        }
      : {}),
    writtenAt: now.toISOString(),
  };
}

export function formaTarget(
  label: string,
  forma: FoundForma,
  now = new Date(),
): SpikeTarget | undefined {
  const picked = forma.picked;
  if (!picked) return undefined;
  const { versionExternalId, region, ...rest } = picked;
  const other = forma.others[0];
  return {
    label,
    source: 'forma',
    urn: encodeVersionUrn(versionExternalId),
    objectId: versionExternalId,
    region,
    forma: rest,
    ...(other
      ? {
          other: {
            urn: encodeVersionUrn(other.versionExternalId),
            objectId: other.versionExternalId,
            why: 'another Revit file of the project',
          },
        }
      : {}),
    writtenAt: now.toISOString(),
  };
}

export const targetFile = (label: string, dir = SPIKE_DIR): string =>
  path.join(dir, `${label}.target.json`);

export async function writeTarget(target: SpikeTarget, dir = SPIKE_DIR): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = targetFile(target.label, dir);
  await writeFile(file, `${JSON.stringify(target, null, 2)}\n`);
  return file;
}

/** An error as a short line: its name and code, never Autodesk's answer. */
export function describe(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown; status?: unknown }).code;
    const status = (error as { status?: unknown }).status;
    return [
      error.name,
      typeof code === 'string' ? code : '',
      typeof status === 'number' ? `HTTP ${status}` : '',
    ]
      .filter(Boolean)
      .join(' ');
  }
  return 'unknown error';
}

/** Sizes for people. */
export function megabytes(bytes: number | undefined): string {
  return bytes === undefined ? '—' : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** `--revit-default "<lon>,<lat>;<lon>,<lat>"`. */
export function parseLonLats(value: string | undefined): LonLat[] {
  if (value === undefined) return [];
  return value.split(';').map((pair) => {
    const [lon, lat] = pair.split(',').map((n) => Number(n.trim()));
    if (
      lon === undefined ||
      lat === undefined ||
      !Number.isFinite(lon) ||
      !Number.isFinite(lat) ||
      Math.abs(lon) > 180 ||
      Math.abs(lat) > 90
    ) {
      throw new UsageError(`--revit-default: "${pair}" is not "<lon>,<lat>".`);
    }
    return [lon, lat];
  });
}

/** A target from a URN typed by hand. */
export function targetOfUrn(
  label: string,
  urn: string,
  region: string,
  otherUrn?: string,
): SpikeTarget {
  const clean = urn.replace(/^urn:/, '');
  const objectId = objectIdOf(clean);
  if (!objectId)
    throw new UsageError('--urn: not a base64url URN of an Autodesk object or version.');
  const bucket = bucketObjectOf(objectId);
  const otherId = otherUrn ? objectIdOf(otherUrn.replace(/^urn:/, '')) : undefined;
  if (otherUrn && !otherId) throw new UsageError('--other-urn: not a base64url URN.');
  return {
    label,
    source: bucket ? 'bucket' : 'forma',
    urn: clean,
    objectId,
    region,
    ...(bucket ? { bucket } : {}),
    ...(otherUrn && otherId
      ? {
          other: {
            urn: otherUrn.replace(/^urn:/, ''),
            objectId: otherId,
            why: 'given with --other-urn',
          },
        }
      : {}),
    writtenAt: new Date().toISOString(),
  };
}
