import { Readable } from 'node:stream';
import type { ConnectorCallOptions, ConnectorHealth } from '../src/connector-health.js';
import type {
  DownloadVersionOptions,
  ListModelProjectsOptions,
  ListVersionsOptions,
  ModelSourceConnector,
  ModelVersionDetailReader,
  ModelViewableRefSource,
  SourceModelFolderRef,
  SourceModelHubNotRead,
  SourceModelItem,
  SourceModelItemPage,
  SourceModelProject,
  SourceModelProjectPage,
  SourceModelProjectRef,
  SourceModelVersion,
  SourceModelVersionDetail,
  SourceModelVersionList,
  SourceModelViewableRef,
  WalkFoldersOptions,
} from '../src/model-source-connector.js';
import type { RequestBudget } from '../src/request-budget.js';
import type {
  AutodeskDocument,
  AutodeskResource,
  AutodeskShapedFixture,
} from './fixtures/autodesk.js';

/**
 * A `ModelSourceConnector` that answers from an Autodesk-shaped fixture: no network, no vendor. It does what the
 * real connector does inside its own package: reads hubs, projects, folder contents and versions page by page, maps
 * them to the source-neutral types and drops who saved what. TEST-ONLY (ADR 0020 decision 15).
 */

/** Which call the synthetic source was asked, for request budget and "how many calls" tests. */
export type SyntheticModelCallClass =
  | 'projects'
  | 'folders'
  | 'versions'
  | 'download'
  /** `readVersionDetail`: the state of the source's conversion and its views. */
  | 'manifest'
  /** `readVersionDetail`: the level data file of a converted model. */
  | 'derivative';

/**
 * The public side of a `RequestBudget` with the call classes. A structural type, so a budget made from the
 * built package and one made from the source are both accepted.
 */
export type SyntheticRequestBudget = Pick<
  RequestBudget<SyntheticModelCallClass>,
  'acquire' | 'share' | 'setShare' | 'snapshot' | 'restore'
>;

export interface SyntheticModelSourceConnectorOptions {
  fixture: AutodeskShapedFixture;
  /** Default `synthetic_models`. */
  sourceSystem?: string;
  health?: Pick<ConnectorHealth, 'ok' | 'code'>;
  now?: () => Date;
  /**
   * A request budget with the four call classes. When given, the synthetic source asks it before every request,
   * as a real connector does, and never waits: a refused request rejects with `RequestBudgetExceededError` and is
   * not counted in `calls`.
   */
  budget?: SyntheticRequestBudget;
  /**
   * The wait for budget room, for a test with its own clock: called with the milliseconds until the budget has
   * room again, it must move that clock on. Without it the synthetic source never waits, whatever
   * `setMaxBudgetWaitMs` was given.
   */
  sleep?: (ms: number) => void | Promise<void>;
  /**
   * The hub regions the synthetic source knows, as a real connector has its own list (P2-50c). A hub that reports
   * another region is not read: its projects are not listed, the list is not complete, and the last page names it
   * in `hubsNotRead`. Absent: every region is known (a hub with no region is always read).
   */
  knownRegions?: readonly string[];
}

