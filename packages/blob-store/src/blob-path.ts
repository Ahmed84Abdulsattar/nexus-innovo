import { posix } from 'node:path';
import { BlobPathError } from './errors.js';

/**
 * The blob containers of Nexus (05-architecture.md section 4, ADR 0018). Both are private. The names are fixed in
 * code so a caller can never name a container of its own.
 * - `bim-incoming`: uploads that are not checked yet. Temporary: its blobs are purged.
 * - `bim-served`: checked files, the only ones a content route reads. Never deleted by Nexus.
 */
export const BLOB_CONTAINERS = ['bim-incoming', 'bim-served'] as const;
export type BlobContainer = (typeof BLOB_CONTAINERS)[number];

/** The containers whose blobs may be deleted. Every other container is write-and-keep. */
export const TEMPORARY_BLOB_CONTAINERS: readonly BlobContainer[] = ['bim-incoming'];

/** One blob: a container and a path inside it. */
export interface BlobRef {
  container: BlobContainer;
  path: string;
}

/** Azure allows 1,024 characters in a blob name. */
export const BLOB_PATH_MAX = 1024;
/** The longest file name on NTFS and ext4, so the same path works in the local store. */
export const BLOB_PATH_SEGMENT_MAX = 255;
/** Azure allows 254 path segments in a blob name. */
export const BLOB_PATH_MAX_SEGMENTS = 254;
/**
 * The longest `bim.file.relative_path`. The same number as `MODEL_RELATIVE_PATH_MAX` of `@nexus/shared` (this
 * package does not depend on it; an API test keeps the two equal).
 */
export const MODEL_RELATIVE_PATH_MAX = 300;

const ALLOWED_CHARACTERS = /^[A-Za-z0-9_\-./]+$/;
/** Device names of Windows: `nul.glb` opens the device, not a file. Refused everywhere, so paths stay portable. */
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Why a blob path is refused, or null when it is safe. The rule is the one of `bim.file.relative_path`
 * (05-architecture.md section 8.6) for the whole path:
 * - letters, digits, `-`, `_`, `.` and `/` only (so no backslash, drive letter, colon, space or control character);
 * - relative: it does not start with `/`;
 * - no empty segment, no `.` or `..` segment, and the path is already in its normal form;
 * - no segment that ends with a dot or is a Windows device name;
 * - at most 1,024 characters, 255 per segment and 254 segments.
 * The message never repeats the path: it may be user input.
 */
export function blobPathProblem(path: unknown): string | null {
  if (typeof path !== 'string') return 'must be text';
  if (path.length === 0) return 'must not be empty';
  if (path.length > BLOB_PATH_MAX) return `must be at most ${BLOB_PATH_MAX} characters`;
  if (!ALLOWED_CHARACTERS.test(path)) return 'may hold only letters, digits, "-", "_", "." and "/"';
  if (path.startsWith('/')) return 'must be relative (no leading "/")';
  const segments = path.split('/');
  if (segments.length > BLOB_PATH_MAX_SEGMENTS)
    return `must have at most ${BLOB_PATH_MAX_SEGMENTS} segments`;
  for (const segment of segments) {
    if (segment === '') return 'must not have an empty segment';
    if (segment === '.' || segment === '..') return 'must not have a "." or ".." segment';
    if (segment.endsWith('.')) return 'must not have a segment that ends with "."';
    if (segment.length > BLOB_PATH_SEGMENT_MAX)
      return `must have at most ${BLOB_PATH_SEGMENT_MAX} characters per segment`;
    if (WINDOWS_DEVICE_NAME.test(segment)) return 'must not use a reserved device name';
  }
  // Implied by the checks above. Kept as a second lock on the same door.
  if (posix.normalize(path) !== path || posix.isAbsolute(path))
    return 'must be a normalised relative path';
  return null;
}

export function isSafeBlobPath(path: unknown): path is string {
  return blobPathProblem(path) === null;
}

/** Throws `BlobPathError` unless the path passes `blobPathProblem`. */
export function assertSafeBlobPath(path: unknown): asserts path is string {
  const problem = blobPathProblem(path);
  if (problem !== null) throw new BlobPathError(`Blob path refused: it ${problem}.`);
}

export function isBlobContainer(value: unknown): value is BlobContainer {
  return typeof value === 'string' && (BLOB_CONTAINERS as readonly string[]).includes(value);
}

/** Checks both halves of a reference. Every store calls this first, on every operation. */
export function assertBlobRef(ref: BlobRef): void {
  if (!isBlobContainer(ref.container))
    throw new BlobPathError('Blob container refused: not a Nexus container.');
  assertSafeBlobPath(ref.path);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function assertUuid(value: string, name: string): void {
  if (!UUID.test(value))
    throw new BlobPathError(`Blob path refused: ${name} must be a lower-case uuid.`);
}

/** The ids that place a model version in a container. */
export interface ModelVersionPathParts {
  projectId: string;
  modelId: string;
  /** `bim.model_version.version_no`: 1, 2, 3 ... */
  versionNo: number;
}

/**
 * The folder of one model version: `projects/<project id>/models/<model id>/v<version no>`
 * (05-architecture.md section 8.6, `bim.file.blob_path`). No trailing slash.
 */
export function modelVersionBlobPrefix(parts: ModelVersionPathParts): string {
  assertUuid(parts.projectId, 'the project id');
  assertUuid(parts.modelId, 'the model id');
  if (!Number.isSafeInteger(parts.versionNo) || parts.versionNo < 1) {
    throw new BlobPathError('Blob path refused: the version number must be a whole number from 1.');
  }
  return `projects/${parts.projectId}/models/${parts.modelId}/v${parts.versionNo}`;
}

/**
 * The blob path of one file of a model version: the version folder plus the file's `relative_path`. The server
 * builds it; a path that came from a client is only ever the `relativePath` part, and it is checked here.
 */
export function modelFileBlobPath(parts: ModelVersionPathParts & { relativePath: string }): string {
  assertSafeBlobPath(parts.relativePath);
  if (parts.relativePath.length > MODEL_RELATIVE_PATH_MAX) {
    throw new BlobPathError(
      `Blob path refused: the relative path must be at most ${MODEL_RELATIVE_PATH_MAX} characters.`,
    );
  }
  const path = `${modelVersionBlobPrefix(parts)}/${parts.relativePath}`;
  assertSafeBlobPath(path);
  return path;
}

/** For a container name that comes from a database row (`bim.file.blob_container`). */
export function toBlobContainer(value: unknown): BlobContainer {
  if (!isBlobContainer(value))
    throw new BlobPathError('Blob container refused: not a Nexus container.');
  return value;
}
