/**
 * EVERY Autodesk address, header name, scope and limit this package uses, in one file (hard rule 2: all Autodesk
 * knowledge lives in `packages/connectors/autodesk-forma`). Each entry names the Autodesk Platform Services (APS)
 * page it was read from, on 2026-12-25. What no page confirmed is marked "verify in P2-41a" (the spike, on a sample
 * file) or "verify in P2-41b" (the first run against Innovo's Forma hub), and is in `docs/open-questions.md`.
 *
 * READ-ONLY. Every address here is read with GET, except the token exchange, which is a POST by OAuth's design and
 * changes nothing at Autodesk. No address here starts a conversion (a Model Derivative job), writes a file or
 * changes a project. `test/no-write.test.ts` scans the package for that.
 */

/** The one host of the APS REST API. https://aps.autodesk.com/en/docs/oauth/v2/developers_guide/basics */
export const AUTODESK_API_ORIGIN = 'https://developer.api.autodesk.com';

/**
 * The token address. It is also the required `aud` of the service account's assertion.
 * https://aps.autodesk.com/en/docs/oauth/v2/reference/http/gettoken-POST/
 * https://aps.autodesk.com/en/docs/ssa/v1/developers_guide/jwt-assertions
 */
export const AUTODESK_TOKEN_URL = `${AUTODESK_API_ORIGIN}/authentication/v2/token`;

/**
 * The grant type that exchanges a signed assertion for a token (RFC 7523).
 * VERIFY IN P2-41a (Q496): the SSA guide names the operation "Exchange JWT Assertion for Token" and Autodesk's own
 * samples send this value, but the reference page of the operation could not be read.
 */
export const GRANT_JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
/** The two-legged grant. https://aps.autodesk.com/en/docs/oauth/v2/reference/http/gettoken-POST/ */
export const GRANT_CLIENT_CREDENTIALS = 'client_credentials';

/**
 * Scopes. https://aps.autodesk.com/en/docs/oauth/v2/developers_guide/scopes/
 * `data:read` is the ONLY scope the worker's token ever carries (ADR 0025 decision 2).
 */
export const SCOPE_DATA_READ = 'data:read';
/** Third choice for a browser token (ADR 0025 decision 7). */
export const SCOPE_VIEWABLES_READ = 'viewables:read';
/**
 * The one-file scope: `data:read:` and the file version's id as it is, NOT base64
 * (for a Forma file `urn:adsk.wipprod:fs.file:vf.<id>?version=<n>`).
 * https://aps.autodesk.com/blog/scoped-tokens-are-here (shown there for a two-legged token only; with a service
 * account token it is VERIFY IN P2-41b, Q430).
 */
export const oneFileScope = (versionUrn: string): string => `${SCOPE_DATA_READ}:${versionUrn}`;

/**
 * Region headers. A hub reports its region in the hub list (`attributes.region`: US, EMEA, AUS, CAN, DEU, IND,
 * JPN, GBR) and the connector sends it back with every call about that hub's projects.
 * - Model Derivative documents the header `region` (default US):
 *   https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/manifest/urn-manifest-GET/
 * - Data Management's list pages document NO region header. `x-ads-region` is the header the Forma (ACC) pages
 *   document as a routing hint. It is sent on Data Management and storage calls; VERIFY IN P2-41b (Q497) that it
 *   is accepted there and whether it is needed at all.
 */
export const REGION_HEADER_MODEL_DERIVATIVE = 'region';
export const REGION_HEADER_DATA_MANAGEMENT = 'x-ads-region';
/** What a hub may report. A value outside this list is never sent as a header. */
export const AUTODESK_REGIONS = ['US', 'EMEA', 'AUS', 'CAN', 'DEU', 'IND', 'JPN', 'GBR'] as const;

/** Lists are paged with `page[number]` (from 0) and `page[limit]` (1 to 200, default 200). */
export const PAGE_LIMIT_MAX = 200;

/**
 * One id as ONE path segment. A slash inside it is encoded, so an id can never add a segment to an address. An
 * empty id, or one with a `.` or `..` part, is not an id of Autodesk and is refused before any request.
 */
function seg(value: string): string {
  if (value === '' || value.split('/').some((part) => part === '.' || part === '..')) {
    throw new RangeError('autodesk: not a usable id');
  }
  return encodeURIComponent(value);
}
const paged = (path: string, page: number, limit: number): string =>
  `${AUTODESK_API_ORIGIN}${path}?page%5Bnumber%5D=${page}&page%5Blimit%5D=${limit}`;

/**
 * The read addresses. The Data Management pages are titled "v2" and their addresses are `project/v1` and `data/v1`.
 */
