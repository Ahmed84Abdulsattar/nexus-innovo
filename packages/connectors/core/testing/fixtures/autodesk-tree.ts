import type {
  AutodeskDocument,
  AutodeskResource,
  AutodeskShapedFixture,
  SyntheticVersionDetail,
} from './autodesk.js';

/**
 * A SYNTHETIC tree shaped like the Autodesk Data Management answers (hubs, projects, top folders, folder contents,
 * item versions), built and CHANGED by a test: add a project, a folder, a file or a version, move a file, remove a
 * folder. `fixture` is the live object a `SyntheticModelSourceConnector` reads, so the next walk sees the change.
 * TEST-ONLY, like everything in the kit: every id and name is invented, and no hub sent any of it.
 *
 * The rows carry the user names the real API sends (`createUserName` …), so a job test can check that none is
 * stored.
 */

const doc = (data: AutodeskResource[]): AutodeskDocument => ({
  jsonapi: { version: '1.0' },
  links: { self: { href: 'https://source.invalid/self' } },
  data,
});

const PERSON = {
  createUserId: 'SYNUSER000009',
  createUserName: 'Synthetic Person Nine',
  lastModifiedUserName: 'Synthetic Person Nine',
};

export interface AutodeskShapedTreeOptions {
  /** Rows per page of a project list or of a folder's contents. Default 200. */
  pageSize?: number;
  /** The hub's region, as the hub list reports it. Default `EMEA`. */
  region?: string;
}

export class AutodeskShapedTree {
  readonly hubId = 'b.00000000-0000-4000-8000-00000000f001';
  readonly fixture: AutodeskShapedFixture;
  private readonly pageSize: number;
  private counter = 0;
  /** The rows of each list, unpaged; `fixture` is rebuilt from them after every change. */
  private readonly projects: AutodeskResource[] = [];
  private readonly children = new Map<string, AutodeskResource[]>();
  private readonly parentOf = new Map<string, string>();
  private readonly removedProjects = new Map<string, AutodeskResource>();

  constructor(options: AutodeskShapedTreeOptions = {}) {
    this.pageSize = options.pageSize ?? 200;
    this.fixture = {
      hubs: doc([
        {
          type: 'hubs',
          id: this.hubId,
          attributes: {
            name: 'Synthetic tree hub',
            region: options.region ?? 'EMEA',
            extension: { type: 'hubs:autodesk.bim360:Account', version: '1.0' },
          },
        },
      ]),
      projectsByHub: { [this.hubId]: [] },
      topFoldersByProject: {},
      contentsByFolder: {},
      versionsByItem: {},
      bytesByVersion: {},
    };
  }

  private next(): string {
    this.counter += 1;
    return String(this.counter).padStart(6, '0');
  }

  private pages(rows: AutodeskResource[]): AutodeskDocument[] {
    const out: AutodeskDocument[] = [];
    for (let i = 0; i < rows.length; i += this.pageSize) {
      out.push(doc(rows.slice(i, i + this.pageSize)));
    }
    return out.length > 0 ? out : [doc([])];
  }

  private publish(folderId: string): void {
    this.fixture.contentsByFolder[folderId] = this.pages(this.children.get(folderId) ?? []);
  }

  private publishProjects(): void {
    this.fixture.projectsByHub[this.hubId] = this.pages(this.projects);
  }

  /** A project with one top folder. Returns both ids. */
  addProject(
    name: string,
    options: { jobNumber?: string } = {},
  ): { projectId: string; topFolderId: string } {
    const n = this.next();
    const projectId = `b.00000000-0000-4000-8000-000000${n}`;
    const topFolderId = `urn:adsk.wipprod:fs.folder:co.syn-tree-${n}`;
    this.projects.push({
      type: 'projects',
      id: projectId,
      attributes: {
        name,
        // SYNTHETIC: where the real source reports a project's job number is not verified (Q600).
        ...(options.jobNumber !== undefined ? { jobNumber: options.jobNumber } : {}),
        extension: { type: 'projects:autodesk.bim360:Project', version: '1.0' },
      },
      relationships: { rootFolder: { data: { type: 'folders', id: topFolderId } } },
    });
    this.fixture.topFoldersByProject[projectId] = doc([
      this.folderRow(topFolderId, 'Project Files'),
    ]);
    this.children.set(topFolderId, []);
    this.publish(topFolderId);
    this.publishProjects();
    return { projectId, topFolderId };
  }

  /** The source now reports this job number for the project (undefined: none). */
  setJobNumber(projectId: string, jobNumber: string | undefined): void {
    const row = this.projects.find((p) => p.id === projectId);
    if (!row) throw new Error('synthetic tree: unknown project');
    const rest = Object.fromEntries(
      Object.entries(row.attributes ?? {}).filter(([key]) => key !== 'jobNumber'),
    );
    row.attributes = { ...rest, ...(jobNumber !== undefined ? { jobNumber } : {}) };
    this.publishProjects();
  }

  /** The project is gone from the project list. Its folders stay in the fixture, unlisted. */
  removeProject(projectId: string): void {
    const at = this.projects.findIndex((p) => p.id === projectId);
    if (at < 0) throw new Error('synthetic tree: unknown project');
    this.removedProjects.set(projectId, this.projects.splice(at, 1)[0]!);
    this.publishProjects();
  }

  /** A removed project is in the project list again, with the folders it had. */
  restoreProject(projectId: string): void {
    const row = this.removedProjects.get(projectId);
    if (!row) throw new Error('synthetic tree: unknown project');
    this.removedProjects.delete(projectId);
    this.projects.push(row);
    this.publishProjects();
  }

