/**
 * `AutodeskFormaConnector`: the BIM team's own storage, Autodesk Forma (and BIM 360), read through Autodesk
 * Platform Services. It implements `ModelSourceConnector` (ADR 0018, ADR 0020 decision 5) and adds the reads of
 * ADR 0025 and ADR 0026: a version's existing manifest, its level data, its georeference, its outline and its rooms.
 *
 * READ-ONLY. Every request is a GET with a `data:read` token. No method writes to Autodesk and none starts a
 * conversion: the connector reads what Forma has already made (`test/no-write.test.ts`).
 *
 * The addresses and limits are in `endpoints.ts`, the mapping in `mapping.ts`, the sign-in in `sign-in.ts`.
 */

import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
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
  type SourceModelFolderRef,
  type SourceModelItem,
  type SourceModelItemPage,
  type ModelViewableRefSource,
  type SourceModelProject,
  type SourceModelHubNotRead,
  type SourceModelProjectPage,
  type SourceModelProjectRef,
  type SourceModelVersion,
  type SourceModelVersionDetail,
  type SourceModelVersionList,
  type SourceModelViewableRef,
  type WalkFoldersOptions,
} from '@nexus/connectors-core';
import {
  AUTODESK_LIMITS,
  PAGE_LIMIT_MAX,
  autodeskUrls,
  encodeVersionUrn,
  type AutodeskEndpointClass,
} from './endpoints.js';
import { AutodeskRequestError, SourceFileTooLargeError } from './errors.js';
import { readCapped } from './body.js';
import { AutodeskHttp, isKnownRegion, type AutodeskCall } from './http.js';
import {
  MANIFEST_STATE_DONE,
  hasNextPage,
  isHidden,
  isListAnswer,
  mapHub,
  mapItem,
  mapLevelData,
  mapManifest,
  mapProject,
  mapSvfMetadata,
  mapVersion,
  mapVersionDetail,
  resourceOf,
  rowsOf,
  storageOf,
  tipVersionsOf,
  type AutodeskGeoreference,
  type AutodeskHub,
  type AutodeskLevelData,
  type AutodeskManifest,
  type AutodeskStorage,
  type AutodeskSvfMetadata,
  type Triple,
} from './mapping.js';
import type { AutodeskSignInClient } from './sign-in.js';
import { ZipReadError, readZipEntry } from './zip.js';

/** `core.source_system.code` of this source (05 section 8.6a). */
export const AUTODESK_FORMA_SOURCE_SYSTEM = 'autodesk_forma';

export interface AutodeskFormaConnectorOptions {
  signIn: AutodeskSignInClient;
  /** For tests: the transport. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /**
   * The part of every Autodesk limit Nexus may use (`bim.source_budget_share`): more than 0, at most 1.
   * Default 0.5. The quota is the whole organisation's.
   */
  budgetShare?: number;
  /** Rows asked per page, 1 to 200. Default 200. */
  pageLimit?: number;
  /** One request is given up after this long. Default 30 s. */
  timeoutMs?: number;
  /** How long a request may wait for room in the budget, also after a 429. Default 0: never wait. */
  maxBudgetWaitMs?: number;
  /** Tries of one request on 5xx or a network error. Default 3. */
  maxAttempts?: number;
  /** The largest `AECModelData.json` that is read. Default 32 MB. */
  maxLevelDataBytes?: number;
  /** The largest `.svf` pack that is read for the bounding box. Default 16 MB (it is a few KB to a few MB). */
  maxSvfBytes?: number;
  /** A stored file's stream that gives no byte for this long is ended with the code `timeout`. Default 60 s. */
  streamIdleTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  /**
   * P2-OSS: a request budget to share instead of one of its own (the Forge bucket connector reads manifests through
   * this class and keeps ONE budget for its source). Its share is then set by whoever made it.
   */
  budget?: RequestBudget<AutodeskEndpointClass>;
  /** P2-OSS: which token the reads carry (`AutodeskHttpOptions.grant`). Default `service_account`. */
  grant?: 'service_account' | 'two_legged';
}

/** One file version, as `listVersions` named it. */
export interface AutodeskVersionRef {
  externalId: string;
  project: SourceModelProjectRef;
}

export interface ReadManifestOptions extends ConnectorCallOptions {
  /** A manifest of this version that was just read, so it is not asked for again. */
  manifest?: AutodeskManifest;
}

