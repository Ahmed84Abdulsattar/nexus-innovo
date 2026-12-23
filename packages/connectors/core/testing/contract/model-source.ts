import { describe, expect, it } from 'vitest';
import type {
  ModelSourceConnector,
  SourceModelItem,
  SourceModelItemPage,
  SourceModelProject,
  SourceModelProjectPage,
  SourceModelProjectRef,
  SourceModelVersion,
} from '../../src/model-source-connector.js';
import {
  SOURCE_SYSTEM_PATTERN,
  abortedSignal,
  deepKeys,
  drain,
  extraKeys,
  healthViolations,
  isCount,
  isDate,
  isText,
} from './checks.js';

/**
 * The contract every `ModelSourceConnector` keeps (ADR 0018, ADR 0020 decision 5): read-only, complete walks are
 * marked, a parent comes before its children, and nobody who saved a file is carried.
 */

export const MODEL_PROJECT_KEYS = [
  'externalId',
  'hubExternalId',
  'hubName',
  'name',
  'region',
] as const satisfies readonly (keyof SourceModelProject)[];
export const MODEL_ITEM_KEYS = [
  'externalId',
  'parentExternalId',
  'kind',
  'name',
  'path',
  'fileType',
  'latestVersionNo',
] as const satisfies readonly (keyof SourceModelItem)[];
export const MODEL_VERSION_KEYS = [
  'externalId',
  'versionNo',
  'sourceCreatedAt',
  'sizeBytes',
  'authoringVersion',
  'hasDerivative',
] as const satisfies readonly (keyof SourceModelVersion)[];
const PAGE_KEYS = ['last', 'complete', 'invalidRows', 'attempts', 'incompleteReason'] as const;

/** The only members a model source connector may have: nothing that writes, nothing that starts a conversion. */
export const MODEL_SOURCE_METHODS = [
  'listProjects',
  'walkFolders',
  'listVersions',
  'downloadVersion',
  'health',
] as const satisfies readonly (keyof ModelSourceConnector)[];
/** Public method names that would write to the source or order work there. */
const WRITE_METHOD_PATTERN =
  /^(create|update|delete|remove|put|post|patch|write|upload|rename|move|copy|convert|translate|start|submit|publish|order)/i;
/** Key names that would mean "who did it" is being carried. `authoringVersion` is a tool release, not a person. */
const WHO_KEY_PATTERN = /user|person|email|creator|createdby|modifiedby|owner|author(?!ing)/i;

function pageViolations(
  pages: readonly (SourceModelProjectPage | SourceModelItemPage)[],
  listKey: 'projects' | 'items',
): string[] {
  const out: string[] = [];
  if (pages.length === 0)
    return ['the walk yielded no page (an empty walk still yields its last page)'];
  pages.forEach((page, index) => {
    const isFinal = index === pages.length - 1;
    const extra = extraKeys(page, [listKey, ...PAGE_KEYS]);
    if (extra.length > 0) out.push(`page ${index}: unknown keys ${extra.join(', ')}`);
    if (page.last !== isFinal) out.push(`page ${index}: last is ${String(page.last)}`);
    if (page.complete && !isFinal) out.push(`page ${index}: complete before the last page`);
    if (!isCount(page.invalidRows)) out.push(`page ${index}: invalidRows is not a count`);
    if (!isCount(page.attempts)) out.push(`page ${index}: attempts is not a count`);
  });
  const final = pages[pages.length - 1];
  if (final?.complete && pages.some((p) => p.invalidRows > 0)) {
    out.push('the walk is complete although rows were invalid');
  }
  return out;
}

export function modelProjectPagesViolations(pages: readonly SourceModelProjectPage[]): string[] {
  const out = pageViolations(pages, 'projects');
  const seen = new Set<string>();
  for (const project of pages.flatMap((p) => p.projects)) {
    const where = `project ${String(project.externalId)}`;
    const extra = extraKeys(project, MODEL_PROJECT_KEYS);
    if (extra.length > 0) out.push(`${where}: unknown keys ${extra.join(', ')}`);
    if (!isText(project.externalId)) out.push(`${where}: externalId is empty`);
    if (seen.has(project.externalId)) out.push(`${where}: listed twice`);
    seen.add(project.externalId);
    if (!isText(project.hubExternalId)) out.push(`${where}: hubExternalId is empty`);
    if (!isText(project.name)) out.push(`${where}: name is empty`);
    for (const key of ['hubName', 'region'] as const) {
      if (project[key] !== undefined && !isText(project[key]))
        out.push(`${where}: ${key} is empty`);
    }
  }
  return out;
}

