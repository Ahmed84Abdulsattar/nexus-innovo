import { createHash } from 'node:crypto';
import { applyDecorators } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { ApiHeader, ApiResponse } from '@nestjs/swagger';
import { CONDITIONAL_GET, routeMarker } from './route-marker.js';

/**
 * A read that the browser may keep and must ask about before every use (docs/10 "Kept answers"; the phase 2 site
 * layout reads, `05` section 7.2a). The answer carries a strong `ETag` and `Cache-Control: private, no-cache`. A
 * request whose `If-None-Match` names that tag gets `304` with no body.
 *
 * The tag is made from the bytes that would be sent, after the token, the permission and the project scope were
 * checked and the handler ran, so a 304 never tells a caller more than the 200 would. It saves the bytes on the
 * wire, not the read: every request still reads the database.
 *
 * Only a 200 and its 304 may be kept. Every other answer of a marked route (401, 404, 422, 429, 5xx) is
 * `Cache-Control: no-store` with no tag, so an error is never kept and a 404 looks the same whoever raised it.
 *
 * NEVER put this on a route that answers a token or any other secret (the viewer token of P2-38, a client access
 * token): such an answer is `no-store`, and a browser must not keep it at all. Such a route is marked
 * `@NoCompression()` (compression.ts), and a handler with both decorators fails when its class is defined.
 */
export const ConditionalGet = (): MethodDecorator =>
  applyDecorators(
    routeMarker(CONDITIONAL_GET),
    ApiHeader({
      name: 'If-None-Match',
      required: false,
      description: 'The `ETag` of the answer the caller holds. A match answers 304 with no body.',
    }),
    ApiResponse({
      status: 304,
      description: 'Not changed since the answer the `If-None-Match` tag names.',
    }),
  );

/** A strong entity tag of the bytes of an answer. */
export function etagOf(payload: string | Buffer): string {
  return `"${createHash('sha256').update(payload).digest('base64url')}"`;
}

/**
 * Whether an `If-None-Match` value names `etag` (RFC 9110 section 13.1.2): `*`, or a list of tags compared weakly,
 * so a `W/` in front of a tag is ignored.
 */
export function ifNoneMatchHits(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const value = Array.isArray(header) ? header.join(',') : header;
  if (value.trim() === '*') return true;
  return value.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

/** What a kept answer says: keep it for this user only, and ask before every use. */
const KEPT = 'private, no-cache';

/**
 * Adds the `ETag`, the `Cache-Control` and the 304 to every route marked with {@link ConditionalGet}. A 200 of a
 * GET or a HEAD gets the tag and `private, no-cache`; any other status gets `no-store` and no tag. A HEAD is
 * handled as its GET: Fastify answers it from the GET handler and drops the body after this hook, so the tag is
 * that of the bytes the GET would send. Call before `app.init()` (security.ts does).
 */
export function applyConditionalGet(app: NestFastifyApplication): void {
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onSend', async (request, reply, payload: unknown) => {
      const config = request.routeOptions.config as unknown as Record<string, unknown> | undefined;
      if (config?.[CONDITIONAL_GET] !== true) return payload;
      const read = request.method === 'GET' || request.method === 'HEAD';
      const whole = typeof payload === 'string' || Buffer.isBuffer(payload);
      if (!read || reply.statusCode !== 200 || !whole) {
        void reply.header('cache-control', 'no-store');
        void reply.removeHeader('etag');
        return payload;
      }
      const etag = etagOf(payload);
      void reply.header('etag', etag);
      void reply.header('cache-control', KEPT);
      if (!ifNoneMatchHits(request.headers['if-none-match'], etag)) return payload;
      void reply.code(304);
      void reply.removeHeader('content-type');
      void reply.removeHeader('content-length');
      // A GET sends no body. A HEAD hands the bytes on: Fastify's own HEAD step, which runs after this hook,
      // drops them, and it fails on a null.
      return request.method === 'HEAD' ? payload : null;
    });
}
