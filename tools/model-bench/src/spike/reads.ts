import {
  AUTODESK_API_ORIGIN,
  REGION_HEADER_MODEL_DERIVATIVE,
  autodeskUrls,
  encodeVersionUrn,
} from '../../../../packages/connectors/autodesk-forma/src/endpoints.js';
import type { TokenSource } from './tokens.js';

/**
 * THE SPIKE'S OWN READS (P2-41a-PREP): what the connector does not read, by GET only, through the recording `fetch`
 * (`recorder.ts`, which refuses anything else): the buckets and their objects, the translation state of each, the
 * Model Derivative metadata (the object tree and a few objects' properties: are there rooms, and a boundary?), and the
 * pass tests of a one-file token. The model itself is read by the connector (`measure.ts`).
 *
 * Autodesk's answer is never put into an error, a log line or a file except the raw derivative files of the model
 * itself; only the step and the status are.
 */

export interface GetAnswer {
  status: number;
  body: unknown;
}

export interface SpikeHttp {
  fetch: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** One GET of Autodesk's API host with a token of `source`. A 401 asks for a new token once. */
export async function spikeGet(
  http: SpikeHttp,
  source: TokenSource,
  url: string,
  options: { scopes?: readonly string[]; region?: string; timeoutMs?: number } = {},
): Promise<GetAnswer> {
  if (!url.startsWith(`${AUTODESK_API_ORIGIN}/`)) {
    throw new Error("The spike reads only from Autodesk's API host.");
  }
  let rejected: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await source.getToken({
      scopes: options.scopes ?? ['data:read'],
      ...(rejected !== undefined ? { rejectedToken: rejected } : {}),
    });
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${token.accessToken}`,
    };
    if (options.region !== undefined && options.region !== 'US') {
      headers[REGION_HEADER_MODEL_DERIVATIVE] = options.region;
    }
    const response = await http.fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
    });
    if (response.status === 401 && attempt === 0) {
      await response.arrayBuffer().catch(() => undefined);
      rejected = token.accessToken;
      continue;
    }
    const text = await response.text().catch(() => '');
    let body: unknown = null;
    try {
      body = text === '' ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: response.status, body };
  }
  return { status: 401, body: null };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

// ---------------------------------------------------------------------------------------------------------------
// The buckets of the application (the main route): Innovo uploads its models there and Autodesk keeps them
// translated. https://aps.autodesk.com/en/docs/data/v2/reference/http/buckets-GET/ and
// https://aps.autodesk.com/en/docs/data/v2/reference/http/buckets-:bucketKey-objects-GET/
// ---------------------------------------------------------------------------------------------------------------

export interface BucketObject {
  bucketKey: string;
  objectKey: string;
  objectId: string;
  urn: string;
  sizeBytes?: number;
}

export interface BucketListing {
  bucketKey: string;
  region: string;
  policyKey?: string;
  objects: BucketObject[];
  /** More objects than were listed. */
  truncated: boolean;
}

const PAGE = 100;

/** The `startAt` of a `next` address: only the value is read, the address itself is never followed. */
function startAtOf(next: unknown): string | undefined {
  const address = text(next);
  if (!address) return undefined;
  try {
    return new URL(address, AUTODESK_API_ORIGIN).searchParams.get('startAt') ?? undefined;
  } catch {
    return undefined;
  }
}

export async function listBuckets(
  http: SpikeHttp,
  source: TokenSource,
  region: string,
  maxBuckets = 200,
): Promise<{ status: number; buckets: { bucketKey: string; policyKey?: string }[] }> {
  const buckets: { bucketKey: string; policyKey?: string }[] = [];
  let startAt: string | undefined;
  for (let page = 0; page < 20 && buckets.length < maxBuckets; page++) {
    const query = new URLSearchParams({ region, limit: String(PAGE) });
    if (startAt) query.set('startAt', startAt);
    const answer = await spikeGet(http, source, `${AUTODESK_API_ORIGIN}/oss/v2/buckets?${query}`, {
      scopes: ['bucket:read'],
    });
    if (answer.status !== 200 || !isRecord(answer.body)) return { status: answer.status, buckets };
    for (const item of Array.isArray(answer.body.items) ? answer.body.items : []) {
      const bucketKey = isRecord(item) ? text(item.bucketKey) : undefined;
      if (!bucketKey) continue;
      const policyKey = isRecord(item) ? text(item.policyKey) : undefined;
      buckets.push({ bucketKey, ...(policyKey ? { policyKey } : {}) });
    }
    startAt = startAtOf(answer.body.next);
    if (!startAt) break;
  }
  return { status: 200, buckets };
}

export async function listObjects(
  http: SpikeHttp,
  source: TokenSource,
  bucketKey: string,
  maxObjects: number,
): Promise<{ status: number; objects: BucketObject[]; truncated: boolean }> {
  const objects: BucketObject[] = [];
  let startAt: string | undefined;
  for (let page = 0; page < 50; page++) {
    const query = new URLSearchParams({ limit: String(PAGE) });
    if (startAt) query.set('startAt', startAt);
    const answer = await spikeGet(
      http,
      source,
      `${AUTODESK_API_ORIGIN}/oss/v2/buckets/${encodeURIComponent(bucketKey)}/objects?${query}`,
      { scopes: ['bucket:read', 'data:read'] },
    );
    if (answer.status !== 200 || !isRecord(answer.body)) {
      return { status: answer.status, objects, truncated: false };
    }
    for (const item of Array.isArray(answer.body.items) ? answer.body.items : []) {
      if (!isRecord(item)) continue;
      const objectKey = text(item.objectKey);
      const objectId =
        text(item.objectId) ??
        (objectKey ? `urn:adsk.objects:os.object:${bucketKey}/${objectKey}` : undefined);
      if (!objectKey || !objectId) continue;
      if (objects.length >= maxObjects) return { status: 200, objects, truncated: true };
      const size =
        typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : undefined;
      objects.push({
        bucketKey,
        objectKey,
        objectId,
        urn: encodeVersionUrn(objectId),
        ...(size !== undefined ? { sizeBytes: size } : {}),
      });
    }
    startAt = startAtOf(answer.body.next);
    if (!startAt) break;
  }
  return { status: 200, objects, truncated: false };
}

/** The translation state of one URN: the manifest's status and its outputs. 404: never translated. */
export async function translationState(
  http: SpikeHttp,
  source: TokenSource,
  urn: string,
  region: string,
): Promise<{ status: number; state?: string; progress?: string; outputTypes: string[] }> {
  const answer = await spikeGet(http, source, autodeskUrls.manifest(urn), { region });
  if (answer.status !== 200 || !isRecord(answer.body))
    return { status: answer.status, outputTypes: [] };
  const outputTypes = (Array.isArray(answer.body.derivatives) ? answer.body.derivatives : [])
    .map((d) => (isRecord(d) ? text(d.outputType) : undefined))
    .filter((t): t is string => t !== undefined);
  const state = text(answer.body.status);
  const progress = text(answer.body.progress);
  return {
    status: 200,
    ...(state ? { state } : {}),
    ...(progress ? { progress } : {}),
    outputTypes: [...new Set(outputTypes)],
  };
}

/** A bucket object id, split. Undefined for anything else (a Forma version id). */
export function bucketObjectOf(
  objectId: string,
): { bucketKey: string; objectKey: string } | undefined {
  const match = /^urn:adsk\.objects:os\.object:([^/]+)\/(.+)$/.exec(objectId);
  return match?.[1] && match[2] ? { bucketKey: match[1], objectKey: match[2] } : undefined;
}

/** The object id a URN encodes, when it is plain base64url text. */
export function objectIdOf(urn: string): string | undefined {
  const clean = urn.replace(/^urn:/, '');
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(clean)) return undefined;
  const decoded = Buffer.from(clean, 'base64url').toString('utf8');
  return /^urn:adsk\.[a-z]+:[A-Za-z0-9._:\-/?=%+ ]+$/.test(decoded) ? decoded : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// The Model Derivative metadata: GETs that start no job (they may answer 202 while Autodesk prepares them).
// https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/metadata/urn-metadata-GET/
// https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/metadata/urn-metadata-guid-GET/
// https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/metadata/urn-metadata-guid-properties-GET/
// ---------------------------------------------------------------------------------------------------------------

const ROOM_LIKE = /room|area|space/i;
/** A property whose name says it could hold a shape. A perimeter or an area is a number, not a boundary. */
const BOUNDARY_LIKE = /boundar|outline|polygon|vertic|loop|contour|footprint|geometry/i;

interface TreeNode {
  objectid?: unknown;
  name?: unknown;
  objects?: unknown;
}

function leavesOf(node: TreeNode, into: number[], limit: number, depth = 0): void {
  if (into.length >= limit || depth > 64) return;
  const children = Array.isArray(node.objects) ? (node.objects as TreeNode[]) : [];
  if (children.length === 0) {
    if (typeof node.objectid === 'number') into.push(node.objectid);
    return;
  }
  for (const child of children) leavesOf(child, into, limit, depth + 1);
}

function countLeaves(node: TreeNode, depth = 0): number {
  if (depth > 64) return 0;
  const children = Array.isArray(node.objects) ? (node.objects as TreeNode[]) : [];
  if (children.length === 0) return 1;
  return children.reduce((sum, child) => sum + countLeaves(child, depth + 1), 0);
}

export interface RoomsRead {
  checked: boolean;
  reason?: string;
  categories: { name: string; count: number }[];
  roomLike: { name: string; count: number; propertyNames: string[] }[];
  boundaryProperties: string[];
}

/** Whether the model's metadata lists rooms, areas or spaces, and whether any property could hold a boundary. */
export async function readRooms(
  http: SpikeHttp,
  source: TokenSource,
  urn: string,
  region: string,
  options: { tries?: number; waitMs?: number } = {},
): Promise<RoomsRead> {
  const base = `${AUTODESK_API_ORIGIN}/modelderivative/v2/designdata/${encodeURIComponent(urn)}/metadata`;
  const sleep =
    http.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const none = (reason: string): RoomsRead => ({
    checked: false,
    reason,
    categories: [],
    roomLike: [],
    boundaryProperties: [],
  });
  const list = await spikeGet(http, source, base, { region });
  const views =
    isRecord(list.body) && isRecord(list.body.data) && Array.isArray(list.body.data.metadata)
      ? list.body.data.metadata.filter(isRecord)
      : [];
  if (list.status !== 200 || views.length === 0)
    return none(`the metadata list answered ${list.status}`);
  const threeD = views.filter((view) => view.role === '3d');
  const view = threeD.find((one) => one.isMasterView === true) ?? threeD[0];
  const guid = view ? text(view.guid) : undefined;
  if (!guid) return none('the metadata lists no 3D view');

  // The object tree: 202 while Autodesk prepares it.
  let tree: TreeNode | undefined;
  for (let attempt = 0; attempt < (options.tries ?? 6); attempt++) {
    const answer = await spikeGet(http, source, `${base}/${encodeURIComponent(guid)}`, {
      region,
      timeoutMs: 120_000,
    });
    if (answer.status === 200 && isRecord(answer.body) && isRecord(answer.body.data)) {
      const objects = answer.body.data.objects;
      tree = Array.isArray(objects) && isRecord(objects[0]) ? (objects[0] as TreeNode) : undefined;
      break;
    }
    if (answer.status !== 202) return none(`the object tree answered ${answer.status}`);
    await sleep(options.waitMs ?? 5_000);
  }
  if (!tree) return none('the object tree was still being prepared');
  const top = Array.isArray(tree.objects) ? (tree.objects as TreeNode[]) : [];
  const categories = top
    .map((node) => ({ name: text(node.name) ?? '(no name)', count: countLeaves(node), node }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const roomLike: RoomsRead['roomLike'] = [];
  const boundary = new Set<string>();
  for (const category of categories.filter((one) => ROOM_LIKE.test(one.name)).slice(0, 4)) {
    const ids: number[] = [];
    leavesOf(category.node, ids, 3);
    const names = new Set<string>();
    for (const id of ids) {
      const answer = await spikeGet(
        http,
        source,
        `${base}/${encodeURIComponent(guid)}/properties?objectid=${id}`,
        { region, timeoutMs: 120_000 },
      );
      const collection =
        isRecord(answer.body) &&
        isRecord(answer.body.data) &&
        Array.isArray(answer.body.data.collection)
          ? answer.body.data.collection.filter(isRecord)
          : [];
      for (const object of collection) {
        const groups = isRecord(object.properties) ? object.properties : {};
        for (const [group, values] of Object.entries(groups)) {
          if (!isRecord(values)) continue;
          for (const name of Object.keys(values)) {
            const full = `${group}/${name}`;
            names.add(full);
            if (BOUNDARY_LIKE.test(name)) boundary.add(full);
          }
        }
      }
    }
    roomLike.push({ name: category.name, count: category.count, propertyNames: [...names].sort() });
  }
  return {
    checked: true,
    categories: categories.map(({ name, count }) => ({ name, count })),
    roomLike,
    boundaryProperties: [...boundary].sort(),
  };
}
