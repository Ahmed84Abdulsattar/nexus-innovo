/**
 * `AutodeskOssConnector`: Revit models that Innovo uploads to Forge, Autodesk Platform Services' object storage (OSS
 * buckets), read for Nexus as a SECOND model source beside Forma (P2-OSS, Ahmed 2026-12-30; ADR 0027). Source system
 * `autodesk_oss`.
 *
 * It implements `ModelSourceConnector` READ-ONLY, like the Forma connector, and reuses that connector's sign-in,
 * transport (budget, bounded reads and tries), manifest, derivative and level data reads, and the shape reader's
 * reads: a bucket file version is read through an `AutodeskFormaConnector` that shares this connector's budget, with
 * the object's id in place of a Forma version id. The one write-like call, the order of a conversion, is NOT here: it
 * is `AutodeskOssTranslator` (`translate-job.ts`), a separate object only the worker's `model-translate` step holds.
 *
 * HOW THE CATALOGUE IS MADE FROM A BUCKET (the key layout of `keys.ts`):
 *
 *   hub (`hubExternalId`)     the bucket (its key), from `AUTODESK_OSS_BUCKETS`
 *   project                   one per job number, the first part of the keys: `<bucket>/<job number>`, with
 *                             `jobNumber` the job number exactly as written (the worker links it, Q490)
 *   top folder                the job number's folder, `<job number>` (a walk of the project starts here)
 *   building folder           `<job number>/<building name>`
 *   file                      one object: its id is the object's own id (`urn:adsk.objects:os.object:...`)
 *   version                   the object's current content: `<object id>#<sha1>`, numbered by its last change
 *                             (`ossVersionNo`), with its size and that time. A changed object is a new version; the
 *                             old one is no longer listed, and the worker retires it (never deletes it)
 *
 * A key that does not fit, and a bucket that cannot be read, are not listed: the last project list remembers them,
 * with a fixed reason (`listingNotShown`), for the run's `notShown[]` lines. Nothing is guessed.
 */

import {
  RequestBudget,
  RequestBudgetExceededError,
  type ConnectorCallOptions,
  type ConnectorHealth,
  type DownloadVersionOptions,
  type ListModelProjectsOptions,
  type ListVersionsOptions,
  type ModelSourceConnector,
  type ModelVersionDetailReader,
  type ModelViewableRefSource,
  type SourceModelFolderRef,
  type SourceModelItem,
  type SourceModelItemPage,
  type SourceModelListingNotShown,
  type SourceModelListingReport,
  type SourceModelProject,
  type SourceModelProjectPage,
  type SourceModelProjectRef,
  type SourceModelVersion,
  type SourceModelVersionDetail,
  type SourceModelVersionList,
  type SourceModelViewableRef,
  type WalkFoldersOptions,
} from '@nexus/connectors-core';
import {
  AutodeskFormaConnector,
  type AutodeskLevelDataRead,
  type AutodeskOutlineRead,
  type AutodeskVersionRef,
  type ReadManifestOptions,
} from '../connector.js';
import {
  AUTODESK_LIMITS,
  OSS_PAGE_LIMIT_MAX,
  autodeskUrls,
  type AutodeskEndpointClass,
} from '../endpoints.js';
import { AutodeskRequestError } from '../errors.js';
import { AutodeskHttp, isKnownRegion } from '../http.js';
import type { AutodeskManifest } from '../mapping.js';
import type { AutodeskSignInClient } from '../sign-in.js';
import {
  OSS_MODEL_FILE_TYPES,
  isSha1,
  ossBuildingNameOf,
  ossObjectIdOfVersion,
  ossTimeMs,
  ossVersionId,
  ossVersionNo,
  parseOssKey,
  splitOssObjectId,
} from './keys.js';
import { AutodeskOssTranslator } from './translate-job.js';

/** `core.source_system.code` of this source (migration 0041). */
export const AUTODESK_OSS_SOURCE_SYSTEM = 'autodesk_oss';

/** More pages than this in one bucket list is not a real answer (100 objects a page: 50,000 objects). */
const MAX_PAGES_PER_BUCKET = 500;
/** Items of one walk page. */
const WALK_PAGE_ITEMS = 200;
/** Most lines the listing keeps of what it could not list; the run's `notShown[]` holds 200 lines anyway. */
const LISTING_NOT_SHOWN_MAX = 200;
/** A bucket key of OSS: 3 to 128 characters of `[-_.a-z0-9]` (the bucket pages). */
const BUCKET_KEY = /^[-_.a-z0-9]{3,128}$/;

