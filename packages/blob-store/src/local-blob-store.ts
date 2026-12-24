import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { assertBlobRef, type BlobContainer, type BlobRef } from './blob-path.js';
import {
  assertBlock,
  assertBlockCount,
  assertContentType,
  assertDeletable,
  assertEtag,
  assertExpectedSize,
  assertPurgePrefix,
  type BlobCallOptions,
  type BlobCommitOptions,
  type BlobCopyOptions,
  type BlobInfo,
  type BlobRead,
  type BlobReadOptions,
  type BlobStore,
  type BlobWriteOptions,
  isAbortError,
  isWriteOnce,
  MISSING_BLOCK,
  resolveRange,
  WRONG_TOTAL,
} from './blob-store.js';
import {
  BlobBlockError,
  BlobChangedError,
  BlobExistsError,
  BlobNotFoundError,
  BlobPathError,
  BlobStoreError,
  LocalBlobStoreRefusedError,
} from './errors.js';
import { abortError, guardStream, throwIfAborted, watchSource } from './stream.js';

/**
 * The `APP_ENV` values in which the local folder store may run. One explicit list: adding a name here is a
 * decision, and nothing else (least of all `NODE_ENV`) can switch the store on.
 */
export const LOCAL_BLOB_STORE_ENVS: readonly string[] = ['local'];

export interface LocalBlobStoreOptions {
  /** An absolute folder. Created on first write. */
  rootDir: string;
  /** The `APP_ENV` of the process. The store refuses to exist unless it is in `LOCAL_BLOB_STORE_ENVS`. */
  appEnv: string;
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? '';
const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes(codeOf(error));

/**
 * A blob store in a folder of this machine, for local development and tests only. Files are plain files, so a
 * developer can look at them:
 *
 *   <root>/<container>/<blob path>           the blob
 *   <root>/.meta/<container>/<blob path>     its content type (JSON)
 *   <root>/.staging/<container>/<blob path>/ blocks staged for it, one file per block (`~000042`; `~` cannot be
 *                                            in a blob path, so a block is never mistaken for a folder below)
 *   <root>/.tmp/                             files being written; a write is a rename out of here
 *
 * Limits against Azure, acceptable for a laptop: a path cannot be both a blob and a folder (`a` and `a/b`), on a
 * file system that ignores case (Windows, macOS) two paths that differ only by case are one file, and the ETag is
 * made from the size and the change time.
 *
 * Safety: every path passes `assertBlobRef`. Before any read, write or delete, the place it touches is resolved
 * with its links (`realpath`) and must lie inside the resolved root, so a link planted anywhere in the folder
 * cannot lead a read, a write or a delete outside it.
 */
export class LocalBlobStore implements BlobStore {
  private readonly root: string;

  constructor(options: LocalBlobStoreOptions) {
    if (!LOCAL_BLOB_STORE_ENVS.includes(options.appEnv)) {
      throw new LocalBlobStoreRefusedError(
        `The local folder store runs only when APP_ENV is ${LOCAL_BLOB_STORE_ENVS.join(' or ')}.`,
      );
    }
    const root = options.rootDir;
    if (
      typeof root !== 'string' ||
      !isAbsolute(root) ||
      resolve(root) === parse(resolve(root)).root
    ) {
      throw new LocalBlobStoreRefusedError(
        'The local folder store needs an absolute folder that is not a drive root.',
      );
    }
    this.root = resolve(root);
  }

  async put(ref: BlobRef, data: Buffer | Readable, options: BlobWriteOptions): Promise<void> {
    assertBlobRef(ref);
    assertContentType(options.contentType);
    const { signal } = options;
    throwIfAborted(signal);
    const once = isWriteOnce(ref, options.overwrite);
    const source = Buffer.isBuffer(data) ? Readable.from([data]) : data;
    // Before the first await: from here on an error of the caller's stream always has a listener.
    const watch = watchSource(source, signal);
    let temp: string | undefined;
    let targetError: unknown;
    try {
      // Asked again at the rename; this early answer saves reading the whole source for nothing.
      if (once && (await this.regularFile(this.blobFile(ref))) !== null)
        throw new BlobExistsError();
      temp = await this.tempFile();
      // The stream may have failed or closed while the store was looking at the disk.
      watch.check();
      const target = createWriteStream(temp, { flags: 'wx' });
      target.on('error', (error) => {
        // Only when the file failed FIRST. When the caller's stream fails, the pipeline destroys the file with
        // that same error, and it is still the caller's.
        if (watch.failure() === undefined) targetError ??= error;
      });
      await (signal ? pipeline(source, target, { signal }) : pipeline(source, target));
      await this.publish(temp, ref, options.contentType, once);
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      const own = watch.failure();
      // The caller's own stream failed: its error, as it is (the same in the Azure store). But when the FILE
      // failed, the pipeline destroys the caller's stream with the file's error, which names the full path: that
      // one is ours and is cut down like every other file error.
      if (own !== undefined && own !== targetError && !isFileError(own)) throw own;
      throw local(error);
    } finally {
      watch.done();
      if (temp !== undefined) await removeTemp(temp);
    }
  }

