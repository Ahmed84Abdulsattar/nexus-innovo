import { type NestFastifyApplication, RouteConfig } from '@nestjs/platform-fastify';

/** The key in a route's Fastify config that turns the hook below on for it. */
const EMPTY_BODY_ACCEPTED = 'nexusEmptyBodyAccepted';

/**
 * A POST that takes no body, and still answers a caller that names a JSON body and sends none (P2-38 review L2).
 *
 * Many HTTP clients set `Content-Type: application/json` on every POST. Fastify refuses such a request with no
 * body as a 400 before any guard runs. A route marked with this is asked the same way with and without that
 * header. Only for a route that reads no body: every other route keeps the 400.
 */
export const EmptyBodyAccepted = (): MethodDecorator =>
  RouteConfig({ [EMPTY_BODY_ACCEPTED]: true });

/**
 * For a route marked with {@link EmptyBodyAccepted}: a request with no body (no `Transfer-Encoding`, and no
 * `Content-Length` or a `Content-Length` of 0) loses its `Content-Type` before the body is parsed, so no parser
 * runs. A request that does send a body is not touched: `{}` is parsed as on every route, and a broken body is
 * still a 400. A zero-byte JSON POST sent chunked (`Transfer-Encoding`) still gets the 400, because its length
 * is not known before the body is read; browsers send `Content-Length: 0`. Call before `app.init()` (security.ts does).
 */
export function applyEmptyBody(app: NestFastifyApplication): void {
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', async (request) => {
      const config = request.routeOptions.config as unknown as Record<string, unknown> | undefined;
      if (config?.[EMPTY_BODY_ACCEPTED] !== true) return;
      const headers = request.raw.headers;
      if (headers['transfer-encoding'] !== undefined) return;
      const length = headers['content-length'];
      if (length !== undefined && Number(length) !== 0) return;
      delete headers['content-type'];
    });
}
