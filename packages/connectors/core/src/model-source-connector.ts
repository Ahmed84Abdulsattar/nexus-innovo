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
}

/** One page of the project list. */
export interface SourceModelProjectPage {
  projects: SourceModelProject[];
  /** True on the last page of the walk. */
  last: boolean;
  /**
   * True only on the last page, and only when every hub and every page was read and no row was invalid. A project
   * is retired only after a complete list.
   */
  complete: boolean;
  /** Rows dropped as invalid on this page (count only). */
  invalidRows: number;
  /** HTTP requests this page took, retries included. */
  attempts: number;
}

/** `folder` or `file` (`bim.source_item.kind`). */
export type SourceModelItemKind = 'folder' | 'file';

/** One folder or file of a project's tree. */
export interface SourceModelItem {
  /** The source's lineage id: stable over versions and renames. */
  externalId: string;
  /** The folder above. Absent directly under the project's root, which is not an item itself. */
  parentExternalId?: string;
  kind: SourceModelItemKind;
  /** As the BIM team named it. */
  name: string;
  /** The folder path as text, for display and search. */
  path: string;
  /** Files only: the extension as reported, lower case, without the dot. */
  fileType?: string;
  /** Files only: the number of the newest version, when the listing carries it. */
  latestVersionNo?: number;
}

/** One page of a folder walk. */
export interface SourceModelItemPage {
  items: SourceModelItem[];
  /** True on the last page of the walk. */
  last: boolean;
  /**
   * True only on the last page, and only when every folder below the start was read to its end, none was cut by
   * `maxDepth` or a cap, and no row was invalid. Items are retired only after a complete walk.
   */
  complete: boolean;
  /** Rows dropped as invalid on this page (count only). */
  invalidRows: number;
  /** HTTP requests this page took, retries included. */
  attempts: number;
  /** Why the walk is not complete, as a short code (for example `max_depth`). For logs only. */
  incompleteReason?: string;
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

export type ListModelProjectsOptions = ConnectorCallOptions;

export interface WalkFoldersOptions extends ConnectorCallOptions {
  /** Folders deeper than this below the start are not opened; the walk is then not complete. */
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
}

export interface ModelSourceConnector {
  /** `core.source_system.code`. */
  readonly sourceSystem: string;

  /** Every project the account can see, over all hubs. */
  listProjects(options?: ListModelProjectsOptions): AsyncIterable<SourceModelProjectPage>;

  /**
   * The folders and files below `from` (or below the project's root when `from` is absent), a parent always before
   * its children. The start folder itself is not returned. The last page says whether the walk was complete.
   */
  walkFolders(
    project: SourceModelProjectRef,
    from?: { folderExternalId: string },
    options?: WalkFoldersOptions,
  ): AsyncIterable<SourceModelItemPage>;

  /** The versions of one file, any order. The caller sorts by `versionNo`. */
  listVersions(
    item: { externalId: string; project: SourceModelProjectRef },
    options?: ListVersionsOptions,
  ): Promise<SourceModelVersion[]>;

  /** The bytes of one version, as stored in the source. Never a converted copy the call would have to order. */
  downloadVersion(
    version: { externalId: string; project: SourceModelProjectRef },
    options: DownloadVersionOptions,
  ): Promise<NodeJS.ReadableStream>;

  health(options?: ConnectorCallOptions): Promise<ConnectorHealth>;
}