  async stageBlock(
    ref: BlobRef,
    blockNo: number,
    data: Buffer,
    options: BlobCallOptions = {},
  ): Promise<void> {
    assertBlobRef(ref);
    assertBlock(blockNo, data);
    throwIfAborted(options.signal);
    const target = join(await this.safeDir(this.stagingDir(ref)), blockName(blockNo));
    const temp = await this.tempFile();
    try {
      await writeFile(temp, data, { flag: 'wx' });
      await rename(temp, target);
    } catch (error) {
      throw local(error);
    } finally {
      await removeTemp(temp);
    }
  }

  async commitBlocks(ref: BlobRef, blockCount: number, options: BlobCommitOptions): Promise<void> {
    assertBlobRef(ref);
    assertBlockCount(blockCount);
    assertContentType(options.contentType);
    assertExpectedSize(options.expectedSizeBytes);
    throwIfAborted(options.signal);
    const staging = this.stagingDir(ref);
    await this.contained(staging);
    const blocks: string[] = [];
    let total = 0;
    for (let blockNo = 0; blockNo < blockCount; blockNo += 1) {
      const file = join(staging, blockName(blockNo));
      const stats = await this.regularFile(file);
      if (stats === null || stats.size === 0) throw new BlobBlockError(MISSING_BLOCK);
      total += stats.size;
      blocks.push(file);
    }
    if (options.expectedSizeBytes !== undefined && total !== options.expectedSizeBytes) {
      throw new BlobBlockError(WRONG_TOTAL);
    }
    const once = isWriteOnce(ref, options.overwrite);
    if (once && (await this.regularFile(this.blobFile(ref))) !== null) throw new BlobExistsError();
    const temp = await this.tempFile();
    try {
      const source = Readable.from(
        (async function* () {
          for (const file of blocks) yield* createReadStream(file);
        })(),
      );
      const target = createWriteStream(temp, { flags: 'wx' });
      await (options.signal
        ? pipeline(source, target, { signal: options.signal })
        : pipeline(source, target));
      await this.publish(temp, ref, options.contentType, once);
    } catch (error) {
      throw local(error);
    } finally {
      await removeTemp(temp);
    }
    await this.clearStaging(ref);
  }

  async stat(ref: BlobRef, options: BlobCallOptions = {}): Promise<BlobInfo | null> {
    assertBlobRef(ref);
    throwIfAborted(options.signal);
    const stats = await this.regularFile(this.blobFile(ref));
    if (stats === null) return null;
    return {
      sizeBytes: stats.size,
      contentType: await this.readContentType(ref),
      etag: `"${stats.size.toString(16)}-${Math.trunc(stats.mtimeMs).toString(16)}"`,
      lastModified: stats.mtime,
    };
  }

  async exists(ref: BlobRef, options: BlobCallOptions = {}): Promise<boolean> {
    return (await this.stat(ref, options)) !== null;
  }

  async read(ref: BlobRef, options: BlobReadOptions = {}): Promise<BlobRead> {
    assertBlobRef(ref);
    if (options.ifMatch !== undefined) assertEtag(options.ifMatch);
    const info = await this.stat(ref, options);
    if (info === null) throw new BlobNotFoundError();
    if (options.ifMatch !== undefined && options.ifMatch !== info.etag)
      throw new BlobChangedError();
    const range = resolveRange(options.range, info.sizeBytes);
    const source =
      range.length === 0
        ? Readable.from([])
        : createReadStream(this.blobFile(ref), {
            start: range.start,
            end: range.end,
            ...(options.signal ? { signal: options.signal } : {}),
          });
    return { ...info, stream: guardStream(source, local), range };
  }

