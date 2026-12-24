import { PassThrough, Readable } from 'node:stream';
import { BlobStoreError } from './errors.js';

/**
 * Hands out a stream whose errors are safe to log. An error of the source (the Azure SDK's carries the request
 * and its headers; a Node file error carries the full path) is replaced by `describe(error)` before the reader
 * can see it. Closing the returned stream closes the source. A source that closes before its end with no error
 * (a dropped connection) fails the returned stream too, so a reader never takes half a blob for a whole one.
 */
export function guardStream(
  source: NodeJS.ReadableStream,
  describe: (error: unknown) => Error,
): Readable {
  const input =
    source instanceof Readable ? source : Readable.from(source as AsyncIterable<Buffer>);
  const output = new PassThrough();
  // `on`, not `once`: a second error of the source must find a listener too, or it would stop the process.
  input.on('error', (error) => {
    if (!output.destroyed) output.destroy(describe(error));
  });
  input.once('close', () => {
    if (!input.readableEnded && !output.destroyed) {
      output.destroy(new BlobStoreError('The blob stream closed before its end.'));
    }
  });
  output.once('close', () => {
    if (!input.destroyed) input.destroy();
  });
  input.pipe(output);
  return output;
}

/** The error of a call that was stopped through its `AbortSignal`: always one named `AbortError`. */
export function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  return Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

/** Throws the `AbortError` of a signal that is already aborted (whatever its `reason` is). */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
}

export interface SourceWatch {
  /** The first failure of the caller's stream, if any: its own error, or "closed before its end". */
  failure(): Error | undefined;
  /** Throws when the stream has failed, or is of no use any more (destroyed). Call it after an `await`. */
  check(): void;
  /**
   * The result of `work`, or a rejection as soon as the stream fails. So a write cannot wait for ever on a stream
   * that will never give its end.
   */
  race<T>(work: Promise<T>): Promise<T>;
  /** Takes the abort listener off again. Call it in a `finally`. */
  done(): void;
}

/**
 * Watches the stream a caller gave to a write, so both stores report its failure the same way. Call it BEFORE the
 * first `await` of the write: from then on the stream always has an error listener, so an error that comes while
 * the store is still asking storage something cannot stop the process.
 * - When the stream itself fails, the write fails with that very error. It is the caller's own; a stream that
 *   came from `read` (a copy) gives errors that are already cut down to what may be logged.
 * - When the stream closes before its end with no error, the write fails with a store error.
 * - When the call is aborted, the stream is destroyed, so nothing keeps reading from it.
 */
export function watchSource(source: Readable, signal: AbortSignal | undefined): SourceWatch {
  let failure: Error | undefined;
  let reject: (error: Error) => void = () => undefined;
  const failed = new Promise<never>((_, rejectFailed) => {
    reject = rejectFailed;
  });
  // Nobody may be racing: the rejection must not count as unhandled.
  failed.catch(() => undefined);
  const fail = (error: Error): void => {
    if (failure !== undefined) return;
    failure = error;
    reject(error);
  };
  const closedEarly = (): Error => new BlobStoreError('The source stream closed before its end.');
  const onError = (error: unknown): void => {
    fail(error instanceof Error ? error : new BlobStoreError('The source stream failed.'));
  };
  const onClose = (): void => {
    if (!source.readableEnded) fail(closedEarly());
  };
  const onAbort = (): void => {
    if (signal !== undefined && !source.destroyed) source.destroy(abortError(signal));
  };
  // The error listener stays for the life of the stream: an error that comes after the write gave up must still
  // find a listener.
  source.on('error', onError);
  source.once('close', onClose);
  signal?.addEventListener('abort', onAbort, { once: true });
  return {
    failure: () => failure,
    check: () => {
      if (failure !== undefined) throw failure;
      // Destroyed before the watch began (its events are gone), or read to its end by someone else.
      if (source.destroyed || source.readableEnded) throw closedEarly();
    },
    race: (work) => Promise.race([work, failed]),
    done: () => {
      signal?.removeEventListener('abort', onAbort);
    },
  };
}
