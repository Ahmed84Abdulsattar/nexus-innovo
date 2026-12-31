import type { ConnectorCallOptions, ConnectorHealth } from './connector-health.js';

/**
 * A source of model files and drawings: the BIM team's own storage (ADR 0018, ADR 0020 decision 5). READ-ONLY: the
 * interface has no method that writes to the source and none that starts a conversion there. The worker fills a
 * catalogue from it (`bim.source_project`, `source_item`, `source_version`) and never creates a model version.
 *
 * No person is carried: who saved or changed a file is dropped inside the connector (`bim.source_version` stores no
 * name or email). `test/daily-fact-page.guard.test.ts` pins the fields of these types too.
 */

/** One project the connector's account can see. */
export interface SourceModelProject {
  externalId: string;
  /** The source's hub (account) that holds the project. */
  hubExternalId: string;
  /** As reported; absent when the source sends none. */
  hubName?: string;
  /** As reported. */
  name: string;
  /** The region the hub list reports. The connector sends it back with every call for this project. */
  region?: string;
  /**
   * The project's own code in the source (its job number), exactly as reported: no change of case, nothing cut but
   * the spaces at its ends. Absent when the source reports none. The worker links a source project to a Nexus
   * project only by an exact match of this code (Q490), never by a name.
   */
  jobNumber?: string;
}

/** Why a hub of the source was not read at all. */
export type SourceModelHubNotReadReason =
  /** The hub reports a region the connector does not know: it is never read with a guessed region. */
  'region_unknown';

/**
 * A hub (account) the connector left out of the project list, so none of its projects is listed (P2-50c, Q692). Said,
 * never dropped in silence: the worker shows it in integration health.
 */
export interface SourceModelHubNotRead {
  externalId: string;
  /** As reported; absent when the source sends none. */
  name?: string;
  reason: SourceModelHubNotReadReason;
}

/** One page of the project list. */
export interface SourceModelProjectPage {
  projects: SourceModelProject[];
  /** True on the last page of the walk. */
  last: boolean;
  /**
   * True only on the last page, and only when every hub and every page was read and no row was invalid. A project
   * is retired only after a complete list. A list with a hub that was not read (`hubsNotRead`) is never complete.
   */
  complete: boolean;
  /** Rows dropped as invalid on this page (count only). A hub that was not read is not an invalid row. */
  invalidRows: number;
  /** HTTP requests this page took, retries included. */
  attempts: number;
  /**
   * ONLY ON THE LAST PAGE, and only when there is one: the hubs the connector did not read (P2-50c). Absent means
   * every hub of the hub list was read.
   */
  hubsNotRead?: SourceModelHubNotRead[];
}

/** `folder` or `file` (`bim.source_item.kind`). */
export type SourceModelItemKind = 'folder' | 'file';

/** One folder or file of a project's tree. */
export interface SourceModelItem {
  /** The source's lineage id: stable over versions and renames. */
  externalId: string;
  /** The folder above. Absent for a top folder of the project (the project's root is not an item itself). */
  parentExternalId?: string;
  kind: SourceModelItemKind;
  /** As the BIM team named it. */
  name: string;
  /**
   * The path as text, for display and search. ALWAYS ABSOLUTE FROM THE PROJECT'S ROOT, the item's own name
   * included, parts joined with `/` (`Project Files/Models/Tower.rvt`), whatever folder the walk started from:
   * the same item has the same path in a walk of the whole project and in a walk of one folder.
   */
  path: string;
  /** Files only: the extension as reported, lower case, without the dot. */
  fileType?: string;
  /** Files only: the number of the newest version, when the listing carries it. */
  latestVersionNo?: number;
}

