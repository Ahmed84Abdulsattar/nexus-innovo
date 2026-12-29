import { constants } from 'node:zlib';
import compress from '@fastify/compress';
import { applyDecorators, Header } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { NO_COMPRESSION, routeMarker } from './route-marker.js';

/** Answers smaller than this are sent as they are: compressing them saves nothing worth the work. */
export const COMPRESSION_THRESHOLD_BYTES = 1024;

/**
 * Brotli quality for answers made per request. 11 (the zlib default) is for files compressed once; it costs
 * far more time than it saves bytes here, and 5 and 6 take about twice the time of 4 for under 2% fewer bytes.
 * Measured on the site layout answer: `site-layout-perf.test.ts`, docs/14 "Response compression".
 */
export const BROTLI_QUALITY = 4;

/**
 * Up to this size an answer is compressed in one call and sent with its `Content-Length`; a larger one is
 * compressed as a stream on the thread pool and sent in chunks. The plugin's own default follows the number of
 * cores (4 kB on four, 64 kB on one), so it is fixed here: CI and production take the same path for the same
 * answer. Revisit once the size of the production container is known (Q580).
 */
export const SYNC_COMPRESSION_MAX_BYTES = 65_536;

/** The gzip level (the zlib default), for a client that does not take Brotli. */
export const GZIP_LEVEL = 6;

/**
 * A route that answers a token or another secret (the dev sign-in token, the client configuration with the map
 * key, the viewer token of P2-38): no answer of it is ever compressed, and it is `Cache-Control: no-store`.
 *
 * Why: a compressed answer is shorter when two parts of it repeat. When an answer holds a secret and also text
 * the caller chose (a query value, a body field echoed back), someone who can watch the sizes on the network and
 * make the browser send requests can guess the secret piece by piece (the BREACH attack). Leaving such an answer
 * uncompressed removes the signal. These answers are small, so nothing is lost.
 *
 * It cannot be combined with `@ConditionalGet()` (a kept answer): defining such a handler throws, so the
 * application does not start (route-marker.ts).
 */
export const NoCompression = (): MethodDecorator =>
  applyDecorators(routeMarker(NO_COMPRESSION), Header('Cache-Control', 'no-store'));

/** Adds `Accept-Encoding` to `Vary`, keeping what is there (CORS sets `Origin`). */
function varyOnAcceptEncoding(reply: {
  getHeader: (name: string) => unknown;
  header: (name: string, value: string) => unknown;
}): void {
  const current = reply.getHeader('vary');
  if (current === undefined) {
    reply.header('vary', 'Accept-Encoding');
    return;
  }
  const value = Array.isArray(current) ? current.join(', ') : String(current);
  const names = value.split(',').map((name) => name.trim().toLowerCase());
  if (names.includes('accept-encoding') || names.includes('*')) return;
  reply.header('vary', `${value}, Accept-Encoding`);
}

/**
 * Response compression (docs/10 "Compression"): Brotli or gzip, as the request's `Accept-Encoding` asks, for
 * every answer of 1 kB or more whose type compresses (JSON, problem JSON, CSV, text). A request that names
 * neither gets the bytes as before.
 *
 * - **Never compressed:** a route marked {@link NoCompression}; an answer with no body (204, 304, and every
 *   HEAD, which is answered with the headers of the uncompressed GET); a type that does not compress, which
 *   includes `text/event-stream`; an answer that already has a `Content-Encoding`; and a request that carries
 *   the header `x-no-compression` (the plugin's own opt-out for a client, any value).
 * - **`Vary: Accept-Encoding`** is on every answer of a route that may be compressed, also the small ones and
 *   the 304, so a cache never hands a compressed answer to a client that did not ask for one.
 * - **The ETag** of a kept answer (conditional-get.ts) is made from the bytes before compression. That hook is
 *   an application hook and this plugin adds its hook to each route, and Fastify runs application hooks first,
 *   so the order does not depend on which is registered first. The tag is therefore the same for Brotli, gzip
 *   and no compression, and a 304 (no body) passes through untouched.
 * - **Request bodies are not decompressed.** The plugin can do it; Nexus's request bodies are small JSON, and an
 *   inflated body is a way around the body limit. A compressed request body is refused as unreadable JSON (400).
 *
 * Call before `app.init()` (security.ts does, unless `RESPONSE_COMPRESSION=off`): the plugin sees only the routes
 * added after it. Off is for a deployment where a proxy in front of the API compresses instead (Q580).
 */
export async function applyCompression(app: NestFastifyApplication): Promise<void> {
  const fastify = app.getHttpAdapter().getInstance();

  // Before the plugin, so that its own onRoute hook finds `compress: false` on the route. Two kinds: a marked
  // route (Nest passes the marker as the route's `config`; the plugin reads the route option), and every HEAD
  // route, the ones Fastify makes beside each GET included: there is no body to compress, and compressing one
  // only to drop it is work for nothing.
  fastify.addHook('onRoute', (route) => {
    const config = route.config as Record<string, unknown> | undefined;
    const head = route.method === 'HEAD';
    if (head || config?.[NO_COMPRESSION] === true) (route as { compress?: false }).compress = false;
  });

  fastify.addHook('onSend', async (request, reply, payload: unknown) => {
    const config = request.routeOptions.config as unknown as Record<string, unknown> | undefined;
    if (config?.[NO_COMPRESSION] !== true) varyOnAcceptEncoding(reply);
    return payload;
  });

  await app.register(compress, {
    globalCompression: true,
    globalDecompression: false,
    // The server's order of preference when the client gives several the same weight.
    encodings: ['br', 'gzip', 'identity'],
    threshold: COMPRESSION_THRESHOLD_BYTES,
    syncThreshold: SYNC_COMPRESSION_MAX_BYTES,
    // Off: the plugin would take a body whose first two bytes look like a zlib header (text that starts with
    // "x " does) for one that is compressed already, and send it as it is under the encoding it had announced.
    // Nexus never hands it a compressed body without a Content-Encoding, which it does respect.
    detectAlreadyCompressed: false,
    brotliOptions: { params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } },
    zlibOptions: { level: GZIP_LEVEL },
  });
}