export interface AutodeskOssConnectorOptions {
  signIn: AutodeskSignInClient;
  /** The buckets to read (`AUTODESK_OSS_BUCKETS`), by key. At least one. */
  buckets: readonly string[];
  /**
   * The region of the converted copies (`AUTODESK_OSS_REGION`): sent with every Model Derivative call, and the
   * viewer's region of every version. Default `US`, Autodesk's default.
   */
  region?: string;
  fetch?: typeof fetch;
  /** The part of every Autodesk limit Nexus may use: more than 0, at most 1. Default 0.5. */
  budgetShare?: number;
  /**
   * Review M2: the request budget to share instead of one of its own. The worker gives the Forma connector and this
   * one the SAME budget (`createAutodeskRequestBudget`), so the two sources together keep to Nexus's share of each
   * Autodesk limit (Q430, docs/07b section 4). Its share is then set by whoever made it.
   */
  budget?: RequestBudget<AutodeskEndpointClass>;
  timeoutMs?: number;
  maxBudgetWaitMs?: number;
  maxAttempts?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

interface BucketObject {
  objectKey: string;
  objectId: string;
}

/** A project's tree, made from its keys. */
interface ProjectTree {
  jobFolderId: string;
  jobNumber: string;
  folders: Map<string, { id: string; name: string; files: SourceModelItem[] }>;
  topFiles: SourceModelItem[];
}

export class AutodeskOssConnector
  implements
    ModelSourceConnector,
    ModelVersionDetailReader,
    ModelViewableRefSource,
    SourceModelListingReport
{
  readonly sourceSystem = AUTODESK_OSS_SOURCE_SYSTEM;
  /** ONE budget for the source: the bucket reads, the manifest and derivative reads, and the order of a conversion. */
  readonly budget: RequestBudget<AutodeskEndpointClass>;
  /** The one write-like call, for the worker's `model-translate` step only (not a member of the interface). */
  readonly translator: AutodeskOssTranslator;
  readonly buckets: readonly string[];
  readonly region: string;
  /** The client this connector signs in with (the worker shares one with the Forma connector). */
  readonly signIn: AutodeskSignInClient;
  private readonly http: AutodeskHttp;
  /** The Forma connector's reads of what Autodesk made of a file: the manifest, the level data, the outline. */
  private readonly reader: AutodeskFormaConnector;
  private readonly now: () => number;
  private notShown: SourceModelListingNotShown[] = [];

  constructor(options: AutodeskOssConnectorOptions) {
    this.now = options.now ?? Date.now;
    const buckets = [...new Set(options.buckets.map((b) => b.trim()))].filter((b) => b !== '');
    if (buckets.length === 0 || buckets.some((b) => !BUCKET_KEY.test(b))) {
      throw new RangeError('autodesk: a bucket key is 3 to 128 characters of a-z, 0-9, -, _ and .');
    }
    const region = (options.region ?? 'US').trim().toUpperCase();
    if (!isKnownRegion(region)) throw new RangeError('autodesk: not a region Autodesk lists');
    this.buckets = buckets;
    this.region = region;
    this.signIn = options.signIn;
    this.budget =
      options.budget ??
      new RequestBudget<AutodeskEndpointClass>({
        classes: AUTODESK_LIMITS,
        share: options.budgetShare ?? 0.5,
        now: this.now,
      });
    const transport = {
      signIn: options.signIn,
      budget: this.budget,
      // "App only": the bucket pages want a token of the application that owns the bucket.
      grant: 'two_legged' as const,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxBudgetWaitMs !== undefined
        ? { maxBudgetWaitMs: options.maxBudgetWaitMs }
        : {}),
      ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.random ? { random: options.random } : {}),
    };
    this.http = new AutodeskHttp(transport);
    this.reader = new AutodeskFormaConnector({ ...transport, now: this.now });
    this.translator = new AutodeskOssTranslator(this.http, (version, callOptions) =>
      this.readManifest(version, callOptions),
    );
  }

  setMaxBudgetWaitMs(ms: number): void {
    this.http.setMaxBudgetWaitMs(ms);
    this.reader.setMaxBudgetWaitMs(ms);
  }

  /** What the last project list that reached its end could not list, and why. No request. */
  listingNotShown(): readonly SourceModelListingNotShown[] {
    return this.notShown;
  }

  // -------------------------------------------------------------------------------------------------------------
  // ModelSourceConnector
  // -------------------------------------------------------------------------------------------------------------

  async *listProjects(
    options: ListModelProjectsOptions = {},
  ): AsyncIterable<SourceModelProjectPage> {
    const { signal } = options;
    signal?.throwIfAborted();
    const notShown: SourceModelListingNotShown[] = [];
    const say = (line: SourceModelListingNotShown): void => {
      if (notShown.length < LISTING_NOT_SHOWN_MAX) notShown.push(line);
    };
    let complete = true;
    let pending: SourceModelProjectPage | undefined;
    try {
      for (const bucket of this.buckets) {
        let read: { objects: BucketObject[]; invalid: number; attempts: number; cut: boolean };
        try {
          read = await this.listBucket(bucket, undefined, signal);
        } catch (error) {
          // A bucket that is not there, or not this application's: said, and the others are read.
          if (
            error instanceof AutodeskRequestError &&
            (error.code === 'forbidden' || error.code === 'not_found')
          ) {
            say({ name: bucket, reason: 'bucket_not_readable' });
            complete = false;
            continue;
          }
          throw error;
        }
        if (read.cut) complete = false;
        const jobs = new Map<string, SourceModelProject>();
        for (const object of read.objects) {
          const key = parseOssKey(object.objectKey);
          if (!key.ok) {
            say({ name: object.objectKey, reason: key.reason });
            continue;
          }
          if (!jobs.has(key.jobNumber)) {
            jobs.set(key.jobNumber, {
              externalId: `${bucket}/${key.jobNumber}`,
              hubExternalId: bucket,
              hubName: bucket,
              name: key.jobNumber,
              region: this.region,
              jobNumber: key.jobNumber,
            });
          }
        }
        for (const line of severalModels(read.objects)) say(line);
        if (pending) yield pending;
        pending = {
          projects: [...jobs.values()],
          last: false,
          complete: false,
          invalidRows: read.invalid,
          attempts: read.attempts,
        };
        if (read.invalid > 0) complete = false;
      }
    } catch (error) {
      if (pending) yield pending;
      throw error;
    }
    this.notShown = notShown;
    yield {
      ...(pending ?? { projects: [], invalidRows: 0, attempts: 0 }),
      last: true,
      complete,
    };
  }

  async *walkFolders(
    project: SourceModelProjectRef,
    from?: SourceModelFolderRef,
    options: WalkFoldersOptions = {},
  ): AsyncIterable<SourceModelItemPage> {
    const { maxDepth, signal } = options;
    if (maxDepth !== undefined && !(Number.isInteger(maxDepth) && maxDepth >= 1)) {
      throw new RangeError('maxDepth must be a whole number, 1 or more');
    }
    signal?.throwIfAborted();
    const fileTypes = options.fileTypes?.map((t) => t.toLowerCase());
    const bucket = project.hubExternalId;
    const jobNumber = project.externalId.startsWith(`${bucket}/`)
      ? project.externalId.slice(bucket.length + 1)
      : undefined;
    if (jobNumber === undefined || jobNumber === '' || jobNumber.includes('/')) {
      throw new AutodeskRequestError('oss_objects', 'not_found');
    }
    const read = await this.listBucket(bucket, `${jobNumber}/`, signal);
    const tree = treeOf(bucket, jobNumber, read.objects);
    const wanted = (item: SourceModelItem): boolean =>
      fileTypes === undefined || (item.fileType !== undefined && fileTypes.includes(item.fileType));

    const items: SourceModelItem[] = [];
    const completed: string[] = [];
    let cutByDepth = false;
    const building = (
      folder: { id: string; name: string; files: SourceModelItem[] },
      depth: number,
    ) => {
      // The folder is on `depth`; its files are one level below.
      if (maxDepth !== undefined && depth >= maxDepth) {
        cutByDepth = true;
        return;
      }
      items.push(...folder.files.filter(wanted));
      completed.push(folder.id);
    };
    if (from === undefined) {
      items.push({
        externalId: tree.jobFolderId,
        kind: 'folder',
        name: jobNumber,
        path: jobNumber,
      });
      if (maxDepth !== undefined && maxDepth <= 1) {
        cutByDepth = true;
      } else {
        items.push(...tree.topFiles.filter(wanted));
        for (const folder of tree.folders.values()) items.push(folderItem(tree, folder));
        completed.push(tree.jobFolderId);
        for (const folder of tree.folders.values()) building(folder, 2);
      }
    } else if (from.folderExternalId === tree.jobFolderId) {
      items.push(...tree.topFiles.filter(wanted));
      for (const folder of tree.folders.values()) items.push(folderItem(tree, folder));
      completed.push(tree.jobFolderId);
      for (const folder of tree.folders.values()) building(folder, 1);
    } else {
      const folder = [...tree.folders.values()].find((f) => f.id === from.folderExternalId);
      if (!folder) throw new AutodeskRequestError('oss_objects', 'not_found');
      items.push(...folder.files.filter(wanted));
      completed.push(folder.id);
    }
    const pages = Math.max(1, Math.ceil(items.length / WALK_PAGE_ITEMS));
    for (let page = 0; page < pages; page += 1) {
      const last = page === pages - 1;
      const chunk = items.slice(page * WALK_PAGE_ITEMS, (page + 1) * WALK_PAGE_ITEMS);
      // Every folder is said to be finished on the last page: no item of it comes after.
      yield {
        items: chunk,
        completedFolders: last ? completed : [],
        last,
        complete: last && !cutByDepth && !read.cut && read.invalid === 0,
        invalidRows: last ? read.invalid : 0,
        attempts: page === 0 ? read.attempts : 0,
        ...(last && cutByDepth ? { incompleteReason: 'max_depth' } : {}),
        ...(last && read.cut ? { incompleteReason: 'page_cap' } : {}),
      };
    }
  }

  /**
   * The version of one object: its current content. One read of the object's details (sha1, size, last change).
   * The list holds one version, or none and one skipped row when the answer cannot number it.
   */
  async listVersions(
    item: { externalId: string; project: SourceModelProjectRef },
    options: ListVersionsOptions = {},
  ): Promise<SourceModelVersionList> {
    options.signal?.throwIfAborted();
    const object = splitOssObjectId(item.externalId);
    if (!object) throw new AutodeskRequestError('oss_object', 'not_found');
    const answer = await this.http.getJson<{
      sha1?: unknown;
      size?: unknown;
      lastModifiedDate?: unknown;
    }>(
      autodeskUrls.objectDetails(object.bucketKey, object.objectKey),
      this.call('oss_object', options.signal),
    );
    const { sha1, size, lastModifiedDate } = answer.body ?? {};
    const at = ossTimeMs(lastModifiedDate);
    const versionNo = at === undefined ? undefined : ossVersionNo(at);
    if (!isSha1(sha1) || versionNo === undefined || at === undefined) {
      return { versions: [], skippedInvalid: 1, attempts: answer.attempts };
    }
    const version: SourceModelVersion = {
      externalId: ossVersionId(item.externalId, sha1.toLowerCase()),
      versionNo,
      sourceCreatedAt: new Date(at),
      ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0
        ? { sizeBytes: size }
        : {}),
    };
    return { versions: [version], skippedInvalid: 0, attempts: answer.attempts };
  }

  /** The object's bytes as uploaded (the Revit file), through the Forma connector's stored-file read. */
  async downloadVersion(
    version: { externalId: string; project: SourceModelProjectRef },
    options: DownloadVersionOptions,
  ): Promise<NodeJS.ReadableStream> {
    options.signal?.throwIfAborted();
    const objectId = ossObjectIdOfVersion(version.externalId);
    const object = objectId === undefined ? undefined : splitOssObjectId(objectId);
    if (!object) throw new AutodeskRequestError('storage', 'not_found');
    return this.reader.downloadStoredObject(object, options);
  }

  /** One cheap read per bucket: its first object. Never throws for "Autodesk is down". */
  async health(options: ConnectorCallOptions = {}): Promise<ConnectorHealth> {
    options.signal?.throwIfAborted();
    try {
      for (const bucket of this.buckets) {
        await this.http.getJson(
          autodeskUrls.bucketObjects(bucket, 1),
          this.call('oss_objects', options.signal),
        );
      }
      return { ok: true, checkedAt: new Date(this.now()) };
    } catch (error) {
      options.signal?.throwIfAborted();
      const code =
        error instanceof AutodeskRequestError
          ? error.code
          : error instanceof RequestBudgetExceededError
            ? 'rate_limited'
            : 'unreachable';
      return { ok: false, checkedAt: new Date(this.now()), code };
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // What Autodesk made of a version: the Forma connector's reads, on the object's id (the viewer's urn).
  // -------------------------------------------------------------------------------------------------------------

  readManifest(
    version: AutodeskVersionRef,
    options: ConnectorCallOptions = {},
  ): Promise<AutodeskManifest & { attempts: number }> {
    return this.reader.readManifest(this.objectRef(version), options);
  }

  readLevelData(
    version: AutodeskVersionRef,
    options: ReadManifestOptions = {},
  ): Promise<AutodeskLevelDataRead> {
    return this.reader.readLevelData(this.objectRef(version), options);
  }

  readOutline(
    version: AutodeskVersionRef,
    options: ReadManifestOptions = {},
  ): Promise<AutodeskOutlineRead> {
    return this.reader.readOutline(this.objectRef(version), options);
  }

  readVersionDetail(
    version: AutodeskVersionRef,
    options: ConnectorCallOptions = {},
  ): Promise<SourceModelVersionDetail> {
    return this.reader.readVersionDetail(this.objectRef(version), options);
  }

  /** The viewer's urn of a version is the OBJECT's (`encodeVersionUrn` of its id), in this source's region. */
  viewableRef(version: AutodeskVersionRef): SourceModelViewableRef | undefined {
    const objectId = ossObjectIdOfVersion(version.externalId);
    if (objectId === undefined) return undefined;
    return this.reader.viewableRef(this.objectRef(version));
  }

  /** A version of this source as the Forma reads take it: the object's id, the project's region. */
  private objectRef(version: AutodeskVersionRef): AutodeskVersionRef {
    const objectId = ossObjectIdOfVersion(version.externalId);
    if (objectId === undefined) throw new AutodeskRequestError('manifest', 'not_found');
    return { externalId: objectId, project: version.project };
  }

  /** Every object of a bucket whose key begins with `prefix`, page by page (`startAt` the last key read). */
  private async listBucket(
    bucket: string,
    prefix: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ objects: BucketObject[]; invalid: number; attempts: number; cut: boolean }> {
    const objects: BucketObject[] = [];
    const seen = new Set<string>();
    let invalid = 0;
    let attempts = 0;
    let startAt: string | undefined;
    for (let page = 0; ; page += 1) {
      if (page >= MAX_PAGES_PER_BUCKET) return { objects, invalid, attempts, cut: true };
      const answer = await this.http.getJson<{ items?: unknown; next?: unknown }>(
        autodeskUrls.bucketObjects(bucket, OSS_PAGE_LIMIT_MAX, {
          ...(prefix !== undefined ? { beginsWith: prefix } : {}),
          ...(startAt !== undefined ? { startAt } : {}),
        }),
        this.call('oss_objects', signal),
      );
      attempts += answer.attempts;
      const rows = Array.isArray(answer.body?.items) ? (answer.body.items as unknown[]) : undefined;
      if (rows === undefined) throw new AutodeskRequestError('oss_objects', 'invalid_answer');
      const startedAt = startAt;
      for (const row of rows) {
        // The next page starts after the last row of this one, valid or not (review L6): a row that cannot be read
        // is counted once, never again on the next page.
        const rowKey = keyOfRow(row);
        if (rowKey !== undefined && (startAt === undefined || rowKey > startAt)) startAt = rowKey;
        const object = bucketObjectOf(row, bucket);
        if (!object) {
          invalid += 1;
          continue;
        }
        if (prefix !== undefined && !object.objectKey.startsWith(prefix)) continue;
        if (seen.has(object.objectKey)) continue;
        seen.add(object.objectKey);
        objects.push(object);
      }
      // Only whether a next page exists is read: the address it gives is never followed.
      const more = typeof answer.body?.next === 'string' && answer.body.next !== '';
      if (!more) return { objects, invalid, attempts, cut: false };
      // A next page that would start where this one did: not a real answer, and never a loop.
      if (startAt === startedAt) return { objects, invalid, attempts, cut: true };
    }
  }

  private call(
    endpointClass: AutodeskEndpointClass,
    signal: AbortSignal | undefined,
  ): { endpointClass: AutodeskEndpointClass; signal?: AbortSignal } {
    return { endpointClass, ...(signal ? { signal } : {}) };
  }
}

/** The key of a list row, when it has one: where the next page starts. */
function keyOfRow(row: unknown): string | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const { objectKey } = row as Record<string, unknown>;
  return typeof objectKey === 'string' && objectKey !== '' ? objectKey : undefined;
}