  addFolder(parentFolderId: string, name: string): string {
    const id = `urn:adsk.wipprod:fs.folder:co.syn-tree-${this.next()}`;
    this.rowsOf(parentFolderId).push(this.folderRow(id, name));
    this.parentOf.set(id, parentFolderId);
    this.children.set(id, []);
    this.publish(id);
    this.publish(parentFolderId);
    return id;
  }

  /** A file with `versions` versions (default 1). Returns the item's lineage id. */
  addFile(folderId: string, name: string, versions = 1): string {
    const id = `urn:adsk.wipprod:dm.lineage:syn-tree-${this.next()}`;
    this.rowsOf(folderId).push({
      type: 'items',
      id,
      attributes: {
        displayName: name,
        createTime: '2026-02-03T06:00:00.0000000Z',
        lastModifiedTime: '2026-02-09T06:00:00.0000000Z',
        ...PERSON,
        hidden: false,
        extension: { type: 'items:autodesk.bim360:File', version: '1.0' },
      },
      relationships: { tip: { data: { type: 'versions', id: this.versionId(id, 1) } } },
    });
    this.parentOf.set(id, folderId);
    this.fixture.versionsByItem[id] = doc([]);
    for (let i = 0; i < versions; i++) this.addVersion(id);
    this.publish(folderId);
    return id;
  }

  /** One more version of a file; the folder listing's tip moves to it. Returns the version id. */
  addVersion(itemId: string, options: { derivative?: boolean; sizeBytes?: number } = {}): string {
    const list = this.fixture.versionsByItem[itemId];
    const folderId = this.parentOf.get(itemId);
    if (!list || folderId === undefined) throw new Error('synthetic tree: unknown item');
    const n = list.data.length + 1;
    const row = this.rowsOf(folderId).find((r) => r.id === itemId)!;
    const name = String(row.attributes?.displayName);
    const id = this.versionId(itemId, n);
    list.data.unshift({
      type: 'versions',
      id,
      attributes: {
        name,
        displayName: name,
        versionNumber: n,
        createTime: `2026-03-${String(Math.min(n, 28)).padStart(2, '0')}T06:00:00.0000000Z`,
        ...PERSON,
        storageSize: options.sizeBytes ?? 1_000_000 + n,
        extension: { type: 'versions:autodesk.bim360:File', version: '1.0', data: {} },
      },
      relationships: {
        item: { data: { type: 'items', id: itemId } },
        ...(options.derivative
          ? { derivatives: { data: { type: 'derivatives', id: `syn-tree-derivative-${n}` } } }
          : {}),
      },
    });
    row.relationships = { tip: { data: { type: 'versions', id } } };
    this.publish(folderId);
    return id;
  }

  /** The id of the newest version of a file. */
  newestVersionId(itemId: string): string {
    const id = this.fixture.versionsByItem[itemId]?.data[0]?.id;
    if (id === undefined) throw new Error('synthetic tree: unknown item');
    return id;
  }

  /**
   * What is inside a version (its views, levels and plan ties), as the source would report it once it has converted
   * the version. `undefined` takes it away again: the version is then not converted.
   */
  setDetail(versionId: string, detail: SyntheticVersionDetail | undefined): void {
    const all = (this.fixture.detailByVersion ??= {});
    if (detail) all[versionId] = detail;
    else delete all[versionId];
  }

  /** The newest version of a file is gone from its version list (and the tip moves back). */
  removeNewestVersion(itemId: string): void {
    const list = this.fixture.versionsByItem[itemId];
    const folderId = this.parentOf.get(itemId);
    if (!list || folderId === undefined || list.data.length < 2) {
      throw new Error('synthetic tree: no version to remove');
    }
    list.data.shift();
    const row = this.rowsOf(folderId).find((r) => r.id === itemId)!;
    row.relationships = { tip: { data: { type: 'versions', id: list.data[0]!.id } } };
    this.publish(folderId);
  }

  /** The same item (same lineage id) is now in another folder. */
  move(itemId: string, toFolderId: string): void {
    const from = this.parentOf.get(itemId);
    if (from === undefined) throw new Error('synthetic tree: unknown item');
    const rows = this.rowsOf(from);
    const [row] = rows.splice(
      rows.findIndex((r) => r.id === itemId),
      1,
    );
    this.rowsOf(toFolderId).push(row!);
    this.parentOf.set(itemId, toFolderId);
    this.publish(from);
    this.publish(toFolderId);
  }

  /** A folder or a file is gone from its parent's listing. What was below a folder is no longer reachable. */
  remove(id: string): void {
    const parent = this.parentOf.get(id);
    if (parent === undefined) throw new Error('synthetic tree: unknown item');
    const rows = this.rowsOf(parent);
    rows.splice(
      rows.findIndex((r) => r.id === id),
      1,
    );
    this.parentOf.delete(id);
    this.publish(parent);
  }

  private rowsOf(folderId: string): AutodeskResource[] {
    const rows = this.children.get(folderId);
    if (!rows) throw new Error('synthetic tree: unknown folder');
    return rows;
  }

  private versionId(itemId: string, n: number): string {
    return `${itemId.replace('dm.lineage:', 'fs.file:vf.')}?version=${n}`;
  }

  private folderRow(id: string, name: string): AutodeskResource {
    return {
      type: 'folders',
      id,
      attributes: {
        name,
        displayName: name,
        createTime: '2026-02-02T06:00:00.0000000Z',
        ...PERSON,
        hidden: false,
        extension: { type: 'folders:autodesk.bim360:Folder', version: '1.0' },
      },
    };
  }
}
