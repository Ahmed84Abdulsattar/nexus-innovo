/**
 * P2-OSS: HOW AN UPLOADED OBJECT'S NAME (ITS KEY) SAYS WHERE IT BELONGS (Ahmed, 2026-12-30; Q842). Pure: no request.
 *
 * Innovo uploads each model (Revit `.rvt` or `.ifc`; which one Innovo keeps follows the P2-60 bake-off) to a Forge (OSS)
 * bucket under a key of one of two forms:
 *
 *   <job number>/<building name>/<file>.rvt     the building is the folder
 *   <job number>/<file>.rvt                     the building is the file's name, without its extension
 *
 * The first part is the Nexus project's job number, matched EXACTLY by the worker like a Forma project's code
 * (`validJobNumber` of `bim-source-sync`, then `core.project.code`, Q490). Nothing is guessed:
 *
 * - a key of other characters than `A-Z a-z 0-9 . _ -` and `/`, or longer than `OSS_KEY_MAX`, cannot be named in a
 *   one-file viewer token (the scope holds the object's id, and a space would start a second scope) nor kept in the
 *   catalogue: `object_key_not_scopable` (review M3, Q847);
 * - a key with no `/` names no job number (`object_key_no_job_number`);
 * - a key with more parts, an empty part (`a//b`, a `/` at an end) or a `.` or `..` part does not follow the layout
 *   (`object_key_not_in_layout`);
 * - two or more model files (`.rvt` and `.ifc` alike) in ONE building folder name no single model for the building:
 *   none of them is shown (`several_models_for_building`). Two models at the job's top are two buildings, by their
 *   file names.
 *
 * Other files of a valid key (a PDF) are listed as files and not shown as models (`OSS_MODEL_FILE_TYPES`).
 */

/**
 * The longest key that is read. The object's id (`urn:adsk.objects:os.object:<bucket>/<key>`, the bucket at most 128)
 * stays within 456 characters, so a version's id (`<object id>#<sha1>`) fits the catalogue's 500 and the one-file
 * scope its 512.
 */
export const OSS_KEY_MAX = 300;

/** The characters a key may have (review M3): the one-file scope's own, `/` between the parts. */
const SCOPABLE_KEY = /^[A-Za-z0-9._\-/]+$/;

/**
 * The model file types of this source (lower case), the worker's tracked types for it (review L7): Revit and IFC.
 * Model Derivative converts both to SVF2; which one Innovo keeps in the buckets follows the P2-60 bake-off.
 */
export const OSS_MODEL_FILE_TYPES: readonly string[] = ['rvt', 'ifc'];

/** The prefix of an object's own id (`objectId` in a bucket list): `urn:adsk.objects:os.object:<bucket>/<key>`. */
export const OSS_OBJECT_ID_PREFIX = 'urn:adsk.objects:os.object:';

/** Between an object's id and its content's sha1 in the id of one version (`<objectId>#<sha1>`). */
const VERSION_MARK = '#';
const SHA1 = /^[0-9a-f]{40}$/;

export type OssKeyNotShownReason =
  | 'object_key_no_job_number'
  | 'object_key_not_in_layout'
  | 'object_key_not_scopable'
  | 'several_models_for_building';

export type OssKey =
  | {
      ok: true;
      jobNumber: string;
      /** The building folder, when the key has one. */
      folder?: string;
      /** The file's own name, the last part of the key. */
      fileName: string;
      /** The extension, lower case without the dot. Absent: the name has none. */
      fileType?: string;
    }
  | { ok: false; reason: OssKeyNotShownReason };

/** The parts of one key, or why it is not shown. */
export function parseOssKey(key: string): OssKey {
  if (key.length < 1 || key.length > OSS_KEY_MAX || !SCOPABLE_KEY.test(key)) {
    return { ok: false, reason: 'object_key_not_scopable' };
  }
  const parts = key.split('/');
  if (parts.length === 1) return { ok: false, reason: 'object_key_no_job_number' };
  if (parts.length > 3 || parts.some((part) => part === '' || part === '.' || part === '..')) {
    return { ok: false, reason: 'object_key_not_in_layout' };
  }
  const fileName = parts[parts.length - 1]!;
  const dot = fileName.lastIndexOf('.');
  const extension =
    dot > 0 && dot < fileName.length - 1 ? fileName.slice(dot + 1).toLowerCase() : '';
  return {
    ok: true,
    // Trimmed like the link's job number (`validJobNumber`); the key has no space anyway (`SCOPABLE_KEY`).
    jobNumber: parts[0]!.trim(),
    ...(parts.length === 3 ? { folder: parts[1]! } : {}),
    fileName,
    ...(/^[a-z0-9]{1,16}$/.test(extension) ? { fileType: extension } : {}),
  };
}