/** One page of a folder walk. */
export interface SourceModelItemPage {
  items: SourceModelItem[];
  /**
   * The folders whose OWN contents (the items directly in them, not what is below those) were read to the end
   * with this page, by `externalId`; the start folder of the walk can be one of them. Like `completedDays` of a
   * daily fact page: a walk that is cut by `maxDepth`, by the run's time limit or by an error still says which
   * folders it finished. "Read to the end" is AMONG THE FILE TYPES THE WALK ASKED FOR (`fileTypes`): a completed
   * folder yielded all its folders and all its files of those types, and says nothing about files of other
   * types. So what is missing from a completed folder may be counted as missed only among those file types (every
   * file, when the walk named none); a folder not listed here changes nothing. A folder is listed at most once
   * per walk, and no item of it comes after.
   */
  completedFolders: string[];
  /** True on the last page of the walk. */
  last: boolean;
  /**
   * True only on the last page, and only when every folder below the start was read to its end, none was cut by
   * `maxDepth` or a cap, and no row was invalid: then every folder of the walk is in some page's
   * `completedFolders`. A walk of the whole project that is complete also means the list of top folders is.
   */
  complete: boolean;
  /** Rows dropped as invalid on this page (count only). */
  invalidRows: number;
  /** HTTP requests this page took, retries included. */
  attempts: number;
  /** Why the walk is not complete, as a short code (for example `max_depth`). For logs only. */
  incompleteReason?: string;
}

/** The versions of one file, as one answer. */
export interface SourceModelVersionList {
  /** Any order. The caller sorts by `versionNo`. */
  versions: SourceModelVersion[];
  /**
   * Rows of the source's answer that were dropped as unusable (count only). When it is not 0 the list may miss a
   * version: the caller does not move "the newest version" on from such a list.
   */
  skippedInvalid: number;
  /** HTTP requests the list took, retries and further pages included. Absent: one. */
  attempts?: number;
}

/** One version of one file. Who saved it is not carried. */
export interface SourceModelVersion {
  externalId: string;
  versionNo: number;
  /** When it was saved in the source. */
  sourceCreatedAt?: Date;
  sizeBytes?: number;
  /** The authoring tool's release, as reported. */
  authoringVersion?: string;
  /** Whether the source already holds a converted copy. Read from what exists; never requested. */
  hasDerivative?: boolean;
}

/** The project a walk runs in. `region` is sent back to the source as it was listed. */
export interface SourceModelProjectRef {
  externalId: string;
  hubExternalId: string;
  region?: string;
}

/**
 * The folder a walk starts from. `path` is that folder's own absolute path (as an earlier walk reported it), so the
 * items below it get absolute paths without another request.
 */
export interface SourceModelFolderRef {
  folderExternalId: string;
  path: string;
}

export type ListModelProjectsOptions = ConnectorCallOptions;

export interface WalkFoldersOptions extends ConnectorCallOptions {
  /**
   * How many levels below the start are listed. The items directly below the start are level 1 (in a walk of the
   * whole project: the top folders). A folder on level `maxDepth` is listed and not opened; the walk is then not
   * complete, and that folder is not in `completedFolders`.
   *
   * A WHOLE NUMBER, 1 OR MORE. Absent: no limit. Any other value (0, a negative number, a fraction, NaN,
   * Infinity) is a mistake of the caller: the walk rejects with a `RangeError` before it calls the source.
   */
  maxDepth?: number;
  /** Only files of these types are returned (lower case, no dot). Folders are always returned. */
  fileTypes?: readonly string[];
}

export type ListVersionsOptions = ConnectorCallOptions;

export interface DownloadVersionOptions extends ConnectorCallOptions {
  /**
   * Required. The connector refuses a file the source says is larger, and ends the stream with an error once more
   * bytes than this have passed.
   */
  maxBytes: number;
  /**
   * Optional. The longest the whole download may take, in milliseconds, from the call to the last byte (P2-SEC,
   * Q785). Past it the request, or the stream, ends with an error. Absent: no overall limit, only the connector's
   * own timeouts (Autodesk: no byte for `streamIdleTimeoutMs` ends the stream). The caller's `signal` ends it too.
   */
  deadlineMs?: number;
}

export interface ModelSourceConnector {
  /** `core.source_system.code`. */
  readonly sourceSystem: string;

  /** Every project the account can see, over all hubs. */
  listProjects(options?: ListModelProjectsOptions): AsyncIterable<SourceModelProjectPage>;

  /**
   * The folders and files below `from`, or the whole project when `from` is absent, a parent always before its
   * children. In a walk of the whole project the top folders are items too (with no `parentExternalId`). With
   * `from`, the start folder itself is not returned again and its direct children name it as their parent.
   * Every page says which folders were finished (`completedFolders`); the last page says whether the whole walk
   * was complete.
   */
  walkFolders(
    project: SourceModelProjectRef,
    from?: SourceModelFolderRef,
    options?: WalkFoldersOptions,
  ): AsyncIterable<SourceModelItemPage>;