  async copy(from: BlobRef, to: BlobRef, options: BlobCopyOptions = {}): Promise<void> {
    assertBlobRef(from);
    assertBlobRef(to);
    const signal = options.signal ? { signal: options.signal } : {};
    const source = await this.read(from, {
      ...signal,
      ...(options.sourceEtag === undefined ? {} : { ifMatch: options.sourceEtag }),
    });
    try {
      await this.put(to, source.stream, {
        ...signal,
        contentType: source.contentType,
        ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
      });
    } finally {
      source.stream.destroy();
    }
  }

  async delete(ref: BlobRef, options: BlobCallOptions = {}): Promise<boolean> {
    assertDeletable(ref);
    throwIfAborted(options.signal);
    // regularFile proves, with links resolved, that each file lies inside the store before it is removed.
    const existed = (await this.regularFile(this.blobFile(ref))) !== null;
    if (existed) await this.remove(this.blobFile(ref), false);
    if ((await this.regularFile(this.metaFile(ref))) !== null) {
      await this.remove(this.metaFile(ref), false);
    }
    await this.clearStaging(ref);
    return existed;
  }

  async deletePrefix(
    container: BlobContainer,
    prefix: string,
    options: BlobCallOptions = {},
  ): Promise<number> {
    assertPurgePrefix(container, prefix);
    throwIfAborted(options.signal);
    const ref = { container, path: prefix };
    const targets = [this.blobFile(ref), this.metaFile(ref), this.stagingDir(ref)];
    // All three are proven to lie inside the store before anything is counted or removed.
    for (const target of targets) await this.contained(target);
    const count = await this.countFiles(this.blobFile(ref));
    for (const target of targets) {
      const stats = await lstat(target).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw local(error);
      });
      // Only a folder is a prefix. A blob that happens to have this exact path is not below it.
      if (stats?.isDirectory()) await this.remove(target, true);
    }
    return count;
  }

  private blobFile(ref: BlobRef): string {
    return this.inside(ref.container, ref.path);
  }

  private metaFile(ref: BlobRef): string {
    return this.inside('.meta', ref.container, ref.path);
  }

  private stagingDir(ref: BlobRef): string {
    return this.inside('.staging', ref.container, ref.path);
  }

  /** Joins below the root and proves the result is still below it. The parts were checked by `assertBlobRef`. */
  private inside(...parts: string[]): string {
    const target = resolve(this.root, ...parts.flatMap((part) => part.split('/')));
    if (!target.startsWith(this.root + sep)) {
      throw new BlobPathError('Blob path refused: it leaves the store.');
    }
    return target;
  }

  /**
   * Proves that `target`, or the deepest part of it that exists, lies inside the store once every link on the way
   * is resolved. Call it before reading, creating or removing anything at `target`.
   */
  private async contained(target: string): Promise<void> {
    let realRoot: string;
    try {
      realRoot = await realpath(this.root);
    } catch (error) {
      if (isMissing(error)) return; // no store folder yet: nothing exists that could lead outside
      throw local(error);
    }
    let existing = target;
    while (existing !== this.root && (await lstat(existing).catch(() => null)) === null) {
      existing = dirname(existing);
    }
    let real: string;
    try {
      real = await realpath(existing);
    } catch (error) {
      throw local(error);
    }
    if (real !== realRoot && !real.startsWith(realRoot + sep)) {
      throw new BlobPathError('Blob path refused: a link leads out of the store.');
    }
  }

  /** Creates a folder of the store, proving before and after that it lies inside the store. */
  private async safeDir(dir: string): Promise<string> {
    try {
      await mkdir(this.root, { recursive: true });
      // First the part that exists already, so nothing is created through a link that leads outside.
      await this.contained(dir);
      await mkdir(dir, { recursive: true });
    } catch (error) {
      throw local(error);
    }
    await this.contained(dir);
    return dir;
  }

  /** Removes a file or a folder of the store, after one more proof that it lies inside the store. */
  private async remove(target: string, recursive: boolean): Promise<void> {
    await this.contained(target);
    try {
      await rm(target, { recursive, force: true });
    } catch (error) {
      throw local(error);
    }
  }

  /** Removes the staged blocks of one blob, and its staging folder when nothing else is in it. */
  private async clearStaging(ref: BlobRef): Promise<void> {
    const staging = this.stagingDir(ref);
    await this.contained(staging);
    let entries;
    try {
      entries = await readdir(staging, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw local(error);
    }
    for (const entry of entries) {
      // A block is a plain file. A link with a block's name that leads outside is refused by remove().
      if (!entry.isDirectory() && entry.name.startsWith(BLOCK_PREFIX)) {
        await this.remove(join(staging, entry.name), false);
      }
    }
    // Blocks of a blob below this path may still be here: then the folder stays.
    await rmdir(staging).catch(() => undefined);
  }

  /** The stats of a regular file inside the store, or null when nothing is there. A link is refused. */
  private async regularFile(
    file: string,
  ): Promise<{ size: number; mtimeMs: number; mtime: Date } | null> {
    let stats;
    try {
      stats = await lstat(file);
    } catch (error) {
      if (isMissing(error)) return null;
      throw local(error);
    }
    if (stats.isDirectory()) return null;
    if (!stats.isFile()) throw new BlobPathError('Blob path refused: it is not a regular file.');
    await this.contained(file);
    return stats;
  }

  private async tempFile(): Promise<string> {
    const dir = await this.safeDir(join(this.root, '.tmp'));
    return join(dir, randomUUID());
  }

  /**
   * Moves a finished temp file to the blob's place, so a reader never sees half a file. Write-once: a hard link,
   * which fails when something is there, so two writers cannot both win. Otherwise a rename, which replaces.
   */
  private async publish(
    temp: string,
    ref: BlobRef,
    contentType: string,
    once: boolean,
  ): Promise<void> {
    const file = this.blobFile(ref);
    await this.safeDir(dirname(file));
    // A link planted at the blob's own place would be replaced by the rename, never followed. Refuse it anyway.
    await this.regularFile(file);
    const meta = this.metaFile(ref);
    await this.safeDir(dirname(meta));
    try {
      if (once) await link(temp, file);
      else await rename(temp, file);
    } catch (error) {
      if (once && codeOf(error) === 'EEXIST') throw new BlobExistsError();
      throw local(error);
    }
    const metaTemp = await this.tempFile();
    try {
      await writeFile(metaTemp, JSON.stringify({ contentType }), { flag: 'wx' });
      await rename(metaTemp, meta);
    } catch (error) {
      throw local(error);
    } finally {
      await removeTemp(metaTemp);
    }
  }

  private async readContentType(ref: BlobRef): Promise<string> {
    try {
      if ((await this.regularFile(this.metaFile(ref))) !== null) {
        const parsed: unknown = JSON.parse(await readFile(this.metaFile(ref), 'utf8'));
        const contentType = (parsed as { contentType?: unknown } | null)?.contentType;
        if (typeof contentType === 'string') return contentType;
      }
    } catch (error) {
      if (error instanceof BlobPathError) throw error;
      /* no readable side file: fall through */
    }
    return 'application/octet-stream';
  }

  private async countFiles(dir: string): Promise<number> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return 0;
      throw local(error);
    }
    let count = 0;
    for (const entry of entries) {
      if (entry.isDirectory()) count += await this.countFiles(join(dir, entry.name));
      else count += 1;
    }
    return count;
  }
}

/** Not a character of a blob path, so a block file can never collide with a folder of a deeper blob. */
const BLOCK_PREFIX = '~';

function blockName(blockNo: number): string {
  return BLOCK_PREFIX + String(blockNo).padStart(6, '0');
}

/**
 * A file system error as a store error that is safe to log: only the system error code (ENOSPC, EACCES ...),
 * because a Node file error message holds the full path. Store errors and an abort pass through.
 */
function local(error: unknown): Error {
  if (error instanceof BlobStoreError) return error;
  if (isAbortError(error)) return error as Error;
  const code = codeOf(error);
  return new BlobStoreError(
    `Local store error: ${/^[A-Z0-9_]{1,32}$/.test(code) ? code : 'unknown'}.`,
  );
}

/** A Node file system error: it carries the full path, so it never leaves the store as it is. */
function isFileError(error: unknown): boolean {
  const raw = error as { path?: unknown; syscall?: unknown } | null;
  return typeof raw?.path === 'string' || typeof raw?.syscall === 'string';
}

/** Removes a temp file. A failure here must never hide the result or the error of the write itself. */
async function removeTemp(temp: string): Promise<void> {
  await rm(temp, { force: true }).catch(() => undefined);
}