export function modelItemPagesViolations(
  pages: readonly SourceModelItemPage[],
  options: { fileTypes?: readonly string[]; startFolderExternalId?: string } = {},
): string[] {
  const out = pageViolations(pages, 'items');
  const folders = new Set<string>();
  if (options.startFolderExternalId !== undefined) folders.add(options.startFolderExternalId);
  const seen = new Set<string>();
  for (const item of pages.flatMap((p) => p.items)) {
    const where = `item ${String(item.externalId)}`;
    const extra = extraKeys(item, MODEL_ITEM_KEYS);
    if (extra.length > 0) out.push(`${where}: unknown keys ${extra.join(', ')}`);
    if (!isText(item.externalId)) out.push(`${where}: externalId is empty`);
    if (seen.has(item.externalId)) out.push(`${where}: listed twice`);
    seen.add(item.externalId);
    if (!isText(item.name)) out.push(`${where}: name is empty`);
    if (!isText(item.path)) out.push(`${where}: path is empty`);
    if (item.kind !== 'folder' && item.kind !== 'file')
      out.push(`${where}: kind is not folder or file`);
    if (item.parentExternalId !== undefined && !folders.has(item.parentExternalId)) {
      out.push(`${where}: its parent was not yielded before it`);
    }
    if (item.kind === 'folder') {
      folders.add(item.externalId);
      if (item.fileType !== undefined || item.latestVersionNo !== undefined) {
        out.push(`${where}: a folder with file fields`);
      }
    } else {
      if (item.fileType !== undefined && !/^[a-z0-9]{1,16}$/.test(item.fileType)) {
        out.push(`${where}: fileType must be lower case without a dot`);
      }
      if (
        options.fileTypes &&
        !(item.fileType !== undefined && options.fileTypes.includes(item.fileType))
      ) {
        out.push(`${where}: a file type the walk did not ask for`);
      }
      if (
        item.latestVersionNo !== undefined &&
        !(Number.isInteger(item.latestVersionNo) && item.latestVersionNo >= 1)
      ) {
        out.push(`${where}: latestVersionNo is not a whole number >= 1`);
      }
    }
  }
  return out;
}