/**
 * One row of a bucket list, as the reference names its fields. The object's id must be the one of its key, raw or
 * URL-encoded (review L6; which one Autodesk gives is checked on the first real run, Q843). The id is kept as
 * Autodesk gave it: it is the viewer's urn. A key too long or of other characters is NOT dropped here: the listing
 * says why it is not shown (`object_key_not_scopable`).
 */
function bucketObjectOf(row: unknown, bucket: string): BucketObject | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const { objectKey, objectId, bucketKey } = row as Record<string, unknown>;
  if (typeof objectKey !== 'string' || typeof objectId !== 'string') return undefined;
  if (bucketKey !== undefined && bucketKey !== bucket) return undefined;
  const split = splitOssObjectId(objectId);
  if (!split || split.bucketKey !== bucket || split.objectKey !== objectKey) return undefined;
  return { objectKey, objectId };
}

/** The building folders that hold more than one model file: each of those keys is a line. */
function severalModels(objects: readonly BucketObject[]): SourceModelListingNotShown[] {
  // By building, not by folder (review re-check): a building folder, and a model at the job's top named like a
  // building (`J-1/Villa.rvt` and `J-1/Villa.ifc` are both the building "Villa"), name ONE building.
  const byBuilding = new Map<string, string[]>();
  for (const object of objects) {
    const key = parseOssKey(object.objectKey);
    if (!key.ok || key.fileType === undefined || !OSS_MODEL_FILE_TYPES.includes(key.fileType)) {
      continue;
    }
    const building = ossBuildingNameOf(object.objectKey);
    if (building === undefined) continue;
    const id = `${key.jobNumber}/${building}`;
    byBuilding.set(id, [...(byBuilding.get(id) ?? []), object.objectKey]);
  }
  return [...byBuilding.values()]
    .filter((keys) => keys.length > 1)
    .flat()
    .map((name) => ({ name, reason: 'several_models_for_building' as const }));
}