  /** The versions of one file, with the count of rows that had to be dropped. */
  listVersions(
    item: { externalId: string; project: SourceModelProjectRef },
    options?: ListVersionsOptions,
  ): Promise<SourceModelVersionList>;

  /** The bytes of one version, as stored in the source. Never a converted copy the call would have to order. */
  downloadVersion(
    version: { externalId: string; project: SourceModelProjectRef },
    options: DownloadVersionOptions,
  ): Promise<NodeJS.ReadableStream>;

  health(options?: ConnectorCallOptions): Promise<ConnectorHealth>;
}

// ---------------------------------------------------------------------------------------------------------------
// What is INSIDE one file version: its sheets and views, its levels, and which 2D view shows which level (P2-39).
// Read from what the source has already made of the file. Nothing is converted, ordered or downloaded for it.
// ---------------------------------------------------------------------------------------------------------------

/** One sheet or view of a file version: something a viewer can open. */
export interface SourceModelView {
  /** The id the source's viewer opens it by. Unique inside one file version. */
  externalId: string;
  /** As the model names it. NEVER used to tie a view to a level. */
  name: string;
  dimension: '2d' | '3d';
  /** Only when the model's own data says which it is. Absent: the source does not say; it is not guessed. */
  kind?: 'sheet' | 'view';
}

/** One level of a model file, as the source reports it. */
export interface SourceModelLevel {
  /** The level's own id inside the model. Absent when the source gives none. */
  guid?: string;
  name: string;
  /** As reported: no scale, no rounding. The unit is `SourceModelVersionDetail.elevationUnit`, when stated. */
  elevation?: number;
  height?: number;
  buildingStory?: boolean;
}

/**
 * "This 2D view shows this level", as THE MODEL'S DATA says it (a level id on the view, never a name).
 * `via`: `view` when the view itself is the plan of the level, `sheet` when it is a sheet that holds that plan.
 */
export interface SourceModelPlanTie {
  levelGuid: string;
  viewExternalId: string;
  via: 'view' | 'sheet';
}

export interface SourceModelVersionDetail {
  /** The state of the source's own conversion of this version, as reported. Absent: the source holds none. */
  derivativeState?: string;
  /** True when the conversion is finished, so the views and levels below are the version's own. */
  converted: boolean;
  /** Empty when not converted. */
  views: SourceModelView[];
  /** True when the version carries level data at all (a model file). False: `levels` is empty and says nothing. */
  hasLevelData: boolean;
  levels: SourceModelLevel[];
  /** The unit of the elevations, only when the source states it. Never guessed. */
  elevationUnit?: string;
  /** At most one entry per (level, view). A level with no entry has no plan. */
  planTies: SourceModelPlanTie[];
  /** Rows of the source's answers that were dropped as unusable (count only). */
  invalidRows: number;
  /**
   * True when the version is converted and nothing was dropped: only then may the caller retire a view or a level
   * that is not listed here.
   */
  complete: boolean;
  /** HTTP requests the read took. */
  attempts: number;
}

/**
 * A source that can say what is inside a file version. A separate interface: a `ModelSourceConnector` of a source
 * with no viewer does not have it.
 */
export interface ModelVersionDetailReader {
  readVersionDetail(
    version: { externalId: string; project: SourceModelProjectRef },
    options?: ConnectorCallOptions,
  ): Promise<SourceModelVersionDetail>;
}

/** Where the source keeps the viewable of a file version: what a viewer needs to open it. No secret. */
export interface SourceModelViewableRef {
  urn: string;
  region: string;
}

/**
 * A source whose own viewer shows a file version. `viewableRef` asks the source NOTHING: it works the reference out
 * from the version's id and its project, the way the source defines it. `undefined`: this version cannot be given
 * to a viewer (for example a region the connector does not know); nothing is guessed.
 */
export interface ModelViewableRefSource {
  viewableRef(version: {
    externalId: string;
    project: SourceModelProjectRef;
  }): SourceModelViewableRef | undefined;
}