export function modelVersionsViolations(versions: readonly SourceModelVersion[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const numbers = new Set<number>();
  for (const version of versions) {
    const where = `version ${String(version.externalId)}`;
    const extra = extraKeys(version, MODEL_VERSION_KEYS);
    if (extra.length > 0) out.push(`${where}: unknown keys ${extra.join(', ')}`);
    if (!isText(version.externalId)) out.push(`${where}: externalId is empty`);
    if (seen.has(version.externalId)) out.push(`${where}: listed twice`);
    seen.add(version.externalId);
    if (!(Number.isInteger(version.versionNo) && version.versionNo >= 1)) {
      out.push(`${where}: versionNo is not a whole number >= 1`);
    }
    if (numbers.has(version.versionNo)) out.push(`${where}: versionNo used twice`);
    numbers.add(version.versionNo);
    if (version.sourceCreatedAt !== undefined && !isDate(version.sourceCreatedAt)) {
      out.push(`${where}: sourceCreatedAt is not a valid Date`);
    }
    if (version.sizeBytes !== undefined && !isCount(version.sizeBytes)) {
      out.push(`${where}: sizeBytes is not a count`);
    }
    if (version.authoringVersion !== undefined && !isText(version.authoringVersion)) {
      out.push(`${where}: authoringVersion is empty`);
    }
    if (version.hasDerivative !== undefined && typeof version.hasDerivative !== 'boolean') {
      out.push(`${where}: hasDerivative is not a boolean`);
    }
  }
  const who = [...deepKeys(versions)].filter((key) => WHO_KEY_PATTERN.test(key));
  if (who.length > 0) out.push(`versions carry who-did-it keys: ${who.join(', ')}`);
  return out;
}

/** Public method names of the connector (own and inherited, without `Object`'s) that look like a write. */
export function writeLikeMethods(connector: object): string[] {
  const names = new Set<string>();
  for (
    let o: object | null = connector;
    o && o !== Object.prototype;
    o = Object.getPrototypeOf(o) as object | null
  ) {
    for (const key of Object.getOwnPropertyNames(o)) {
      if (key === 'constructor' || key.startsWith('_') || key.startsWith('#')) continue;
      const descriptor = Object.getOwnPropertyDescriptor(o, key);
      if (typeof descriptor?.value === 'function') names.add(key);
    }
  }
  return [...names].filter((key) => WRITE_METHOD_PATTERN.test(key));
}

async function readAll(stream: NodeJS.ReadableStream): Promise<number> {
  let bytes = 0;
  for await (const chunk of stream) {
    bytes +=
      typeof chunk === 'string' ? Buffer.byteLength(chunk) : (chunk as Uint8Array).byteLength;
  }
  return bytes;
}

export interface ModelSourceContractSubject {
  connector: ModelSourceConnector;
  /**
   * A file version whose bytes the connector's fake transport can serve, for the download checks. Leave out for a
   * source whose test double has none: the download checks then only run the refusal of a tiny `maxBytes`.
   */
  downloadable?: { externalId: string; project: SourceModelProjectRef; sizeBytes: number };
}

export function describeModelSourceConnectorContract(
  name: string,
  make: () => ModelSourceContractSubject | Promise<ModelSourceContractSubject>,
): void {
  const firstProjectWithFiles = async (
    connector: ModelSourceConnector,
  ): Promise<{ project: SourceModelProjectRef; pages: SourceModelItemPage[] }> => {
    const projects = (await drain(connector.listProjects())).flatMap((p) => p.projects);
    for (const project of projects) {
      const pages = await drain(connector.walkFolders(project));
      if (pages.some((p) => p.items.some((i) => i.kind === 'file'))) return { project, pages };
    }
    throw new Error(
      'contract: the subject has no project with a file; a walk of nothing proves nothing',
    );
  };

  describe(`ModelSourceConnector contract: ${name}`, () => {
    it('names its source system', async () => {
      const { connector } = await make();
      expect(connector.sourceSystem).toMatch(SOURCE_SYSTEM_PATTERN);
    });

    it('is read-only: no method writes to the source or starts a conversion', async () => {
      const { connector } = await make();
      expect(writeLikeMethods(connector)).toEqual([]);
      for (const method of MODEL_SOURCE_METHODS) expect(typeof connector[method]).toBe('function');
    });

    it('lists projects in pages, the last page marked, each project once', async () => {
      const { connector } = await make();
      const pages = await drain(connector.listProjects());
      expect(modelProjectPagesViolations(pages)).toEqual([]);
      expect(pages.flatMap((p) => p.projects).length).toBeGreaterThan(0);
    });

    it('walks folders parent first, the last page saying whether the walk was complete', async () => {
      const { connector } = await make();
      const { pages } = await firstProjectWithFiles(connector);
      expect(modelItemPagesViolations(pages)).toEqual([]);
    });

    it('returns only the file types asked for', async () => {
      const { connector } = await make();
      const { project, pages } = await firstProjectWithFiles(connector);
      const fileType = pages
        .flatMap((p) => p.items)
        .find((i) => i.fileType !== undefined)?.fileType;
      expect(fileType).toBeDefined();
      const filtered = await drain(
        connector.walkFolders(project, undefined, { fileTypes: [fileType!] }),
      );
      expect(modelItemPagesViolations(filtered, { fileTypes: [fileType!] })).toEqual([]);
      expect(filtered.flatMap((p) => p.items).some((i) => i.kind === 'file')).toBe(true);
    });

    it('does not call a cut walk complete (maxDepth)', async () => {
      const { connector } = await make();
      const { project, pages } = await firstProjectWithFiles(connector);
      const hasFolders = pages.flatMap((p) => p.items).some((i) => i.kind === 'folder');
      if (!hasFolders) return;
      const cut = await drain(connector.walkFolders(project, undefined, { maxDepth: 1 }));
      expect(modelItemPagesViolations(cut)).toEqual([]);
      expect(cut[cut.length - 1]?.complete).toBe(false);
    });

    it('lists the versions of a file without who saved them', async () => {
      const { connector } = await make();
      const { project, pages } = await firstProjectWithFiles(connector);
      const file = pages.flatMap((p) => p.items).find((i) => i.kind === 'file')!;
      const versions = await connector.listVersions({ externalId: file.externalId, project });
      expect(modelVersionsViolations(versions)).toEqual([]);
      expect(versions.length).toBeGreaterThan(0);
    });

    it('downloads at most maxBytes and refuses a larger file', async () => {
      const { connector, downloadable } = await make();
      if (!downloadable) return;
      const { sizeBytes, ...version } = downloadable;
      const stream = await connector.downloadVersion(version, { maxBytes: sizeBytes });
      expect(await readAll(stream)).toBe(sizeBytes);
      // Too small a limit: the call rejects, or the stream ends with an error. It never hands over the whole file.
      await expect(
        connector.downloadVersion(version, { maxBytes: sizeBytes - 1 }).then(readAll),
      ).rejects.toThrow();
    });

    it('starts no call when the signal is already aborted', async () => {
      const { connector } = await make();
      const signal = abortedSignal();
      await expect(drain(connector.listProjects({ signal }))).rejects.toThrow();
      const ref = { externalId: 'contract-none', hubExternalId: 'contract-none' };
      await expect(drain(connector.walkFolders(ref, undefined, { signal }))).rejects.toThrow();
      await expect(
        connector.listVersions({ externalId: 'contract-none', project: ref }, { signal }),
      ).rejects.toThrow();
      await expect(
        connector.downloadVersion(
          { externalId: 'contract-none', project: ref },
          { signal, maxBytes: 1 },
        ),
      ).rejects.toThrow();
    });

    it('answers health with a fixed code, never a message', async () => {
      const { connector } = await make();
      expect(healthViolations(await connector.health())).toEqual([]);
    });
  });
}
