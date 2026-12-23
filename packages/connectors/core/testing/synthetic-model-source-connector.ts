import { Readable } from 'node:stream';
import type { ConnectorCallOptions, ConnectorHealth } from '../src/connector-health.js';
import type {
  DownloadVersionOptions,
  ListModelProjectsOptions,
  ListVersionsOptions,
  ModelSourceConnector,
  SourceModelItem,
  SourceModelItemPage,
  SourceModelProject,
  SourceModelProjectPage,
  SourceModelProjectRef,
  SourceModelVersion,
  WalkFoldersOptions,
} from '../src/model-source-connector.js';
import type { AutodeskResource, AutodeskShapedFixture } from './fixtures/autodesk.js';

/**
 * A `ModelSourceConnector` that answers from an Autodesk-shaped fixture: no network, no vendor. It does what the
 * real connector does inside its own package: reads hubs, projects, folder contents and versions page by page, maps
 * them to the source-neutral types and drops who saved what. TEST-ONLY (ADR 0020 decision 15).
 */

/** Which call the synthetic source was asked, for request budget and "how many calls" tests. */
export type SyntheticModelCallClass = 'projects' | 'folders' | 'versions' | 'download';

export interface SyntheticModelSourceConnectorOptions {
  fixture: AutodeskShapedFixture;
  /** Default `synthetic_models`. */
  sourceSystem?: string;
  health?: Pick<ConnectorHealth, 'ok' | 'code'>;
  now?: () => Date;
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

export class SyntheticModelSourceConnector implements ModelSourceConnector {
  readonly sourceSystem: string;
  /** Every call the synthetic source answered, in order. */
  readonly calls: { endpointClass: SyntheticModelCallClass; id: string }[] = [];
  private readonly fixture: AutodeskShapedFixture;
  private readonly failures = new Map<string, Error>();
  private healthAnswer: Pick<ConnectorHealth, 'ok' | 'code'>;
  private readonly now: () => Date;

  constructor(options: SyntheticModelSourceConnectorOptions) {
    this.fixture = options.fixture;
    this.sourceSystem = options.sourceSystem ?? 'synthetic_models';
    this.healthAnswer = options.health ?? { ok: true };
    this.now = options.now ?? (() => new Date());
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
    const hubs = this.fixture.hubs.data.filter((h) => h.type === 'hubs');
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
          projects.push({
            externalId: row.id,
            hubExternalId: hub.id,
            name,
            ...(hubName !== undefined ? { hubName } : {}),
            ...(region !== undefined ? { region } : {}),
          });
        }
        invalidTotal += invalidRows;
        // One page is held back, so the last one can say so.
        if (pending) yield pending;
        pending = { projects, last: false, complete: false, invalidRows, attempts: 1 };
      }
    }
    yield pending
      ? { ...pending, last: true, complete: invalidTotal === 0 }
      : { projects: [], last: true, complete: true, invalidRows: 0, attempts: 1 };
  }

  async *walkFolders(
    project: SourceModelProjectRef,
    from?: { folderExternalId: string },
    options: WalkFoldersOptions = {},
  ): AsyncIterable<SourceModelItemPage> {
    const fileTypes = options.fileTypes?.map((t) => t.toLowerCase());
    const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
    let incompleteReason: string | undefined;
    let invalidTotal = 0;
    let pending: SourceModelItemPage | undefined;

    // Breadth first: a folder is always yielded before what is in it.
    const queue: { id: string; path: string; depth: number; parent?: string }[] = [];
    if (from) {
      queue.push({ id: from.folderExternalId, path: '', depth: 1 });
    } else {
      await this.request('folders', project.externalId, options.signal);
      const top = this.fixture.topFoldersByProject[project.externalId];
      if (!top) throw new Error('synthetic source: unknown project');
      for (const row of top.data) queue.push({ id: row.id, path: '', depth: 1 });
    }

    while (queue.length > 0) {
      const current = queue.shift()!;
      const pages = this.fixture.contentsByFolder[current.id];
      if (!pages) throw new Error('synthetic source: unknown folder');
      for (const page of pages) {
        await this.request('folders', current.id, options.signal);
        const items: SourceModelItem[] = [];
        let invalidRows = 0;
        for (const row of page.data) {
          const mapped = this.mapItem(row, current, from === undefined && current.depth === 1);
          if (!mapped) {
            invalidRows += 1;
            continue;
          }
          if (mapped.kind === 'folder') {
            if (current.depth >= maxDepth) incompleteReason = 'max_depth';
            else queue.push({ id: mapped.externalId, path: mapped.path, depth: current.depth + 1 });
          } else if (
            fileTypes &&
            !(mapped.fileType !== undefined && fileTypes.includes(mapped.fileType))
          ) {
            continue;
          }
          items.push(mapped);
        }
        invalidTotal += invalidRows;
        if (pending) yield pending;
        pending = { items, last: false, complete: false, invalidRows, attempts: 1 };
      }
    }
    const complete = incompleteReason === undefined && invalidTotal === 0;
    const reason = incompleteReason ?? (invalidTotal > 0 ? 'invalid_rows' : undefined);
    yield {
      ...(pending ?? { items: [], invalidRows: 0, attempts: 1 }),
      last: true,
      complete,
      ...(reason !== undefined ? { incompleteReason: reason } : {}),
    };
  }

  async listVersions(
    item: { externalId: string; project: SourceModelProjectRef },
    options: ListVersionsOptions = {},
  ): Promise<SourceModelVersion[]> {
    await this.request('versions', item.externalId, options.signal);
    const document = this.fixture.versionsByItem[item.externalId];
    if (!document) throw new Error('synthetic source: unknown item');
    const versions: SourceModelVersion[] = [];
    for (const row of document.data) {
      const attributes = row.attributes ?? {};
      const versionNo = attributes.versionNumber;
      if (row.type !== 'versions' || typeof versionNo !== 'number') continue;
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
    return versions;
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

  private mapItem(
    row: AutodeskResource,
    parent: { id: string; path: string },
    parentIsStart: boolean,
  ): SourceModelItem | undefined {
    const name = text(row.attributes?.displayName) ?? text(row.attributes?.name);
    if (!row.id || name === undefined) return undefined;
    const path = parent.path === '' ? name : `${parent.path}/${name}`;
    const link = parentIsStart ? {} : { parentExternalId: parent.id };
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

  private async request(
    endpointClass: SyntheticModelCallClass,
    id: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    signal?.throwIfAborted();
    await Promise.resolve();
    signal?.throwIfAborted();
    this.calls.push({ endpointClass, id });
    const failure = this.failures.get(id);
    if (failure) throw failure;
  }
}