/**
 * The building's name of a model file, from the item's path in the catalogue (`<job>/<building>/<file>.rvt` or
 * `<job>/<file>.rvt`). Undefined for a path that is not of those forms. Used by the model sync (P2-50) for this
 * source only, so a Forma file keeps its own rule (the file's name).
 */
export function ossBuildingNameOf(path: string): string | undefined {
  const key = parseOssKey(path);
  if (!key.ok) return undefined;
  if (key.folder !== undefined) return key.folder;
  const dot = key.fileName.lastIndexOf('.');
  return dot > 0 ? key.fileName.slice(0, dot) : key.fileName;
}

/** The object's own id, as a bucket list gives it, split into its bucket and key. Undefined when it is not one. */
export function splitOssObjectId(
  objectId: string,
): { bucketKey: string; objectKey: string } | undefined {
  if (!objectId.startsWith(OSS_OBJECT_ID_PREFIX)) return undefined;
  const rest = objectId.slice(OSS_OBJECT_ID_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash < 1 || slash === rest.length - 1) return undefined;
  const bucketKey = rest.slice(0, slash);
  const raw = rest.slice(slash + 1);
  // Review L6: the list may give the key in the id URL-encoded (`%2F` for `/`; not verified, Q843). A key Nexus
  // reads has no `%` of its own (`SCOPABLE_KEY`), so a `%` here is an encoding, and the key is its decoding.
  let objectKey = raw;
  if (raw.includes('%')) {
    try {
      objectKey = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
  }
  return objectKey === '' ? undefined : { bucketKey, objectKey };
}

/** The id of one version of an object: its own id and the sha1 of its content, `<objectId>#<sha1>`. */
export const ossVersionId = (objectId: string, sha1: string): string =>
  `${objectId}${VERSION_MARK}${sha1}`;

/**
 * The object id of a version id made by `ossVersionId`; undefined for any other id (a Forma version id has no `#`).
 * The viewer's urn and the one-file scope name the object, not the version: a bucket object keeps its id when it is
 * written again.
 */
export function ossObjectIdOfVersion(versionId: string): string | undefined {
  const mark = versionId.lastIndexOf(VERSION_MARK);
  if (mark < 0) return undefined;
  const objectId = versionId.slice(0, mark);
  if (!SHA1.test(versionId.slice(mark + 1)) || splitOssObjectId(objectId) === undefined)
    return undefined;
  return objectId;
}

/**
 * A version number from the object's last change: whole seconds since 2020-01-01 UTC, so a later upload has a higher
 * number and the number fits the catalogue's `int` until 2088. Bookkeeping, never shown as Autodesk's own number: a
 * bucket object has none. Undefined when the time is not usable.
 */
const VERSION_EPOCH_MS = Date.UTC(2020, 0, 1);
export function ossVersionNo(lastModifiedMs: number): number | undefined {
  if (!Number.isFinite(lastModifiedMs)) return undefined;
  const no = Math.floor((lastModifiedMs - VERSION_EPOCH_MS) / 1000);
  return no >= 1 && no <= 2_147_483_647 ? no : undefined;
}

/**
 * The object's last change as epoch milliseconds. The details page says "a Unix timestamp" without the unit: a
 * value above 10^11 is read as milliseconds (OSS answers in milliseconds in Autodesk's examples), a smaller one as
 * seconds. VERIFY on the first real answer (Q845).
 */
export function ossTimeMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return value > 1e11 ? value : value * 1000;
}

/** Whether a reported sha1 is one (40 hex characters, any case): it is part of a version's id. */
export const isSha1 = (value: unknown): value is string =>
  typeof value === 'string' && SHA1.test(value.toLowerCase());