/** The tree of one job number's keys. A model file of a building folder that holds several is left out. */
function treeOf(bucket: string, jobNumber: string, objects: readonly BucketObject[]): ProjectTree {
  const several = new Set(severalModels(objects).map((line) => line.name));
  const jobFolderId = `${bucket}/${jobNumber}/`;
  const tree: ProjectTree = { jobFolderId, jobNumber, folders: new Map(), topFiles: [] };
  for (const object of objects) {
    const key = parseOssKey(object.objectKey);
    if (!key.ok || key.jobNumber !== jobNumber || several.has(object.objectKey)) continue;
    const file = (parentExternalId: string, path: string): SourceModelItem => ({
      externalId: object.objectId,
      parentExternalId,
      kind: 'file',
      name: key.fileName,
      path,
      ...(key.fileType !== undefined ? { fileType: key.fileType } : {}),
    });
    if (key.folder === undefined) {
      tree.topFiles.push(file(jobFolderId, object.objectKey));
      continue;
    }
    const id = `${bucket}/${jobNumber}/${key.folder}/`;
    let folder = tree.folders.get(key.folder);
    if (!folder) {
      folder = { id, name: key.folder, files: [] };
      tree.folders.set(key.folder, folder);
    }
    folder.files.push(file(id, object.objectKey));
  }
  return tree;
}

function folderItem(tree: ProjectTree, folder: { id: string; name: string }): SourceModelItem {
  return {
    externalId: folder.id,
    parentExternalId: tree.jobFolderId,
    kind: 'folder',
    name: folder.name,
    path: `${tree.jobNumber}/${folder.name}`,
  };
}