/** The file is larger than `maxBytes`. Recognised by `name`. */
export class SyntheticModelTooLargeError extends Error {
  override readonly name = 'SourceFileTooLargeError';
  constructor() {
    super('the file is larger than the caller allows');
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

function extensionOf(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : undefined;
}

function versionNoOf(versionId: string | undefined): number | undefined {
  const match = versionId === undefined ? null : /[?&]version=(\d+)$/.exec(versionId);
  return match?.[1] !== undefined ? Number(match[1]) : undefined;
}

export class SyntheticModelSourceConnector
  implements ModelSourceConnector, ModelVersionDetailReader, ModelViewableRefSource
{
  readonly sourceSystem: string;
  /** Every call the synthetic source answered, in order. */
  readonly calls: { endpointClass: SyntheticModelCallClass; id: string }[] = [];
  private readonly fixture: AutodeskShapedFixture;
  private readonly failures = new Map<string, Error>();
  private healthAnswer: Pick<ConnectorHealth, 'ok' | 'code'>;
  private readonly now: () => Date;
  /** The budget the source asks before every request, when one was given. */
  readonly budget: SyntheticRequestBudget | undefined;
  private readonly sleep: ((ms: number) => void | Promise<void>) | undefined;
  private maxBudgetWaitMs = 0;
  private readonly knownRegions: readonly string[] | undefined;

  constructor(options: SyntheticModelSourceConnectorOptions) {
    this.knownRegions = options.knownRegions?.map((r) => r.trim().toUpperCase());
    this.fixture = options.fixture;
    this.sourceSystem = options.sourceSystem ?? 'synthetic_models';
    this.healthAnswer = options.health ?? { ok: true };
    this.now = options.now ?? (() => new Date());
    this.budget = options.budget;
    this.sleep = options.sleep;
  }

  /**
   * Where a viewer would find the version: worked out, no request. The urn is the version id in URL-safe base64
   * without padding, like the real source's; a project with no region has no reference here.
   */
  viewableRef(version: {
    externalId: string;
    project: SourceModelProjectRef;
  }): SourceModelViewableRef | undefined {
    const region = version.project.region;
    if (region === undefined) return undefined;
    return { urn: Buffer.from(version.externalId, 'utf8').toString('base64url'), region };
  }

  /** The call about this id (a hub, a folder, an item or a version) throws this, every time, until cleared. */
  failOn(id: string, error: Error | undefined): void {
    if (error) this.failures.set(id, error);
    else this.failures.delete(id);
  }

  setHealth(health: Pick<ConnectorHealth, 'ok' | 'code'>): void {
    this.healthAnswer = health;
  }

  async *listProjects(
    options: ListModelProjectsOptions = {},
  ): AsyncIterable<SourceModelProjectPage> {
    await this.request('projects', 'hubs', options.signal);
    const hubsNotRead: SourceModelHubNotRead[] = [];
    const hubs = this.fixture.hubs.data.filter((h) => {
      if (h.type !== 'hubs') return false;
      const region = text(h.attributes?.region);
      if (
        region === undefined ||
        this.knownRegions === undefined ||
        this.knownRegions.includes(region.trim().toUpperCase())
      )
        return true;
      const name = text(h.attributes?.name);
      hubsNotRead.push({
        externalId: h.id,
        ...(name !== undefined ? { name } : {}),
        reason: 'region_unknown',
      });
      return false;
    });
    const notRead = hubsNotRead.length > 0 ? { hubsNotRead } : {};
    let pending: SourceModelProjectPage | undefined;
    let invalidTotal = 0;
    for (const hub of hubs) {
      const pages = this.fixture.projectsByHub[hub.id] ?? [];
      for (const page of pages.length > 0 ? pages : [undefined]) {
        await this.request('projects', hub.id, options.signal);
        const projects: SourceModelProject[] = [];
        let invalidRows = 0;
        for (const row of page?.data ?? []) {
          const name = text(row.attributes?.name);
          if (row.type !== 'projects' || !row.id || name === undefined) {
            invalidRows += 1;
            continue;
          }
          const hubName = text(hub.attributes?.name);
          const region = text(hub.attributes?.region);
          const jobNumber = text(row.attributes?.jobNumber);
          projects.push({
            externalId: row.id,
            hubExternalId: hub.id,
            name,
            ...(hubName !== undefined ? { hubName } : {}),
            ...(region !== undefined ? { region } : {}),
            ...(jobNumber !== undefined ? { jobNumber } : {}),
          });
        }
        invalidTotal += invalidRows;
        // One page is held back, so the last one can say so.
        if (pending) yield pending;
        pending = { projects, last: false, complete: false, invalidRows, attempts: 1 };
      }
    }
    const complete = invalidTotal === 0 && hubsNotRead.length === 0;
    yield pending
      ? { ...pending, last: true, complete, ...notRead }
      : { projects: [], last: true, complete, invalidRows: 0, attempts: 1, ...notRead };
  }

  async *walkFolders(
    project: SourceModelProjectRef,
    from?: SourceModelFolderRef,
    options: WalkFoldersOptions = {},
  ): AsyncIterable<SourceModelItemPage> {
    const fileTypes = options.fileTypes?.map((t) => t.toLowerCase());
    // A whole number, 1 or more (the interface): refused before anything is asked of the source.
    if (
      options.maxDepth !== undefined &&
      !(Number.isInteger(options.maxDepth) && options.maxDepth >= 1)
    ) {
      throw new RangeError('maxDepth must be a whole number, 1 or more');
    }
    const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
    let incompleteReason: string | undefined;
    let invalidTotal = 0;
    let pending: SourceModelItemPage | undefined;

    // Breadth first: a folder is always yielded before what is in it. `level` is the level of the folder's
    // children below the start (the items directly below the start are level 1).
    const queue: { id: string; path: string; level: number }[] = [];
    if (from) {
      queue.push({ id: from.folderExternalId, path: from.path, level: 1 });
    } else {
      // The whole project: the top folders are items of level 1, with no parent.
      await this.request('folders', project.externalId, options.signal);
      const top = this.fixture.topFoldersByProject[project.externalId];
      if (!top) throw new Error('synthetic source: unknown project');
      const items: SourceModelItem[] = [];
      let invalidRows = 0;
      for (const row of top.data) {
        const mapped = row.type === 'folders' ? this.mapItem(row, undefined) : undefined;
        if (!mapped) {
          invalidRows += 1;
          continue;
        }
        items.push(mapped);
        if (maxDepth <= 1) incompleteReason = 'max_depth';
        else queue.push({ id: mapped.externalId, path: mapped.path, level: 2 });
      }
      invalidTotal += invalidRows;
      pending = {
        items,
        completedFolders: [],
        last: false,
        complete: false,
        invalidRows,
        attempts: 1,
      };
    }

    try {
      while (queue.length > 0) {
        const current = queue.shift()!;
        const stored = this.fixture.contentsByFolder[current.id];
        if (!stored) throw new Error('synthetic source: unknown folder');
        // A folder the source answers with no page at all is still asked once, and is one empty page: the
        // folder was read to its end and is completed, like a folder whose single page has no rows.
        const pages: readonly Pick<AutodeskDocument, 'data'>[] =
          stored.length > 0 ? stored : [{ data: [] }];
        let folderInvalid = 0;
        for (const [index, page] of pages.entries()) {
          await this.request('folders', current.id, options.signal);
          const items: SourceModelItem[] = [];
          let invalidRows = 0;
          for (const row of page.data) {
            const mapped = this.mapItem(row, current);
            if (!mapped) {
              invalidRows += 1;
              continue;
            }
            if (mapped.kind === 'folder') {
              if (current.level >= maxDepth) incompleteReason = 'max_depth';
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
          // One page is held back, so the last one can say so.
          if (pending) yield pending;
          // The folder's own contents are complete with its last page, when no row of it had to be dropped.
          const finished = index === pages.length - 1 && folderInvalid === 0;
          pending = {
            items,
            completedFolders: finished ? [current.id] : [],
            last: false,
            complete: false,
            invalidRows,
            attempts: 1,
          };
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
      ...(pending ?? { items: [], completedFolders: [], invalidRows: 0, attempts: 1 }),
      last: true,
      complete,
      ...(reason !== undefined ? { incompleteReason: reason } : {}),
    };
  }

  async listVersions(
    item: { externalId: string; project: SourceModelProjectRef },
    options: ListVersionsOptions = {},
  ): Promise<SourceModelVersionList> {
    await this.request('versions', item.externalId, options.signal);
    const document = this.fixture.versionsByItem[item.externalId];
    if (!document) throw new Error('synthetic source: unknown item');
    const versions: SourceModelVersion[] = [];
    let skippedInvalid = 0;
    for (const row of document.data) {
      const attributes = row.attributes ?? {};
      const versionNo = attributes.versionNumber;
      if (
        row.type !== 'versions' ||
        !row.id ||
        typeof versionNo !== 'number' ||
        !Number.isInteger(versionNo) ||
        versionNo < 1
      ) {
        skippedInvalid += 1;
        continue;
      }
      const created = text(attributes.createTime);
      const size = attributes.storageSize;
      const data = (attributes.extension as { data?: Record<string, unknown> } | undefined)?.data;
      const authoring = data?.revitProjectVersion;
      versions.push({
        externalId: row.id,
        versionNo,
        ...(created !== undefined ? { sourceCreatedAt: new Date(created) } : {}),
        ...(typeof size === 'number' ? { sizeBytes: size } : {}),
        ...(authoring !== undefined ? { authoringVersion: String(authoring) } : {}),
        // Read from what the listing already says; a conversion is never asked for.
        hasDerivative: row.relationships?.derivatives?.data !== undefined,
      });
    }
    return { versions, skippedInvalid, attempts: 1 };
  }

  async downloadVersion(
    version: { externalId: string; project: SourceModelProjectRef },
    options: DownloadVersionOptions,
  ): Promise<NodeJS.ReadableStream> {
    await this.request('download', version.externalId, options.signal);
    const stored = this.fixture.bytesByVersion[version.externalId];
    if (stored === undefined) throw new Error('synthetic source: no stored bytes for this version');
    const bytes = Buffer.from(stored, 'utf8');
    if (bytes.byteLength > options.maxBytes) throw new SyntheticModelTooLargeError();
    // Small chunks, so a reader really streams.
    const chunks: Buffer[] = [];
    for (let i = 0; i < bytes.byteLength; i += 16) chunks.push(bytes.subarray(i, i + 16));
    return Readable.from(chunks, { objectMode: false });
  }

  health(options?: ConnectorCallOptions): Promise<ConnectorHealth> {
    options?.signal?.throwIfAborted();
    return Promise.resolve({ ...this.healthAnswer, checkedAt: this.now() });
  }

  /** `parent` undefined = a top folder of the project: no parent, and its name is the whole path. */
  private mapItem(
    row: AutodeskResource,
    parent: { id: string; path: string } | undefined,
  ): SourceModelItem | undefined {
    const name = text(row.attributes?.displayName) ?? text(row.attributes?.name);
    if (!row.id || name === undefined) return undefined;
    // Absolute from the project's root, whatever folder the walk started from.
    const path = parent ? `${parent.path}/${name}` : name;
    const link = parent ? { parentExternalId: parent.id } : {};
    if (row.type === 'folders') return { externalId: row.id, ...link, kind: 'folder', name, path };
    if (row.type !== 'items') return undefined;
    const fileType = extensionOf(name);
    const latest = versionNoOf(row.relationships?.tip?.data?.id);
    return {
      externalId: row.id,
      ...link,
      kind: 'file',
      name,
      path,
      ...(fileType !== undefined ? { fileType } : {}),
      ...(latest !== undefined ? { latestVersionNo: latest } : {}),
    };
  }

  /**
   * What is inside a version, from `fixture.detailByVersion`. One `manifest` request, and one `derivative` request
   * more when the version is converted and carries level data, as the real connector reads them. A version with no
   * entry is not converted: the answer says so and lists nothing.
   */
  async readVersionDetail(
    version: { externalId: string; project: SourceModelProjectRef },
    options: ConnectorCallOptions = {},
  ): Promise<SourceModelVersionDetail> {
    await this.request('manifest', version.externalId, options.signal);
    const detail = this.fixture.detailByVersion?.[version.externalId];
    if (!detail) {
      return {
        converted: false,
        views: [],
        hasLevelData: false,
        levels: [],
        planTies: [],
        invalidRows: 0,
        complete: false,
        attempts: 1,
      };
    }
    let attempts = 1;
    if (detail.converted && detail.hasLevelData) {
      await this.request('derivative', version.externalId, options.signal);
      attempts += 1;
    }
    return structuredClone({ ...detail, attempts });
  }

  /** How long a request may wait for room in the budget from now on (0: never). Needs the `sleep` option. */
  setMaxBudgetWaitMs(ms: number): void {
    this.maxBudgetWaitMs = Math.max(0, ms);
  }

  private async request(
    endpointClass: SyntheticModelCallClass,
    id: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    signal?.throwIfAborted();
    await Promise.resolve();
    signal?.throwIfAborted();
    if (this.budget) {
      for (;;) {
        try {
          await this.budget.acquire(endpointClass, signal ? { signal } : {});
          break;
        } catch (error) {
          // As a real connector with `maxBudgetWaitMs`: wait when room comes within the allowed time, else refuse.
          const retryAtMs = (error as { name?: string; retryAtMs?: number }).retryAtMs;
          const waitMs = typeof retryAtMs === 'number' ? retryAtMs - this.now().getTime() : NaN;
          if (
            !(error instanceof Error && error.name === 'RequestBudgetExceededError') ||
            !this.sleep ||
            !(waitMs > 0 && waitMs <= this.maxBudgetWaitMs)
          ) {
            throw error;
          }
          await this.sleep(waitMs);
          // As `RequestBudget.acquire`: a signal that aborts during the wait for room is a budget refusal.
          if (signal?.aborted) {
            // The kit imports only types from the package source, so it marks the budget's own error.
            throw Object.assign(error as object, {
              waitAborted: true,
              cause: signal.reason as unknown,
            });
          }
        }
      }
    }
    this.calls.push({ endpointClass, id });
    const failure = this.failures.get(id);
    if (failure) throw failure;
  }
}
