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
 * How long that can take: most requests are bounded by the 5 s statement timeout, but a CSV export may run for
 * up to EXPORT_MAX_SEND_SECONDS (230 s by default, read and send). So before the server closes, every running
 * export is cut within 55 s (EXPORT_SHUTDOWN_CUT_MS, `beforeApplicationShutdown` in
 * modules/explorer/export-send-limit.ts, with a `csv_export_cut ... reason=shutdown` line), and a statement of
 * its read ends within 60 s (EXPORT_DEADLINE_MS). Container Apps waits 75 seconds before it kills the container
 * (terminationGracePeriodSeconds on the api in infra/modules/containerApps.bicep; a test in infra/scripts keeps
 * the numbers apart). Its default of 30 s would kill a running export without its log line.
 */
export function enableGracefulShutdown(app: INestApplication): void {
  app.enableShutdownHooks(SHUTDOWN_SIGNALS);
}
