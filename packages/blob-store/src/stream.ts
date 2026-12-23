import { PassThrough, Readable } from 'node:stream';

/**
 * Hands out a stream whose errors are safe to log. An error of the source (the Azure SDK's carries the request
 * and its headers; a Node file error carries the full path) is replaced by `describe(error)` before the reader
 * can see it. Closing the returned stream closes the source.
 */
export function guardStream(
  source: NodeJS.ReadableStream,
  describe: (error: unknown) => Error,
): Readable {
  const input =
    source instanceof Readable ? source : Readable.from(source as AsyncIterable<Buffer>);
  const output = new PassThrough();
  input.once('error', (error) => output.destroy(describe(error)));
  output.once('close', () => {
    if (!input.destroyed) input.destroy();
  });
  input.pipe(output);
  return output;
}
