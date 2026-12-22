import type { INestApplication } from '@nestjs/common';

/** The signals a container platform or a terminal sends to stop the process. */
export const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'];

/**
 * Stop cleanly on SIGTERM (every release and every scale-in of Container Apps) and SIGINT (Q291).
 * Nest then closes the HTTP server before the shutdown hooks run, and Fastify's close does this:
 * - the listening socket closes at once, so a new connection is refused and the ingress sends the
 *   request to another replica;
 * - a request that is already running gets its full answer;
 * - idle keep-alive connections are closed; a request that still arrives on an open connection gets
 *   Fastify's own 503 with `Connection: close`, without running any handler.
 * Only then the database pool and the LISTEN connection close (their `onApplicationShutdown`).
 * Container Apps waits 30 seconds (terminationGracePeriodSeconds) before it kills the container; the
 * longest request is bounded by the 5 s statement timeout, so that is enough.
 */
export function enableGracefulShutdown(app: INestApplication): void {
  app.enableShutdownHooks(SHUTDOWN_SIGNALS);
}
