/**
 * THE SPIKE'S RECORDS (P2-41a-PREP): what is read, what `spike:measure` found, what the spike page found. Plain data,
 * written as JSON under `out/spike/` and read again by `spike:report`. Used by Node and by the page (no Node module
 * here).
 */

/** MEASURED: a number was read and is reported, with nothing to pass or fail against. */
export type Verdict = 'PASS' | 'FAIL' | 'UNKNOWN' | 'MEASURED';

/** One checked item, with what it rests on. `suggest` is a change to the code that the evidence points at. */
export interface Finding {
  id: string;
  title: string;
  verdict: Verdict;
  evidence: string[];
  suggest?: string[];
}

export type SpikeSource = 'bucket' | 'forma';

/**
 * WHAT IS READ: one model, by its URN, written by `spike:find` (or `spike:prepare`, or by hand with `--urn`).
 * `out/spike/<label>.target.json`.
 */
export interface SpikeTarget {
  label: string;
  source: SpikeSource;
  /** The URN the viewer and the Model Derivative addresses take: base64url, no padding, no `urn:` in front. */
  urn: string;
  /** What the URN encodes: a bucket object's id (`urn:adsk.objects:os.object:<bucket>/<key>`) or a Forma version id. */
  objectId: string;
  /** `US` or `EMEA`: where Autodesk keeps the derivatives. */
  region: string;
  /** A bucket object: its bucket, key and size. */
  bucket?: { bucketKey: string; objectKey: string; sizeBytes?: number };
  /** A Forma version: its project, file and number. */
  forma?: {
    hubExternalId: string;
    projectExternalId: string;
    projectName?: string;
    itemExternalId?: string;
    path?: string;
    versionNo?: number;
    createdAt?: string;
  };
  /**
   * ANOTHER model the same account can read, for the pass test of a one-file token (ADR 0025 decision 7: "another
   * URN is refused"). Absent when the account can read only one.
   */
  other?: { urn: string; objectId: string; why: string };
  /** When `spike:prepare` uploaded and translated the file itself (the upload route). */
  prepared?: {
    formats: string[];
    reused: boolean;
    uploadMs: number;
    translationMs: Record<string, number>;
  };
  writtenAt: string;
}

/** One level as `AECModelData.json` gives it, through the connector's `mapLevelData`. */
export interface SpikeLevel {
  name: string;
  guid?: string;
  elevation?: number;
  height?: number;
  buildingStory?: boolean;
}

/** A 2D viewable of the manifest, with the level the model's data ties it to (the connector's `planTies`). */
export interface SpikeSheet {
  /** The manifest node's guid: what the viewer opens. */
  guid: string;
  name: string;
  viewableId?: string;
  kind?: 'sheet' | 'view';
  levelGuids: string[];
}

/** A rectangle in WGS 84, counter-clockwise, closed: `placeAutodeskBox`'s outline. */
export type LonLat = [number, number];