export const autodeskUrls = {
  /** https://aps.autodesk.com/en/docs/data/v2/reference/http/hubs-GET/ (no paging documented) */
  hubs: (): string => `${AUTODESK_API_ORIGIN}/project/v1/hubs`,
  /** https://aps.autodesk.com/en/docs/data/v2/reference/http/hubs-hub_id-projects-GET/ */
  hubProjects: (hubId: string, page: number, limit: number): string =>
    paged(`/project/v1/hubs/${seg(hubId)}/projects`, page, limit),
  /**
   * https://aps.autodesk.com/en/docs/data/v2/reference/http/hubs-hub_id-projects-project_id-topFolders-GET/
   * (no paging documented)
   */
  topFolders: (hubId: string, projectId: string): string =>
    `${AUTODESK_API_ORIGIN}/project/v1/hubs/${seg(hubId)}/projects/${seg(projectId)}/topFolders`,
  /** https://aps.autodesk.com/en/docs/data/v2/reference/http/projects-project_id-folders-folder_id-contents-GET/ */
  folderContents: (projectId: string, folderId: string, page: number, limit: number): string =>
    paged(`/data/v1/projects/${seg(projectId)}/folders/${seg(folderId)}/contents`, page, limit),
  /** https://aps.autodesk.com/en/docs/data/v2/reference/http/projects-project_id-items-item_id-versions-GET/ */
  itemVersions: (projectId: string, itemId: string, page: number, limit: number): string =>
    paged(`/data/v1/projects/${seg(projectId)}/items/${seg(itemId)}/versions`, page, limit),
  /** https://aps.autodesk.com/en/docs/data/v2/reference/http/projects-project_id-versions-version_id-GET/ */
  version: (projectId: string, versionId: string): string =>
    `${AUTODESK_API_ORIGIN}/data/v1/projects/${seg(projectId)}/versions/${seg(versionId)}`,
  /**
   * A short-lived address of a stored file's bytes.
   * https://aps.autodesk.com/en/docs/data/v2/reference/http/buckets-:bucketKey-objects-:objectKey-signeds3download-GET/
   * https://aps.autodesk.com/en/docs/data/v2/tutorials/download-file/
   * VERIFY IN P2-41b (Q498, V-8): the reference page says "a two-legged token"; the tutorial uses it for a hub file.
   * Whether a service account token is accepted is not confirmed.
   */
  storedFileAddress: (bucketKey: string, objectKey: string): string =>
    `${AUTODESK_API_ORIGIN}/oss/v2/buckets/${seg(bucketKey)}/objects/${seg(objectKey)}/signeds3download`,
  /**
   * The EXISTING manifest of a file version: what Autodesk has already converted. Reading it starts nothing.
   * https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/manifest/urn-manifest-GET/
   */
  manifest: (encodedUrn: string): string =>
    `${AUTODESK_API_ORIGIN}/modelderivative/v2/designdata/${seg(encodedUrn)}/manifest`,
  /**
   * A short-lived address of one EXISTING derivative file, with its three signed cookies.
   * https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/urn-manifest-derivativeUrn-signedcookies-GET/
   */
  derivativeAddress: (encodedUrn: string, derivativeUrn: string): string =>
    `${AUTODESK_API_ORIGIN}/modelderivative/v2/designdata/${seg(encodedUrn)}/manifest/${seg(derivativeUrn)}/signedcookies`,
} as const;

/**
 * The `urn` of the Model Derivative addresses: the file version's id, URL-safe Base64, without padding.
 * https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/manifest/urn-manifest-GET/
 */
export const encodeVersionUrn = (versionId: string): string =>
  Buffer.from(versionId, 'utf8').toString('base64url');

/** The endpoint classes of the request budget. */
export type AutodeskEndpointClass =
  | 'token'
  | 'hubs'
  | 'projects'
  | 'top_folders'
  | 'folder_contents'
  | 'item_versions'
  | 'version'
  | 'storage'
  | 'manifest'
  | 'derivative';

/**
 * AUTODESK'S limits per endpoint class, in requests per minute. Nexus uses only a share of each
 * (`bim.source_budget_share`).
 * - Data Management, counted per application AND per endpoint:
 *   https://aps.autodesk.com/en/docs/data/v2/developers_guide/rate-limiting/dm-rate-limits/
 * - The assertion exchange, 10 a minute: https://aps.autodesk.com/en/docs/ssa/v1/developers_guide/best-practices
 * - `storage`, `manifest` and `derivative`: no number was found on the pages read. 60 a minute is NEXUS'S OWN CAP,
 *   not Autodesk's limit. VERIFY IN P2-41a (Q499).
 */
export const AUTODESK_LIMITS: Readonly<Record<AutodeskEndpointClass, { perMinute: number }>> = {
  token: { perMinute: 10 },
  hubs: { perMinute: 50 },
  projects: { perMinute: 50 },
  top_folders: { perMinute: 300 },
  folder_contents: { perMinute: 300 },
  item_versions: { perMinute: 800 },
  version: { perMinute: 300 },
  storage: { perMinute: 60 },
  manifest: { perMinute: 60 },
  derivative: { perMinute: 60 },
};

/**
 * Classes whose 429 pauses only that class: Data Management says its limits are per endpoint. A 429 of any other
 * class pauses the whole source, the safe reading (docs/07b section 4, Q383).
 */
export const PER_ENDPOINT_CLASSES: ReadonlySet<AutodeskEndpointClass> = new Set([
  'hubs',
  'projects',
  'top_folders',
  'folder_contents',
  'item_versions',
  'version',
]);

/** Which region header a class takes; none for the token and for the hub list (no hub is known yet). */
export const REGION_HEADER_OF: Readonly<Partial<Record<AutodeskEndpointClass, string>>> = {
  projects: REGION_HEADER_DATA_MANAGEMENT,
  top_folders: REGION_HEADER_DATA_MANAGEMENT,
  folder_contents: REGION_HEADER_DATA_MANAGEMENT,
  item_versions: REGION_HEADER_DATA_MANAGEMENT,
  version: REGION_HEADER_DATA_MANAGEMENT,
  storage: REGION_HEADER_DATA_MANAGEMENT,
  manifest: REGION_HEADER_MODEL_DERIVATIVE,
  derivative: REGION_HEADER_MODEL_DERIVATIVE,
};