/** Why a read gave nothing. Fixed codes, for logs and `sync_run.details`. */
export type AutodeskNothingReason =
  /** Autodesk holds no manifest of this version: it has not converted it. Nothing is started; the version waits. */
  | 'no_manifest'
  /** The conversion is not finished (or failed). Nothing is started. */
  | 'not_converted'
  /** The manifest lists no level data file (the file is not a Revit model, or the conversion made none). */
  | 'no_level_data'
  /** The level data carries no georeference fields. */
  | 'no_georeference'
  /** The manifest lists no 3D viewable. */
  | 'no_3d_viewable'
  /**
   * The model was converted to SVF2 only, and "You cannot download 3D SVF2 derivatives" (the manifest page), so its
   * bounding box cannot be read by a documented read. Q493 and Q505.
   */
  | 'svf2_not_downloadable'
  /** The manifest lists an SVF conversion, and its 3D viewable names no `.svf` graphics file (urn or mime). */
  | 'no_graphics_pack'
  /** The SVF pack was read and holds no usable bounding box (or is not the pack that was expected). */
  | 'no_bounding_box'
  /** No data that can be read without starting a job exposes it. */
  | 'not_exposed';

export type AutodeskLevelDataRead =
  | ({ found: true; attempts: number } & AutodeskLevelData)
  | { found: false; reason: AutodeskNothingReason; attempts: number };

export type AutodeskGeoreferenceRead =
  | { found: true; georeference: AutodeskGeoreference; attempts: number }
  | { found: false; reason: AutodeskNothingReason; attempts: number };

/**
 * The building's outline. The only kind read without a job is the model's bounding box (05 section 7.2a,
 * candidate 1), stored as what it is (`footprint_kind = 'bounding_box'`). It comes from the `metadata.json` of an
 * SVF conversion, with what that file says about where the model is. VERIFY IN P2-41a (Q505, Q504).
 */
export type AutodeskOutlineRead =
  | {
      found: true;
      kind: 'bounding_box';
      /** Model coordinates, as reported, in `distanceUnit`. */
      min: Triple;
      max: Triple;
      /** As reported (for example `foot`). Absent when the file gives none: the box then has no known unit. */
      distanceUnit?: string;
      /** What the same file says about the model's place: passed on as reported, never worked out here. */
      placement: Omit<AutodeskSvfMetadata, 'boundingBox' | 'distanceUnit'>;
      /** The 3D viewable the box was read from. */
      viewableGuid: string;
      attempts: number;
    }
  | { found: false; reason: AutodeskNothingReason; attempts: number };

/** One room or area of the model, when the data exposes them. */
export interface AutodeskRoom {
  name: string;
  levelName?: string;
}

export type AutodeskRoomsRead =
  | { found: true; rooms: AutodeskRoom[]; attempts: number }
  | { found: false; reason: AutodeskNothingReason; attempts: number };

/** More pages than this in one list is not a real answer. */
const MAX_PAGES_PER_LIST = 500;

function assertMaxDepth(maxDepth: number | undefined): void {
  if (maxDepth !== undefined && !(Number.isInteger(maxDepth) && maxDepth >= 1)) {
    throw new RangeError('maxDepth must be a whole number, 1 or more');
  }
}