/** What `spike:measure` writes: `out/spike/<label>.json`. Read by the page and by `spike:report`. */
export interface SpikeMeasure {
  label: string;
  measuredAt: string;
  target: SpikeTarget;
  /** Which token the reads used. */
  grant: 'two_legged' | 'service_account';
  manifest: {
    exists: boolean;
    state?: string;
    progress?: string;
    region?: string;
    outputTypes: string[];
    viewables3d: number;
    viewables2d: number;
    /** The level data node, when the manifest lists one: its role and mime as reported (Q502). */
    levelDataNode?: { role?: string; mime?: string };
    /** Every key seen on a 2D geometry node: what could tell a sheet from a view (Q501). */
    keysOf2dNodes: string[];
  };
  levelData: {
    found: boolean;
    reason?: string;
    levels: SpikeLevel[];
    /** The top-level keys of the file as Autodesk gave it (Q432, Q503). */
    keys: string[];
    viewports: number;
    viewportsWithLevel: number;
    linkedDocuments: number | null;
    refPointTransformation?: number[];
    locationParameterKeys: string[];
  };
  sheets: SpikeSheet[];
  /** The P2-40 list: what ties a 2D view to a level. */
  ties: {
    viewportViewMatches: number;
    viewportSheetMatches: number;
    viewportsNamingAKnownLevel: number;
    twoDWithoutViewport: number;
    planTies: number;
  };
  svf: {
    found: boolean;
    reason?: string;
    /** The keys of `metadata.json`'s `metadata`, as Autodesk gave them. */
    metadataKeys: string[];
    /** The box, unit and placement, through the connector's `mapSvfMetadata`. */
    boundingBox?: { min: [number, number, number]; max: [number, number, number] };
    distanceUnit?: string;
    worldUpVector?: [number, number, number] | 'unreadable';
    positionLL84?: [number, number, number];
    refPointLMV?: [number, number, number];
    angleToTrueNorth?: number;
    refPointTransform?: number[] | 'unreadable';
    /** A `globalOffset` anywhere in `metadata.json`, as reported (the viewer has its own: the page reads it). */
    globalOffset?: [number, number, number];
  };
  /** `placeAutodeskBox` on the same file: the connector's own placement. */
  placement: {
    placed: boolean;
    why?: string;
    outlineMissing?: string;
    ring?: LonLat[];
    bottomM?: number;
    topM?: number;
  };
  /** The connector's real shape reader, end to end (`createAutodeskShapeReader`). */
  shapeRead: {
    found: boolean;
    outlineKind?: string;
    outlineMissing?: string;
    reason?: string;
    attempts: number;
    ms: number;
  } | null;
  rooms: {
    checked: boolean;
    reason?: string;
    /** The 3D viewable's top categories of the object tree, with how many objects each has. */
    categories: { name: string; count: number }[];
    /** Categories that look like rooms, areas or spaces, and the property names of up to three of their objects. */
    roomLike: { name: string; count: number; propertyNames: string[] }[];
    /** Property names that could hold a boundary. */
    boundaryProperties: string[];
  };
  calls: {
    /** HTTP requests of the connector's reads of one version: the cost per model version (Q527, Q681 item 6). */
    perRead: Record<string, { requests: number; ms: number }>;
    /** Every request of the run, by class. */
    byClass: Record<string, number>;
    /** Rate limit headers seen in Autodesk's answers (Q499), names and values. */
    rateLimitHeaders: Record<string, string>;
  };
  tokenChecks: TokenCheck[];
  findings: Finding[];
  suggestions: {
    /** Positions to add to `UNSET_POSITIONS_LL84` (S6), with why. */
    unsetPositions: { lonLat: LonLat; why: string }[];
    notes: string[];
  };
  /** Where the raw derivative files were written (under `out/spike/<label>/raw/`). */
  rawFiles: string[];
  /** What the person who ran the measure stated (S6): `--location-unset` and `--revit-default`. */
  person: { locationUnset: boolean; revitDefaults: LonLat[] };
}

/** One token choice of ADR 0025 decision 7, tried against Autodesk. */
export interface TokenCheck {
  choice:
    | 'two_legged_one_file'
    | 'two_legged_viewables'
    | 'service_account_one_file'
    | 'service_account_viewables';
  scopes: string[];
  /** HTTP status of this model's manifest with the token (expected 200). */
  thisModel: number | null;
  /** HTTP status of another model's manifest (expected 401 or 403 for a one-file token). */
  otherModel: number | null;
  /** HTTP status of asking for the source file's download address (expected 401 or 403). Never followed. */
  sourceDownload: number | null;
  verdict: Verdict;
  note: string;
}

export type ViewerKey = 'pinned' | 'preview';

/** The steps of the spike page, in order: the viewer script, the viewer, the model, the levels, the other checks. */
export type PageStage = 'script' | 'viewer' | 'document' | 'levels' | 'checks';

/** One level of the page, against the viewer's levels extension. */
export interface PageLevel {
  name: string;
  guid?: string;
  /** How it was matched to a floor of the extension: by guid (as the frontend will), by name, or not. */
  matchedBy: 'guid' | 'name' | 'none';
  floorName?: string;
  /** The floor's `zMin` as the extension gives it (viewer coordinates). */
  zMin?: number;
  /** `zMin + globalOffset.z − elevation`, in the model's unit, and in metres. */
  deltaModelUnits?: number;
  deltaM?: number;
  isolateMs?: number;
  /** A person's look: did the floor isolate right? */
  isolationLooksRight?: boolean | null;
}

