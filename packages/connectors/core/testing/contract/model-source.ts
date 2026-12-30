import { describe, expect, it } from 'vitest';
import type {
  ModelSourceConnector,
  SourceModelHubNotRead,
  SourceModelItem,
  SourceModelItemPage,
  SourceModelProject,
  SourceModelProjectPage,
  SourceModelProjectRef,
  SourceModelVersion,
  SourceModelVersionDetail,
  SourceModelVersionList,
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
  'jobNumber',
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
/** A page of the project list. It has no `completedFolders` and no `incompleteReason`. */
export const MODEL_PROJECT_PAGE_KEYS = [
  'projects',
  'last',
  'complete',
  'invalidRows',
  'attempts',
  // P2-50c (Q692): the hubs that were not read, on the last page only.
  'hubsNotRead',
] as const satisfies readonly (keyof SourceModelProjectPage)[];
/** A hub that was not read (P2-50c). */
export const MODEL_HUB_NOT_READ_KEYS = [
  'externalId',
  'name',
  'reason',
] as const satisfies readonly (keyof SourceModelHubNotRead)[];
/** A page of a folder walk. */
export const MODEL_ITEM_PAGE_KEYS = [
  'items',
  'completedFolders',
  'last',
  'complete',
  'invalidRows',
  'attempts',
  'incompleteReason',
] as const satisfies readonly (keyof SourceModelItemPage)[];
/** Values of `maxDepth` every connector refuses: it is a whole number, 1 or more. */
export const BAD_MAX_DEPTHS = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY] as const;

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
  pageKeys: readonly string[],
): string[] {
  const out: string[] = [];
  if (pages.length === 0)
    return ['the walk yielded no page (an empty walk still yields its last page)'];
  pages.forEach((page, index) => {
    const isFinal = index === pages.length - 1;
    const extra = extraKeys(page, pageKeys);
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
  const out = pageViolations(pages, MODEL_PROJECT_PAGE_KEYS);
  // The hubs that were not read (P2-50c): on the last page only, an array that is never empty, each entry an object
  // with an id and a fixed reason, each id once; a list with one is not complete, and lists no project of that hub.
  // A malformed value is a violation, never a TypeError (review N4).
  const unreadHubs = new Set<string>();
  pages.forEach((page, index) => {
    const hubs: unknown = page.hubsNotRead;
    if (hubs === undefined) return;
    if (index !== pages.length - 1) out.push(`page ${index}: hubsNotRead before the last page`);
    if (!Array.isArray(hubs)) {
      out.push(`page ${index}: hubsNotRead is not an array`);
      return;
    }
    if (hubs.length === 0) {
      out.push(`page ${index}: hubsNotRead is empty (leave it out)`);
      return;
    }
    if (page.complete) out.push(`page ${index}: complete although a hub was not read`);
    (hubs as unknown[]).forEach((entry, at) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        out.push(`page ${index}: hubsNotRead[${at}] is not an object`);
        return;
      }
      const hub = entry as Partial<Record<keyof SourceModelHubNotRead, unknown>>;
      const where = `hub not read ${String(hub.externalId)}`;
      const extra = extraKeys(hub, MODEL_HUB_NOT_READ_KEYS);
      if (extra.length > 0) out.push(`${where}: unknown keys ${extra.join(', ')}`);
      if (!isText(hub.externalId)) {
        out.push(`${where}: externalId is empty`);
      } else {
        if (unreadHubs.has(hub.externalId)) out.push(`${where}: listed twice`);
        unreadHubs.add(hub.externalId);
      }
      if (hub.name !== undefined && !isText(hub.name)) out.push(`${where}: name is empty`);
      if (hub.reason !== 'region_unknown') out.push(`${where}: reason ${String(hub.reason)}`);
    });
  });
  const seen = new Set<string>();
  for (const project of pages.flatMap((p) => p.projects)) {
    const where = `project ${String(project.externalId)}`;
    const extra = extraKeys(project, MODEL_PROJECT_KEYS);
    if (extra.length > 0) out.push(`${where}: unknown keys ${extra.join(', ')}`);
    if (!isText(project.externalId)) out.push(`${where}: externalId is empty`);
    if (seen.has(project.externalId)) out.push(`${where}: listed twice`);
    seen.add(project.externalId);
    if (!isText(project.hubExternalId)) out.push(`${where}: hubExternalId is empty`);
    else if (unreadHubs.has(project.hubExternalId))
      out.push(`${where}: listed, although its hub ${project.hubExternalId} was not read`);
    if (!isText(project.name)) out.push(`${where}: name is empty`);
    for (const key of ['hubName', 'region'] as const) {
      if (project[key] !== undefined && !isText(project[key]))
        out.push(`${where}: ${key} is empty`);
    }
  }
  return out;
}

