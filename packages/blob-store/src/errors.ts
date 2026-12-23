/**
 * Errors of the blob stores. No message holds a blob path, an account address, a token or file content: a path may be
 * user input, and these messages reach the logs.
 */
export class BlobStoreError extends Error {
  override name = 'BlobStoreError';
}

/** A container or path that breaks the path rules (blob-path.ts). Nothing was read or written. */
export class BlobPathError extends BlobStoreError {
  override name = 'BlobPathError';
}

/** The blob does not exist. */
export class BlobNotFoundError extends BlobStoreError {
  override name = 'BlobNotFoundError';
  constructor() {
    super('The blob does not exist.');
  }
}

/** The asked byte range is not inside the blob (HTTP 416 for a content route). */
export class BlobRangeError extends BlobStoreError {
  override name = 'BlobRangeError';
  constructor(
    /** The size of the blob, for the Content-Range header of the 416 answer. Null when the store did not say. */
    readonly sizeBytes: number | null,
  ) {
    super('The byte range is not inside the blob.');
  }
}

/** A block of an upload is missing or out of range, so the blob cannot be committed. */
export class BlobBlockError extends BlobStoreError {
  override name = 'BlobBlockError';
}

/** A delete outside the temporary containers, or a purge of a folder that is too wide. */
export class BlobDeleteRefusedError extends BlobStoreError {
  override name = 'BlobDeleteRefusedError';
  constructor(message = 'Delete refused: only blobs of a temporary container may be deleted.') {
    super(message);
  }
}

/** A write to a write-once container found a blob already there, and the caller did not ask to replace it. */
export class BlobExistsError extends BlobStoreError {
  override name = 'BlobExistsError';
  constructor() {
    super('Write refused: a blob is already there and this container is write-once.');
  }
}

/** The blob is not the one the caller expected (its ETag changed since the caller looked). */
export class BlobChangedError extends BlobStoreError {
  override name = 'BlobChangedError';
  constructor() {
    super('The blob changed: its ETag is not the expected one.');
  }
}

/** The local folder store was asked for outside the environments that may use it. */
export class LocalBlobStoreRefusedError extends BlobStoreError {
  override name = 'LocalBlobStoreRefusedError';
}

/** No store is configured (`BLOB_STORE` is unset). Every operation fails closed with this. */
export class BlobStoreNotConfiguredError extends BlobStoreError {
  override name = 'BlobStoreNotConfiguredError';
  constructor() {
    super('File storage is not configured: set BLOB_STORE (docs/04, "Environment variables").');
  }
}