/** What the spike page found with one viewer: `out/spike/<label>.page-<viewer>.json`. */
export interface SpikePageResult {
  label: string;
  viewerKey: ViewerKey;
  viewerRequested: string;
  /** `LMV_VIEWER_VERSION` after the script loaded. */
  viewerLoaded: string | null;
  /** The format the viewer opened (SVF first, `--format` overrides). */
  format: 'svf' | 'svf2';
  /**
   * The step the page stopped at when it could not go on (then it saved what it had), or null when it ran through
   * to "Save results". Before `checks`, nothing of the page's items was measured.
   */
  stoppedAt: PageStage | null;
  tokenChoice: string;
  savedAt: string;
  userAgent: string;
  timings: {
    scriptMs?: number;
    firstPixelMs?: number;
    geometryLoadedMs?: number;
    levelsReadyMs?: number;
  };
  /** Every call of the viewer's `getAccessToken`, and the life it was given: the viewer's own refresh margin. */
  token: { calls: { atMs: number; expiresInS: number }[]; refreshMarginS: number | null };
  model: {
    unitScale?: number;
    displayUnit?: string;
    upVector?: [number, number, number];
    globalOffset?: [number, number, number];
    /** The viewer's own `metadata` (its `georeference`, `custom values`, `distance unit`), as it has it. */
    metadata?: unknown;
  };
  levels: {
    extensionLoaded: boolean;
    floors: { name?: string; guid?: string; zMin?: number; zMax?: number }[];
    rows: PageLevel[];
    error?: string;
  };
  sheets: {
    rows: {
      guid: string;
      name: string;
      levelGuids: string[];
      opened: boolean;
      ms?: number;
      looksRight?: boolean | null;
      error?: string;
    }[];
  };
  s10a: {
    hasGeolocationData: boolean | null;
    boxFrom: 'measure' | 'viewer' | null;
    corners: { ours: LonLat; viewer: LonLat | null; distanceM: number | null }[];
    maxDistanceM: number | null;
    error?: string;
  };
  s10b: { verdict: 'right' | 'wrong' | 'cannot_tell' | null; note: string };
  /** What the page itself saw: hosts of its resource timing, WebSocket hosts, and the requests of one opening. */
  network: {
    hosts: { host: string; kinds: string[]; count: number }[];
    webSockets: string[];
    openingRequests: Record<string, number>;
  };
  rooms: { categoryWithGeometry: string | null; objects: number | null };
  errors: string[];
}

/** What the browser of `spike:page` saw: `out/spike/<label>.network-<viewer>.json`. */
export interface SpikeNetwork {
  label: string;
  viewerKey: ViewerKey;
  requests: { host: string; pathClass: string; count: number; fromWorker: number }[];
  webSockets: string[];
  proxyHosts: Record<string, { down: number; up: number }>;
  proxyRefused: string[];
}

/** The content security policy reports of the spike page: `out/spike/<label>.csp.json`. */
export interface SpikeCsp {
  label: string;
  /** Directive -> the origins (or `blob`, `data`, `inline`, `eval`) the page needed for it. */
  byDirective: Record<string, string[]>;
  reports: number;
}

/** What the spike page is given by `/api/spike/config` (`page-server.ts`). No secret. */
export interface PageConfig {
  label: string;
  urn: string;
  region: string;
  /** svf2 when the manifest lists it, else svf: what the viewer's environment and API names depend on. */
  format: 'svf' | 'svf2';
  viewerKey: ViewerKey;
  viewerVersion: string;
  tokenChoice: TokenCheck['choice'];
  tokenSeconds: number | null;
  levels: SpikeLevel[];
  sheets: SpikeSheet[];
  box?: { min: [number, number, number]; max: [number, number, number] };
  distanceUnit?: string;
  metresPerUnit?: number;
  /** What `metadata.json` itself carries as a global offset, if anything (the viewer has its own). */
  fileGlobalOffset?: [number, number, number];
  ring?: [number, number][];
  positionLL84?: [number, number, number];
  basemap: { host: string; attribution: string };
}