export interface ModelItemPagesCheckOptions {
  fileTypes?: readonly string[];
  /** The folder the walk started from, when it had one: its id and its own absolute path. */
  from?: { folderExternalId: string; path: string };
}

export function modelItemPagesViolations(
  pages: readonly SourceModelItemPage[],
  options: ModelItemPagesCheckOptions = {},
): string[] {
  const out = pageViolations(pages, MODEL_ITEM_PAGE_KEYS);
  /** Folders an item may name as its parent, with their absolute path. */
  const folders = new Map<string, string>();
  if (options.from) folders.set(options.from.folderExternalId, options.from.path);
  const seen = new Set<string>();
  const completed = new Set<string>();
  for (const [index, page] of pages.entries()) {
    for (const item of page.items) {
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

      if (item.parentExternalId === undefined) {
        // Only a top folder of the project has no parent, and only a walk of the whole project yields one.
        if (options.from) out.push(`${where}: no parent in a walk that started from a folder`);
        else if (item.kind !== 'folder') out.push(`${where}: a file with no parent folder`);
        else if (item.path !== item.name)
          out.push(`${where}: the path of a top folder is its name`);
      } else if (!folders.has(item.parentExternalId)) {
        out.push(`${where}: its parent was not yielded before it`);
      } else {
        // Absolute from the project's root: the parent's path, a slash, the item's own name.
        const expected = `${folders.get(item.parentExternalId)}/${item.name}`;
        if (item.path !== expected)
          out.push(`${where}: path is not absolute ("${expected}" expected)`);
        if (completed.has(item.parentExternalId)) {
          out.push(`${where}: yielded after its folder was completed`);
        }
      }

      if (item.kind === 'folder') {
        folders.set(item.externalId, item.path);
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

    if (!Array.isArray(page.completedFolders)) {
      out.push(`page ${index}: completedFolders is not an array`);
      continue;
    }
    for (const id of page.completedFolders) {
      if (!folders.has(id))
        out.push(`page ${index}: completed folder ${String(id)} was never yielded`);
      if (completed.has(id)) out.push(`page ${index}: folder ${String(id)} completed twice`);
      completed.add(id);
    }
  }

  // A complete walk finished every folder it met, the start folder included.
  if (pages[pages.length - 1]?.complete) {
    const open = [...folders.keys()].filter((id) => !completed.has(id));
    if (open.length > 0)
      out.push(`the walk is complete although folders were not completed: ${open.join(', ')}`);
  }
  return out;
}

/** The rules a `listVersions` answer breaks. */
export function modelVersionListViolations(list: SourceModelVersionList): string[] {
  const out: string[] = [];
  const extra = extraKeys(list, ['versions', 'skippedInvalid', 'attempts']);
  if (extra.length > 0) out.push(`version list: unknown keys ${extra.join(', ')}`);
  if (!isCount(list.skippedInvalid)) out.push('version list: skippedInvalid is not a count');
  if (list.attempts !== undefined && !(isCount(list.attempts) && list.attempts >= 1))
    out.push('version list: attempts is not a count of 1 or more');
  if (!Array.isArray(list.versions)) return [...out, 'version list: versions is not an array'];
  return [...out, ...modelVersionsViolations(list.versions)];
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

    it('does not call a cut walk complete (maxDepth), and still says which folders it finished', async () => {
      const { connector } = await make();
      const { project, pages } = await firstProjectWithFiles(connector);
      const all = pages.flatMap((p) => p.items);
      // Level 1 of a whole-project walk is the top folders: listed, not opened.
      const top = await drain(connector.walkFolders(project, undefined, { maxDepth: 1 }));
      expect(modelItemPagesViolations(top)).toEqual([]);
      expect(top[top.length - 1]?.complete).toBe(false);
      expect(top.flatMap((p) => p.completedFolders)).toEqual([]);
      expect(top.flatMap((p) => p.items).every((i) => i.parentExternalId === undefined)).toBe(true);

      // One level more: the top folders were read to the end and are reported, whatever lies below them.
      const two = await drain(connector.walkFolders(project, undefined, { maxDepth: 2 }));
      expect(modelItemPagesViolations(two)).toEqual([]);
      const topIds = top.flatMap((p) => p.items).map((i) => i.externalId);
      expect(two.flatMap((p) => p.completedFolders).sort()).toEqual([...topIds].sort());
      const deeper = all.some((i) => i.kind === 'folder' && i.parentExternalId !== undefined);
      expect(two[two.length - 1]?.complete).toBe(!deeper);
    });

    it('refuses a maxDepth that is not a whole number of 1 or more', async () => {
      const { connector } = await make();
      const { project, pages } = await firstProjectWithFiles(connector);
      const folder = pages.flatMap((p) => p.items).find((i) => i.kind === 'folder')!;
      const from = { folderExternalId: folder.externalId, path: folder.path };
      for (const maxDepth of BAD_MAX_DEPTHS) {
        await expect(
          drain(connector.walkFolders(project, undefined, { maxDepth })),
          `maxDepth ${String(maxDepth)}`,
        ).rejects.toThrow(RangeError);
        await expect(
          drain(connector.walkFolders(project, from, { maxDepth })),
          `maxDepth ${String(maxDepth)} from a folder`,
        ).rejects.toThrow(RangeError);
      }
    });

    it('a walk from a folder gives the same absolute paths as the walk of the whole project', async () => {
      const { connector } = await make();
      const { project, pages } = await firstProjectWithFiles(connector);
      const all = pages.flatMap((p) => p.items);
      const start = all.find(
        (i) => i.kind === 'folder' && all.some((c) => c.parentExternalId === i.externalId),
      );
      expect(start).toBeDefined();
      const from = { folderExternalId: start!.externalId, path: start!.path };
      const below = await drain(connector.walkFolders(project, from));
      expect(modelItemPagesViolations(below, { from })).toEqual([]);
      const byId = new Map(all.map((i) => [i.externalId, i]));
      const items = below.flatMap((p) => p.items);
      expect(items.length).toBeGreaterThan(0);
      // The start folder is not returned again; everything below it is the very same item as before.
      expect(items.some((i) => i.externalId === start!.externalId)).toBe(false);
      for (const item of items) expect(item).toEqual(byId.get(item.externalId));
      expect(below.flatMap((p) => p.completedFolders)).toContain(start!.externalId);
    });

    it('lists the versions of a file without who saved them', async () => {
      const { connector } = await make();
      const { project, pages } = await firstProjectWithFiles(connector);
      const file = pages.flatMap((p) => p.items).find((i) => i.kind === 'file')!;
      const list = await connector.listVersions({ externalId: file.externalId, project });
      expect(modelVersionListViolations(list)).toEqual([]);
      expect(list.versions.length).toBeGreaterThan(0);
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
        drain(
          connector.walkFolders(
            ref,
            { folderExternalId: 'contract-none', path: 'none' },
            { signal },
          ),
        ),
      ).rejects.toThrow();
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

export const MODEL_VERSION_DETAIL_KEYS = [
  'derivativeState',
  'converted',
  'views',
  'hasLevelData',
  'levels',
  'elevationUnit',
  'planTies',
  'invalidRows',
  'complete',
  'attempts',
] as const;
export const MODEL_VIEW_KEYS = ['externalId', 'name', 'dimension', 'kind'] as const;
export const MODEL_LEVEL_KEYS = ['guid', 'name', 'elevation', 'height', 'buildingStory'] as const;
export const MODEL_PLAN_TIE_KEYS = ['levelGuid', 'viewExternalId', 'via'] as const;

/**
 * The rules a `readVersionDetail` answer breaks (P2-39): closed key lists (so nobody who saved a file can ride
 * along), one row per view id and per level guid, and every plan tie names a 2D view and a level of the same answer.
 */
export function modelVersionDetailViolations(detail: SourceModelVersionDetail): string[] {
  const out: string[] = [];
  const extra = extraKeys(detail, MODEL_VERSION_DETAIL_KEYS);
  if (extra.length > 0) out.push(`detail: unknown keys ${extra.join(', ')}`);
  if (typeof detail.converted !== 'boolean') out.push('detail: converted is not a boolean');
  if (typeof detail.complete !== 'boolean') out.push('detail: complete is not a boolean');
  if (typeof detail.hasLevelData !== 'boolean') out.push('detail: hasLevelData is not a boolean');
  if (!isCount(detail.invalidRows)) out.push('detail: invalidRows is not a count');
  if (!isCount(detail.attempts)) out.push('detail: attempts is not a count');
  if (detail.derivativeState !== undefined && !isText(detail.derivativeState))
    out.push('detail: derivativeState is not text');
  if (detail.elevationUnit !== undefined && !isText(detail.elevationUnit))
    out.push('detail: elevationUnit is not text');
  if (
    !Array.isArray(detail.views) ||
    !Array.isArray(detail.levels) ||
    !Array.isArray(detail.planTies)
  )
    return [...out, 'detail: views, levels and planTies are arrays'];
  if (detail.complete && (!detail.converted || detail.invalidRows > 0))
    out.push('detail: complete although not converted, or rows were dropped');
  if (
    !detail.converted &&
    (detail.views.length > 0 || detail.levels.length > 0 || detail.planTies.length > 0)
  )
    out.push('detail: not converted, and still lists views, levels or ties');
  if (!detail.hasLevelData && detail.levels.length > 0)
    out.push('detail: levels without level data');

  const views = new Map<string, string>();
  for (const view of detail.views) {
    const extraView = extraKeys(view, MODEL_VIEW_KEYS);
    if (extraView.length > 0) out.push(`view: unknown keys ${extraView.join(', ')}`);
    if (!isText(view.externalId) || !isText(view.name))
      out.push('view: externalId and name are text');
    if (view.dimension !== '2d' && view.dimension !== '3d') out.push('view: dimension is 2d or 3d');
    if (view.kind !== undefined && view.kind !== 'sheet' && view.kind !== 'view')
      out.push('view: kind is sheet, view or absent');
    if (views.has(view.externalId)) out.push(`view: ${view.externalId} is listed twice`);
    views.set(view.externalId, view.dimension);
  }
  const guids = new Set<string>();
  for (const level of detail.levels) {
    const extraLevel = extraKeys(level, MODEL_LEVEL_KEYS);
    if (extraLevel.length > 0) out.push(`level: unknown keys ${extraLevel.join(', ')}`);
    if (!isText(level.name)) out.push('level: name is text');
    if (level.guid !== undefined) {
      if (!isText(level.guid)) out.push('level: guid is text');
      if (guids.has(level.guid)) out.push(`level: guid ${level.guid} is listed twice`);
      guids.add(level.guid);
    }
    for (const key of ['elevation', 'height'] as const) {
      const value = level[key];
      if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value)))
        out.push(`level: ${key} is a finite number or absent`);
    }
  }
  const ties = new Set<string>();
  for (const tie of detail.planTies) {
    const extraTie = extraKeys(tie, MODEL_PLAN_TIE_KEYS);
    if (extraTie.length > 0) out.push(`tie: unknown keys ${extraTie.join(', ')}`);
    if (tie.via !== 'view' && tie.via !== 'sheet') out.push('tie: via is view or sheet');
    if (!guids.has(tie.levelGuid)) out.push('tie: names a level that is not in the answer');
    if (views.get(tie.viewExternalId) !== '2d')
      out.push('tie: names a view that is not a 2D view of the answer');
    const key = `${tie.levelGuid}\n${tie.viewExternalId}`;
    if (ties.has(key)) out.push('tie: the same level and view twice');
    ties.add(key);
  }
  return out;
}