export class AutodeskFormaConnector
  implements ModelSourceConnector, ModelVersionDetailReader, ModelViewableRefSource
{
  readonly sourceSystem = AUTODESK_FORMA_SOURCE_SYSTEM;
  /**
   * The request budget, one set of limits per endpoint class. The job stores `budget.snapshot()` in
   * `integration.cursor` and gives it back with `budget.restore()` after a restart (docs/07b section 4).
   */
  readonly budget: RequestBudget<AutodeskEndpointClass>;
  /** The client this connector signs in with (the worker shares one between its two Autodesk sources). */
  readonly signIn: AutodeskSignInClient;
  private readonly http: AutodeskHttp;
  private readonly pageLimit: number;
  private readonly maxLevelDataBytes: number;
  private readonly maxSvfBytes: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly now: () => number;

  constructor(options: AutodeskFormaConnectorOptions) {
    this.now = options.now ?? Date.now;
    this.signIn = options.signIn;
    this.budget =
      options.budget ??
      new RequestBudget<AutodeskEndpointClass>({
        classes: AUTODESK_LIMITS,
        share: options.budgetShare ?? 0.5,
        now: this.now,
      });
    this.http = new AutodeskHttp({
      signIn: options.signIn,
      budget: this.budget,
      ...(options.grant ? { grant: options.grant } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxBudgetWaitMs !== undefined
        ? { maxBudgetWaitMs: options.maxBudgetWaitMs }
        : {}),
      ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.random ? { random: options.random } : {}),
    });
    const pageLimit = options.pageLimit ?? PAGE_LIMIT_MAX;
    if (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > PAGE_LIMIT_MAX) {
      throw new RangeError(`pageLimit must be a whole number from 1 to ${PAGE_LIMIT_MAX}`);
    }
    this.pageLimit = pageLimit;
    this.maxLevelDataBytes = Math.max(1, options.maxLevelDataBytes ?? 32 * 1024 * 1024);
    this.maxSvfBytes = Math.max(1, options.maxSvfBytes ?? 16 * 1024 * 1024);
    this.streamIdleTimeoutMs = Math.max(1, options.streamIdleTimeoutMs ?? 60_000);
  }

  // -------------------------------------------------------------------------------------------------------------
  // ModelSourceConnector
  // -------------------------------------------------------------------------------------------------------------

  async *listProjects(
    options: ListModelProjectsOptions = {},
  ): AsyncIterable<SourceModelProjectPage> {
    const { signal } = options;
    const hubsAnswer = await this.http.getJson(autodeskUrls.hubs(), this.call('hubs', signal));
    // The hub list documents no paging. If it ever has a next page, the list is not complete.
    let cut = hasNextPage(hubsAnswer.body);
    let invalidTotal = 0;
    // What the hub list itself cost and dropped is reported with the first page of projects.
    let carriedInvalid = isListAnswer(hubsAnswer.body) ? 0 : 1;
    let carriedAttempts = hubsAnswer.attempts;
    const hubs: AutodeskHub[] = [];
    /** Hubs left out because of their region (P2-50c, Q692): named on the last page, so the worker can say it. */
    const hubsNotRead: SourceModelHubNotRead[] = [];
    for (const row of rowsOf(hubsAnswer.body)) {
      const hub = mapHub(row);
      if (!hub) carriedInvalid += 1;
      else if (hub.region === undefined || isKnownRegion(hub.region)) hubs.push(hub);
      // A hub whose region is not on Autodesk's list is not read with a guessed region: it is left out, the list
      // is then not complete, the last page names it, and `health()` answers `region_unknown`.
      else if (!hubsNotRead.some((h) => h.externalId === hub.id)) {
        hubsNotRead.push({
          externalId: hub.id,
          ...(hub.name !== undefined ? { name: hub.name } : {}),
          reason: 'region_unknown',
        });
      }
    }
    let pending: SourceModelProjectPage | undefined;
    const seen = new Set<string>();
    try {
      for (const hub of hubs) {
        for (let page = 0; ; page += 1) {
          const answer = await this.http.getJson(
            autodeskUrls.hubProjects(hub.id, page, this.pageLimit),
            this.call('projects', signal, hub.region),
          );
          const projects: SourceModelProject[] = [];
          let invalidRows = carriedInvalid + (isListAnswer(answer.body) ? 0 : 1);
          carriedInvalid = 0;
          for (const row of rowsOf(answer.body)) {
            const project = mapProject(row, hub);
            if (!project || seen.has(project.externalId)) {
              invalidRows += 1;
              continue;
            }
            seen.add(project.externalId);
            projects.push(project);
          }
          invalidTotal += invalidRows;
          // One page is held back, so the last one can say so.
          if (pending) yield pending;
          pending = {
            projects,
            last: false,
            complete: false,
            invalidRows,
            attempts: answer.attempts + carriedAttempts,
          };
          carriedAttempts = 0;
          if (!hasNextPage(answer.body)) break;
          if (page + 1 >= MAX_PAGES_PER_LIST) {
            cut = true;
            break;
          }
        }
      }
    } catch (error) {
      // What was read is handed over first (not as the last page): nothing is retired after an incomplete list.
      if (pending) yield pending;
      throw error;
    }
    if (!pending) invalidTotal += carriedInvalid;
    yield {
      ...(pending ?? { projects: [], invalidRows: carriedInvalid, attempts: carriedAttempts }),
      last: true,
      complete: !cut && invalidTotal === 0 && hubsNotRead.length === 0,
      ...(hubsNotRead.length > 0 ? { hubsNotRead } : {}),
    };
  }

  async *walkFolders(
    project: SourceModelProjectRef,
    from?: SourceModelFolderRef,
    options: WalkFoldersOptions = {},
  ): AsyncIterable<SourceModelItemPage> {
    // A mistake of the caller: refused before anything is asked of the source.
    assertMaxDepth(options.maxDepth);
    const { signal } = options;
    signal?.throwIfAborted();
    const fileTypes = options.fileTypes?.map((t) => t.toLowerCase());
    const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
    let incompleteReason: string | undefined;
    let invalidTotal = 0;
    let pending: SourceModelItemPage | undefined;
    const seen = new Set<string>();

    // Breadth first: a folder is always yielded before what is in it. `level` is the level of the folder's
    // children below the start (the items directly below the start are level 1).
    const queue: { id: string; path: string; level: number }[] = [];
    if (from) {
      queue.push({ id: from.folderExternalId, path: from.path, level: 1 });
    } else {
      // The whole project: the top folders are items of level 1, with no parent.
      const answer = await this.http.getJson(
        autodeskUrls.topFolders(project.hubExternalId, project.externalId),
        this.call('top_folders', signal, project.region),
      );
      const items: SourceModelItem[] = [];
      let invalidRows = isListAnswer(answer.body) ? 0 : 1;
      // The page documents no paging. A next page would mean top folders were not listed.
      if (hasNextPage(answer.body)) incompleteReason = 'top_folders_paged';
      for (const row of rowsOf(answer.body)) {
        if (isHidden(row)) continue;
        const mapped = row.type === 'folders' ? mapItem(row, undefined) : undefined;
        if (!mapped || seen.has(mapped.externalId)) {
          invalidRows += 1;
          continue;
        }
        seen.add(mapped.externalId);
        items.push(mapped);
        if (maxDepth <= 1) incompleteReason ??= 'max_depth';
        else queue.push({ id: mapped.externalId, path: mapped.path, level: 2 });
      }
      invalidTotal += invalidRows;
      pending = {
        items,
        completedFolders: [],
        last: false,
        complete: false,
        invalidRows,
        attempts: answer.attempts,
      };
    }

    try {
      while (queue.length > 0) {
        const current = queue.shift()!;
        let folderInvalid = 0;
        for (let page = 0; ; page += 1) {
          const answer = await this.http.getJson(
            autodeskUrls.folderContents(project.externalId, current.id, page, this.pageLimit),
            this.call('folder_contents', signal, project.region),
          );
          const tips = tipVersionsOf(answer.body);
          const items: SourceModelItem[] = [];
          let invalidRows = isListAnswer(answer.body) ? 0 : 1;
          for (const row of rowsOf(answer.body)) {
            if (isHidden(row)) continue;
            const mapped = mapItem(row, current, tips);
            if (!mapped || seen.has(mapped.externalId)) {
              invalidRows += 1;
              continue;
            }
            seen.add(mapped.externalId);
            if (mapped.kind === 'folder') {
              if (current.level >= maxDepth) incompleteReason ??= 'max_depth';
              else
                queue.push({ id: mapped.externalId, path: mapped.path, level: current.level + 1 });
            } else if (
              fileTypes &&
              !(mapped.fileType !== undefined && fileTypes.includes(mapped.fileType))
            ) {
              continue;
            }
            items.push(mapped);
          }
          folderInvalid += invalidRows;
          invalidTotal += invalidRows;
          const more = hasNextPage(answer.body);
          const cut = more && page + 1 >= MAX_PAGES_PER_LIST;
          if (cut) incompleteReason ??= 'page_cap';
          // One page is held back, so the last one can say so.
          if (pending) yield pending;
          // The folder's own contents are complete with its last page, when no row of it had to be dropped.
          const finished = !more && folderInvalid === 0;
          pending = {
            items,
            completedFolders: finished ? [current.id] : [],
            last: false,
            complete: false,
            invalidRows,
            attempts: answer.attempts,
          };
          if (!more || cut) break;
        }
      }
    } catch (error) {
      // The walk ends with the error, but what the held-back page finished is not lost: it is handed over first
      // (not as the last page, and not complete), so the caller still learns which folders were read to the end.
      if (pending) yield pending;
      throw error;
    }
    const complete = incompleteReason === undefined && invalidTotal === 0;
    const reason = incompleteReason ?? (invalidTotal > 0 ? 'invalid_rows' : undefined);
    yield {
      ...(pending ?? { items: [], completedFolders: [], invalidRows: 0, attempts: 0 }),
      last: true,
      complete,
      ...(reason !== undefined ? { incompleteReason: reason } : {}),
    };
  }

  /**
   * How long a request may wait for room in the budget from now on (0: never). A job sets it at the start of a
   * part of its run, bounded by the time the run has left (`bim-source-sync`, P2-28).
   */
  setMaxBudgetWaitMs(ms: number): void {
    this.http.setMaxBudgetWaitMs(ms);
  }

  async listVersions(
    item: AutodeskVersionRef,
    options: ListVersionsOptions = {},
  ): Promise<SourceModelVersionList> {
    const versions: SourceModelVersion[] = [];
    const seen = new Set<string>();
    const numbers = new Set<number>();
    let skippedInvalid = 0;
    let attempts = 0;
    for (let page = 0; ; page += 1) {
      if (page >= MAX_PAGES_PER_LIST) {
        throw new AutodeskRequestError('item_versions', 'invalid_answer');
      }
      const answer = await this.http.getJson(
        autodeskUrls.itemVersions(item.project.externalId, item.externalId, page, this.pageLimit),
        this.call('item_versions', options.signal, item.project.region),
      );
      attempts += answer.attempts;
      if (!isListAnswer(answer.body)) {
        throw new AutodeskRequestError('item_versions', 'invalid_answer');
      }
      for (const row of rowsOf(answer.body)) {
        const version = mapVersion(row);
        if (!version || seen.has(version.externalId) || numbers.has(version.versionNo)) {
          skippedInvalid += 1;
          continue;
        }
        seen.add(version.externalId);
        numbers.add(version.versionNo);
        versions.push(version);
      }
      if (!hasNextPage(answer.body)) break;
    }
    return { versions, skippedInvalid, attempts };
  }

  /**
   * The bytes of one version AS STORED (the Revit, IFC or PDF file itself), never a converted copy. Three reads:
   * the version (its storage and size), a short-lived address of the stored object, then the bytes from that
   * address, without the token. Nothing is ordered at Autodesk.
   */
  async downloadVersion(
    version: AutodeskVersionRef,
    options: DownloadVersionOptions,
  ): Promise<NodeJS.ReadableStream> {
    const region = version.project.region;
    return this.streamStoredFile(options, region, async (signal) => {
      const versionAnswer = await this.http.getJson(
        autodeskUrls.version(version.project.externalId, version.externalId),
        this.call('version', signal, region),
      );
      const storage = storageOf(resourceOf(versionAnswer.body));
      if (!storage) throw new AutodeskRequestError('version', 'invalid_answer');
      return storage;
    });
  }

  /**
   * P2-OSS: the bytes of one stored object whose bucket and key are known (a Forge bucket file), as `downloadVersion`
   * reads them after its first read: a short-lived address, then the bytes, without the token, checked against the
   * SHA-1 Autodesk gives. Nothing is ordered at Autodesk.
   */
  async downloadStoredObject(
    object: { bucketKey: string; objectKey: string },
    options: DownloadVersionOptions,
  ): Promise<NodeJS.ReadableStream> {
    return this.streamStoredFile(options, undefined, () =>
      Promise.resolve({ bucketKey: object.bucketKey, objectKey: object.objectKey }),
    );
  }

  /** The stream of a stored file, once `storageOfFile` has said where it is. */
  private async streamStoredFile(
    options: DownloadVersionOptions,
    region: string | undefined,
    storageOfFile: (signal: AbortSignal | undefined) => Promise<AutodeskStorage>,
  ): Promise<NodeJS.ReadableStream> {
    const { maxBytes, deadlineMs } = options;
    options.signal?.throwIfAborted();
    if (!Number.isFinite(maxBytes) || maxBytes < 0) {
      throw new RangeError('maxBytes must be a number, 0 or more');
    }
    if (deadlineMs !== undefined && (!Number.isFinite(deadlineMs) || deadlineMs <= 0)) {
      throw new RangeError('deadlineMs must be a number above 0');
    }
    // The whole download, from this call to the last byte, ends at the deadline (P2-SEC, Q785), whatever the idle
    // timeout says: a source that sends one byte just inside every idle window never holds the job for ever. The
    // caller's signal ends it too, at any point. Both reach the requests and the stream.
    const deadline = deadlineMs !== undefined ? new AbortController() : undefined;
    const deadlineTimer =
      deadline !== undefined
        ? setTimeout(
            () => deadline.abort(new AutodeskRequestError('storage', 'timeout')),
            deadlineMs,
          )
        : undefined;
    deadlineTimer?.unref?.();
    const signal =
      deadline === undefined
        ? options.signal
        : options.signal
          ? AbortSignal.any([options.signal, deadline.signal])
          : deadline.signal;
    // The fixed error of a stream that was ended from outside: the deadline is a timeout, the caller's signal an
    // abort.
    const endedFromOutside = (): AutodeskRequestError =>
      new AutodeskRequestError(
        'storage',
        deadline?.signal.aborted && !options.signal?.aborted ? 'timeout' : 'aborted',
      );
    let streamed = false;
    try {
      const storage = await storageOfFile(signal);
      if (storage.sizeBytes !== undefined && storage.sizeBytes > maxBytes) {
        throw new SourceFileTooLargeError();
      }
      const addressAnswer = await this.http.getJson<{
        status?: unknown;
        url?: unknown;
        size?: unknown;
        sha1?: unknown;
      }>(
        autodeskUrls.storedFileAddress(storage.bucketKey, storage.objectKey),
        this.call('storage', signal, region),
      );
      const { status, url, size, sha1 } = addressAnswer.body ?? {};
      if (typeof size === 'number' && size > maxBytes) throw new SourceFileTooLargeError();
      // `complete` is the one status with a single address of the whole file. `chunked` (an upload still being
      // put together) and `fallback` are not read: the file is taken on a later run.
      if (status !== 'complete' || typeof url !== 'string') {
        throw new AutodeskRequestError('storage', 'not_ready');
      }
      const { response } = await this.http.getSigned(url, {
        ...this.call('storage', signal, region),
        streaming: true,
      });
      const length = Number(response.headers.get('content-length'));
      if (Number.isFinite(length) && length > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new SourceFileTooLargeError();
      }
      if (!response.body) return Readable.from([]);
      // "sha1: a hash of the object data, if available": when it is given, the bytes must match it.
      const expectedSha1 =
        typeof sha1 === 'string' && /^[0-9a-f]{40}$/i.test(sha1) ? sha1 : undefined;
      const hash = expectedSha1 !== undefined ? createHash('sha1') : undefined;
      const idleMs = this.streamIdleTimeoutMs;
      let passed = 0;
      let idle: NodeJS.Timeout | undefined;
      const cap = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          arm();
          passed += chunk.byteLength;
          // The stream ends with an error once more bytes than allowed have passed.
          if (passed > maxBytes) return done(new SourceFileTooLargeError());
          hash?.update(chunk);
          done(null, chunk);
        },
        flush(done) {
          clearTimeout(idle);
          if (hash && hash.digest('hex') !== expectedSha1?.toLowerCase()) {
            return done(new AutodeskRequestError('storage', 'checksum_mismatch'));
          }
          done();
        },
      });
      // The request's own timeout ended when the answer started. From here: no byte for too long ends the stream,
      // and so do the deadline and the caller's signal, also while nobody reads.
      const arm = (): void => {
        clearTimeout(idle);
        idle = setTimeout(
          () => cap.destroy(new AutodeskRequestError('storage', 'timeout')),
          idleMs,
        );
        idle.unref?.();
      };
      arm();
      const onAbort = (): void => {
        cap.destroy(endedFromOutside());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      // Ended between the answer and here: an abort event already fired is not fired again.
      if (signal?.aborted) onAbort();
      const source = Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>);
      source.on('error', () =>
        // The caller's own signal is reported as that, and the deadline as a timeout, not as "Autodesk cannot be
        // reached".
        cap.destroy(
          signal?.aborted ? endedFromOutside() : new AutodeskRequestError('storage', 'unreachable'),
        ),
      );
      cap.on('close', () => {
        clearTimeout(idle);
        clearTimeout(deadlineTimer);
        signal?.removeEventListener('abort', onAbort);
        source.destroy();
      });
      streamed = true;
      return source.pipe(cap);
    } finally {
      // Before the stream is handed over (an error, an empty body): the deadline has nothing left to end.
      if (!streamed) clearTimeout(deadlineTimer);
    }
  }

  /** One cheap read: the hub list. Never throws for "Autodesk is down": that is `ok: false` with a fixed code. */
  async health(options: ConnectorCallOptions = {}): Promise<ConnectorHealth> {
    options.signal?.throwIfAborted();
    try {
      const answer = await this.http.getJson(
        autodeskUrls.hubs(),
        this.call('hubs', options.signal),
      );
      // A hub in a region this package does not know is left out of every read: said here, never silent.
      const unknownRegion = rowsOf(answer.body)
        .map(mapHub)
        .some((hub) => hub?.region !== undefined && !isKnownRegion(hub.region));
      if (unknownRegion) {
        return { ok: false, checkedAt: new Date(this.now()), code: 'region_unknown' };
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
  // The reads of ADR 0025 and ADR 0026. Each reads what Forma has already made.
  // -------------------------------------------------------------------------------------------------------------

  /**
   * The EXISTING manifest of a file version: the state of Forma's own conversion, the 2D and 3D viewables with the
   * guid, the name and the role of each, and where the level data is. A version Autodesk has not converted has no
   * manifest (`exists: false`): nothing is started, the version waits.
   */
  async readManifest(
    version: AutodeskVersionRef,
    options: ConnectorCallOptions = {},
  ): Promise<AutodeskManifest & { attempts: number }> {
    const encodedUrn = encodeVersionUrn(version.externalId);
    try {
      const answer = await this.http.getJson(
        autodeskUrls.manifest(encodedUrn),
        this.call('manifest', options.signal, version.project.region),
      );
      if (typeof answer.body !== 'object' || answer.body === null) {
        throw new AutodeskRequestError('manifest', 'invalid_answer');
      }
      return { ...mapManifest(answer.body, encodedUrn), attempts: answer.attempts };
    } catch (error) {
      if (error instanceof AutodeskRequestError && error.status === 404) {
        // The real count: a 404 can come after a 401 and a new token.
        return { ...mapManifest(undefined, encodedUrn), attempts: error.attempts ?? 1 };
      }
      throw error;
    }
  }

  /**
   * The levels of a Revit model (names and elevations) and its georeference fields, from `AECModelData.json`. The
   * file is listed in the manifest and is fetched through the manifest's signed cookies (08 section 3.3): one read
   * for a short-lived address and its three cookies, one read of the file. No job.
   * VERIFY IN P2-41b (Q432): that this works for a Forma file with the service account's token.
   */
  async readLevelData(
    version: AutodeskVersionRef,
    options: ReadManifestOptions = {},
  ): Promise<AutodeskLevelDataRead> {
    const { signal } = options;
    const read = options.manifest ? undefined : await this.readManifest(version, options);
    const manifest = options.manifest ?? read!;
    let attempts = read?.attempts ?? 0;
    const nothing = this.nothingOf(manifest);
    if (nothing) return { found: false, reason: nothing, attempts };
    if (manifest.levelDataUrn === undefined) {
      return { found: false, reason: 'no_level_data', attempts };
    }
    const file = await this.readDerivativeFile(
      version,
      manifest,
      manifest.levelDataUrn,
      this.maxLevelDataBytes,
      signal,
    );
    attempts += file.attempts;
    let body: unknown;
    try {
      body = JSON.parse(file.bytes.toString('utf8'));
    } catch {
      throw new AutodeskRequestError('derivative', 'invalid_answer');
    }
    return { found: true, ...mapLevelData(body), attempts };
  }

  /**
   * Where Autodesk keeps the viewable of a file version (P2-50): the urn the viewer and the manifest read use (the
   * version id in URL-safe base64, `encodeVersionUrn`) and the hub's region. No request. A hub that reported no
   * region is in Autodesk's default region, US, the same rule as the region header of a call (not verified against
   * a real hub: Q605). A region Autodesk does not list gives no reference: nothing is guessed.
   */
  viewableRef(version: AutodeskVersionRef): SourceModelViewableRef | undefined {
    const reported = version.project.region;
    if (reported !== undefined && !isKnownRegion(reported)) return undefined;
    return {
      urn: encodeVersionUrn(version.externalId),
      region: reported === undefined ? 'US' : reported.trim().toUpperCase(),
    };
  }

  /**
   * What is inside a file version, for the catalogue (P2-39): the state of Forma's own conversion, the sheets and
   * views, the levels, and which 2D view shows which level (`mapVersionDetail`). One manifest read; for a converted
   * model with level data, the two reads of that file. A version that is not converted lists nothing and waits:
   * nothing is started.
   */
  async readVersionDetail(
    version: AutodeskVersionRef,
    options: ConnectorCallOptions = {},
  ): Promise<SourceModelVersionDetail> {
    const manifest = await this.readManifest(version, options);
    if (this.nothingOf(manifest)) return mapVersionDetail(manifest, undefined, manifest.attempts);
    const levelData = await this.readLevelData(version, { ...options, manifest });
    return mapVersionDetail(
      manifest,
      levelData.found ? levelData : undefined,
      manifest.attempts + levelData.attempts,
    );
  }

  /**
   * The model's own georeference, as the level data reports it. No georeference: no shape (05 section 7.2a).
   * VERIFY IN P2-41a (Q504): whether these fields are enough to place a building, and what a model with a default
   * location looks like.
   */
  async readGeoreference(
    version: AutodeskVersionRef,
    options: ReadManifestOptions & { levelData?: AutodeskLevelDataRead } = {},
  ): Promise<AutodeskGeoreferenceRead> {
    const data = options.levelData ?? (await this.readLevelData(version, options));
    if (!data.found) return data;
    const { georeference, attempts } = data;
    if (
      georeference.refPointTransformation === undefined &&
      georeference.locationParameters === undefined
    ) {
      return { found: false, reason: 'no_georeference', attempts };
    }
    return { found: true, georeference, attempts };
  }

  /**
   * The building's outline, BY A READ THAT STARTS NO JOB (Q493: no Model Derivative export for now): the model's
   * bounding box (05 section 7.2a, candidate 1), and what the same file says about where the model is.
   *
   * How (Q505, option A): when the manifest lists an SVF conversion, its 3D viewable has a small `.svf` pack. It is
   * fetched like the level data (one read for a signed address and its cookies, one read of the file), and its
   * `metadata.json` holds the world bounding box. For a model that Forma converted to SVF2 ONLY there is no such
   * read ("You cannot download 3D SVF2 derivatives", the manifest page): the answer is `svf2_not_downloadable`.
   *
   * VERIFY IN P2-41a: built on synthetic fixtures only. The spike confirms that a Forma model's manifest lists an
   * SVF output at all, that the `.svf` is a zip with `metadata.json`, and the field names (`mapSvfMetadata`).
   */
  async readOutline(
    version: AutodeskVersionRef,
    options: ReadManifestOptions = {},
  ): Promise<AutodeskOutlineRead> {
    const read = options.manifest ? undefined : await this.readManifest(version, options);
    const manifest = options.manifest ?? read!;
    let attempts = read?.attempts ?? 0;
    const nothing = this.nothingOf(manifest);
    if (nothing) return { found: false, reason: nothing, attempts };
    const threeD = manifest.viewables.filter((viewable) => viewable.role === '3d');
    if (threeD.length === 0) return { found: false, reason: 'no_3d_viewable', attempts };
    // Only the pack of an SVF conversion can be downloaded. The first 3D viewable that has one is read.
    const svf = threeD.filter((candidate) => candidate.outputType === 'svf');
    if (svf.length === 0) return { found: false, reason: 'svf2_not_downloadable', attempts };
    const viewable = svf.find(
      (candidate) =>
        candidate.graphicsUrn !== undefined &&
        candidate.graphicsMime === 'application/autodesk-svf',
    );
    // An SVF conversion is there, and it does not say where its pack is: a different finding for the spike.
    if (!viewable?.graphicsUrn) return { found: false, reason: 'no_graphics_pack', attempts };
    const file = await this.readDerivativeFile(
      version,
      manifest,
      viewable.graphicsUrn,
      this.maxSvfBytes,
      options.signal,
    );
    attempts += file.attempts;
    let metadata: AutodeskSvfMetadata;
    try {
      const entry = readZipEntry(file.bytes, 'metadata.json', { maxEntryBytes: 4 * 1024 * 1024 });
      metadata = mapSvfMetadata(JSON.parse(entry.toString('utf8')));
    } catch (error) {
      // Not the pack that was expected, or no metadata in it: there is no box. Nothing is guessed.
      if (error instanceof ZipReadError || error instanceof SyntaxError) {
        return { found: false, reason: 'no_bounding_box', attempts };
      }
      throw error;
    }
    const { boundingBox, distanceUnit, ...placement } = metadata;
    if (!boundingBox) return { found: false, reason: 'no_bounding_box', attempts };
    return {
      found: true,
      kind: 'bounding_box',
      min: boundingBox.min,
      max: boundingBox.max,
      ...(distanceUnit !== undefined ? { distanceUnit } : {}),
      placement,
      viewableGuid: viewable.guid,
      attempts,
    };
  }

  /**
   * One EXISTING derivative file of a version, whole, of at most `maxBytes`: one read for a short-lived signed
   * address and its three cookies, one read of the file from Autodesk's storage, without the token. No job.
   */
  private async readDerivativeFile(
    version: AutodeskVersionRef,
    manifest: AutodeskManifest,
    derivativeUrn: string,
    maxBytes: number,
    signal: AbortSignal | undefined,
  ): Promise<{ bytes: Buffer; attempts: number }> {
    const call = this.call('derivative', signal, version.project.region);
    const address = await this.http.getJson<{ url?: unknown; size?: unknown }>(
      autodeskUrls.derivativeAddress(manifest.encodedUrn, derivativeUrn),
      call,
    );
    const { url, size } = address.body ?? {};
    if (typeof url !== 'string') throw new AutodeskRequestError('derivative', 'invalid_answer');
    if (typeof size === 'number' && size > maxBytes) {
      throw new SourceFileTooLargeError(address.attempts);
    }
    // "There will be three headers in the response named Set-Cookie": only `name=value` of each is sent back.
    const cookies = address.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';', 1)[0]?.trim() ?? '')
      .filter((cookie) => /^[\w.-]+=[^\s;]*$/.test(cookie));
    const file = await this.http.getSigned(url, call, cookies);
    try {
      return {
        bytes: await readCapped(file.response, maxBytes),
        attempts: address.attempts + file.attempts,
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SourceFileTooLargeError) {
        throw new SourceFileTooLargeError(address.attempts + file.attempts);
      }
      throw new AutodeskRequestError('derivative', file.timedOut() ? 'timeout' : 'unreachable');
    } finally {
      file.release();
    }
  }

  /**
   * The rooms and areas of the model, if the data exposes them. IT DOES NOT TODAY: neither the manifest nor the
   * level data has a documented room or area field, and the reads that list a model's objects are not among the
   * reads this connector may make before the spike. So this makes no request and says so (Q506).
   */
  readRooms(
    _version: AutodeskVersionRef,
    options: ConnectorCallOptions = {},
  ): Promise<AutodeskRoomsRead> {
    options.signal?.throwIfAborted();
    return Promise.resolve({ found: false, reason: 'not_exposed', attempts: 0 });
  }

  private nothingOf(manifest: AutodeskManifest): AutodeskNothingReason | undefined {
    if (!manifest.exists) return 'no_manifest';
    return manifest.state === MANIFEST_STATE_DONE ? undefined : 'not_converted';
  }

  private call(
    endpointClass: AutodeskEndpointClass,
    signal: AbortSignal | undefined,
    region?: string,
  ): AutodeskCall {
    return {
      endpointClass,
      ...(signal ? { signal } : {}),
      ...(region !== undefined ? { region } : {}),
    };
  }
}
