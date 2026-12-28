import { createHash } from 'node:crypto';
import { applyDecorators, Header } from '@nestjs/common';
import { type NestFastifyApplication, RouteConfig } from '@nestjs/platform-fastify';
import { ApiHeader, ApiResponse } from '@nestjs/swagger';

/** The key in a route's Fastify config that turns the hook below on for it. */
const CONDITIONAL_GET = 'nexusConditionalGet';

/**
 * A read that the browser may keep and must ask about before every use (docs/10 "Kept answers"; the phase 2 site
 * layout reads, `05` section 7.2a). The answer carries a strong `ETag` and `Cache-Control: private, no-cache`. A
 * request whose `If-None-Match` names that tag gets `304` with no body.
 *
 * The tag is made from the bytes that would be sent, after the token, the permission and the project scope were
 * checked and the handler ran, so a 304 never tells a caller more than the 200 would. It saves the bytes on the
 * wire, not the read: every request still reads the database.
 */
export const ConditionalGet = (): MethodDecorator =>
  applyDecorators(
    RouteConfig({ [CONDITIONAL_GET]: true }),
    Header('Cache-Control', 'private, no-cache'),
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

/**
 * Adds the `ETag` and the 304 to every route marked with {@link ConditionalGet}. Only a 200 of a GET is touched:
 * an error answer gets no tag. Call before `app.init()` (security.ts does).
 */
export function applyConditionalGet(app: NestFastifyApplication): void {
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onSend', async (request, reply, payload: unknown) => {
      const config = request.routeOptions.config as unknown as Record<string, unknown> | undefined;
      if (config?.[CONDITIONAL_GET] !== true) return payload;
      if (request.method !== 'GET' || reply.statusCode !== 200) return payload;
      if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
      const etag = etagOf(payload);
      void reply.header('etag', etag);
      if (!ifNoneMatchHits(request.headers['if-none-match'], etag)) return payload;
      void reply.code(304);
      void reply.removeHeader('content-type');
      void reply.removeHeader('content-length');
      return null;
    });
}
