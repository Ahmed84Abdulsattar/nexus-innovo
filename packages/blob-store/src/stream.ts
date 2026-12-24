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

/** The error of a call that was stopped through its `AbortSignal`. */
export function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  return Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

export interface SourceWatch {
  /** The first error the caller's stream gave, if any. */
  failure(): Error | undefined;
  /** Takes the abort listener off again. Call it in a `finally`. */
  done(): void;
}

/**
 * Watches the stream a caller gave to a write, so both stores report its failure the same way:
 * - when the stream itself fails, the write fails with that very error. It is the caller's own; a stream that
 *   came from `read` (a copy) gives errors that are already cut down to what may be logged;
 * - when the call is aborted, the stream is destroyed, so nothing keeps reading from it.
 */
export function watchSource(source: Readable, signal: AbortSignal | undefined): SourceWatch {
  let failure: Error | undefined;
  const onError = (error: unknown): void => {
    failure ??= error instanceof Error ? error : new Error('The source stream failed.');
  };
  const onAbort = (): void => {
    if (signal !== undefined && !source.destroyed) source.destroy(abortError(signal));
  };
  source.on('error', onError);
  signal?.addEventListener('abort', onAbort, { once: true });
  return {
    failure: () => failure,
    done: () => {
      // The error listener stays: an error that comes after the write gave up must still find a listener.
      signal?.removeEventListener('abort', onAbort);
    },
  };
}
