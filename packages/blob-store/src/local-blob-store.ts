import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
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
  type BlobInfo,
  type BlobRead,
  type BlobStore,
  type BlobWriteOptions,
  type ByteRange,
  resolveRange,
} from './blob-store.js';
import {
  BlobBlockError,
  BlobNotFoundError,
  BlobPathError,
  BlobStoreError,
  LocalBlobStoreRefusedError,
} from './errors.js';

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

const isMissing = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException | null)?.code ?? '');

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
 * Limits against Azure, acceptable for a laptop: a path cannot be both a blob and a folder (`a` and `a/b`), and on
 * a file system that ignores case (Windows, macOS) two paths that differ only by case are one file.
 *
 * Safety: every path passes `assertBlobRef`, the resolved file must lie inside the root, and a symbolic link
 * anywhere on the way is refused, so a link planted in the folder cannot lead a read or a write outside it.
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
    const temp = await this.tempFile();
    try {
      await pipeline(
        Buffer.isBuffer(data) ? Readable.from([data]) : data,
        createWriteStream(temp, { flags: 'wx' }),
      );
      await this.publish(temp, ref, options.contentType);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async stageBlock(ref: BlobRef, blockNo: number, data: Buffer): Promise<void> {
    assertBlobRef(ref);
    assertBlock(blockNo, data);
    const target = join(await this.safeDir(this.stagingDir(ref)), blockName(blockNo));
    const temp = await this.tempFile();
    try {
      await writeFile(temp, data, { flag: 'wx' });
      await rename(temp, target);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async commitBlocks(ref: BlobRef, blockCount: number, options: BlobWriteOptions): Promise<void> {
    assertBlobRef(ref);
    assertBlockCount(blockCount);
    assertContentType(options.contentType);
    const staging = this.stagingDir(ref);
    const blocks: string[] = [];
    for (let blockNo = 0; blockNo < blockCount; blockNo += 1) {
      const file = join(staging, blockName(blockNo));
      if ((await this.regularFile(file)) === null) {
        throw new BlobBlockError('Commit refused: a block of the upload is missing.');
      }
      blocks.push(file);
    }
    const temp = await this.tempFile();
    try {
      const out = createWriteStream(temp, { flags: 'wx' });
      await pipeline(async function* () {
        for (const file of blocks) yield* createReadStream(file);
      }, out);
      await this.publish(temp, ref, options.contentType);
    } finally {
      await rm(temp, { force: true });
    }
    await this.clearStaging(ref);
  }

  async stat(ref: BlobRef): Promise<BlobInfo | null> {
    assertBlobRef(ref);
    const file = this.blobFile(ref);
    const stats = await this.regularFile(file);
    if (stats === null) return null;
    return {
      sizeBytes: stats.size,
      contentType: await this.readContentType(ref),
      etag: `"${stats.size.toString(16)}-${Math.trunc(stats.mtimeMs).toString(16)}"`,
      lastModified: stats.mtime,
    };
  }

  async exists(ref: BlobRef): Promise<boolean> {
    return (await this.stat(ref)) !== null;
  }

  async read(ref: BlobRef, range?: ByteRange): Promise<BlobRead> {
    const info = await this.stat(ref);
    if (info === null) throw new BlobNotFoundError();
    const resolved = resolveRange(range, info.sizeBytes);
    const stream =
      resolved.length === 0
        ? Readable.from([])
        : createReadStream(this.blobFile(ref), { start: resolved.start, end: resolved.end });
    return { ...info, stream, range: resolved };
  }

  async copy(from: BlobRef, to: BlobRef): Promise<void> {
    assertBlobRef(from);
    assertBlobRef(to);
    const source = await this.read(from);
    try {
      await this.put(to, source.stream, { contentType: source.contentType });
    } finally {
      source.stream.destroy();
    }
  }

  async delete(ref: BlobRef): Promise<boolean> {
    assertDeletable(ref);
    const existed = (await this.regularFile(this.blobFile(ref))) !== null;
    if (existed) await rm(this.blobFile(ref), { force: true });
    if ((await this.regularFile(this.metaFile(ref))) !== null)
      await rm(this.metaFile(ref), { force: true });
    await this.clearStaging(ref);
    return existed;
  }

  async deletePrefix(container: BlobContainer, prefix: string): Promise<number> {
    const ref = { container, path: prefix };
    assertDeletable(ref);
    const folder = this.blobFile(ref);
    const count = await this.countFiles(folder);
    for (const target of [folder, this.metaFile(ref), this.stagingDir(ref)]) {
      const stats = await lstat(target).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      // Only a folder is a prefix. A blob that happens to have this exact path is not below it.
      if (stats?.isDirectory()) await rm(target, { recursive: true, force: true });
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
    if (!target.startsWith(this.root + sep))
      throw new BlobPathError('Blob path refused: it leaves the store.');
    return target;
  }

  /** Creates a folder of the store and proves, with links resolved, that it is still inside the root. */
  private async safeDir(dir: string): Promise<string> {
    await mkdir(this.root, { recursive: true });
    const realRoot = await realpath(this.root);
    const check = async (path: string): Promise<void> => {
      const real = await realpath(path);
      if (real !== realRoot && !real.startsWith(realRoot + sep)) {
        throw new BlobPathError('Blob path refused: a link leads out of the store.');
      }
    };
    // First the part that exists already, so nothing is created through a link that leads outside.
    let existing = dir;
    while (existing !== this.root && (await lstat(existing).catch(() => null)) === null) {
      existing = dirname(existing);
    }
    await check(existing);
    await mkdir(dir, { recursive: true });
    await check(dir);
    return dir;
  }

  /** Removes the staged blocks of one blob, and its staging folder when nothing else is in it. */
  private async clearStaging(ref: BlobRef): Promise<void> {
    const staging = this.stagingDir(ref);
    let entries;
    try {
      entries = await readdir(staging, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw new BlobStoreError(`Local store error: ${errorCode(error)}.`);
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.startsWith(BLOCK_PREFIX))
        await rm(join(staging, entry.name), { force: true });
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
      throw new BlobStoreError(`Local store error: ${errorCode(error)}.`);
    }
    if (stats.isDirectory()) return null;
    if (!stats.isFile()) throw new BlobPathError('Blob path refused: it is not a regular file.');
    const [realRoot, realFile] = await Promise.all([realpath(this.root), realpath(file)]);
    if (!realFile.startsWith(realRoot + sep)) {
      throw new BlobPathError('Blob path refused: a link leads out of the store.');
    }
    return stats;
  }

  private async tempFile(): Promise<string> {
    const dir = await this.safeDir(join(this.root, '.tmp'));
    return join(dir, randomUUID());
  }

  /** Moves a finished temp file to the blob's place (a rename, so a reader never sees half a file). */
  private async publish(temp: string, ref: BlobRef, contentType: string): Promise<void> {
    const file = this.blobFile(ref);
    await this.safeDir(dirname(file));
    // A link planted at the blob's own place would be replaced by the rename, never followed. Refuse it anyway.
    await this.regularFile(file);
    const meta = this.metaFile(ref);
    await this.safeDir(dirname(meta));
    try {
      await rename(temp, file);
    } catch (error) {
      throw new BlobStoreError(`Local store error: ${errorCode(error)}.`);
    }
    const metaTemp = await this.tempFile();
    try {
      await writeFile(metaTemp, JSON.stringify({ contentType }), { flag: 'wx' });
      await rename(metaTemp, meta);
    } finally {
      await rm(metaTemp, { force: true });
    }
  }

  private async readContentType(ref: BlobRef): Promise<string> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.metaFile(ref), 'utf8'));
      const contentType = (parsed as { contentType?: unknown } | null)?.contentType;
      if (typeof contentType === 'string') return contentType;
    } catch {
      /* no side file: fall through */
    }
    return 'application/octet-stream';
  }

  private async countFiles(dir: string): Promise<number> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return 0;
      throw new BlobStoreError(`Local store error: ${errorCode(error)}.`);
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

/** Only the system error code (ENOSPC, EACCES ...): a Node file error message holds the full path. */
function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'unknown';
}
