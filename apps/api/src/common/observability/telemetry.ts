// Types only: erased when compiled, so nothing of the package is loaded by this line.
import type { AzureMonitorOpenTelemetryOptions } from '@azure/monitor-opentelemetry';
import type { AppConfig } from '../../config/env.js';

/** One finished request, as it is sent to Application Insights. Nothing else about a request is sent. */
export interface RequestRecord {
  method: string;
  /** The route TEMPLATE (`/v1/projects/:projectId`), never the real path: no ids, no query string. */
  route: string;
  status: number;
  durationMs: number;
  /** The server-made request id: the `correlationId` of error bodies and log lines. */
  correlationId: string | undefined;
}

export interface StartedTelemetry {
  recordRequest(request: RequestRecord): void;
  /** Sends what is still in memory and stops. */
  stop(): Promise<void>;
}

/**
 * For the tests only; the app passes none. `spanProcessors` see every span the SDK records, and
 * `tracesPerSecond: 0` switches the rate limit off, so a test sees all of them.
 */
export type TelemetryProbes = Pick<
  AzureMonitorOpenTelemetryOptions,
  'spanProcessors' | 'tracesPerSecond'
>;

export type TelemetryStarter = (
  telemetry: NonNullable<AppConfig['telemetry']>,
  probes?: TelemetryProbes,
) => Promise<StartedTelemetry>;

/** The role name the api shows under in Application Insights. */
export const TELEMETRY_SERVICE_NAME = 'nexus-api';
/** At most this many request records a second are sent in full; the request counts and times stay exact. */
export const TRACES_PER_SECOND = 5;

/**
 * Starts the Azure Monitor OpenTelemetry distro (`@azure/monitor-opentelemetry`, the SDK Microsoft supports
 * for Node.js). Called only when APPLICATIONINSIGHTS_CONNECTION_STRING is set; the three packages are imported
 * here, with `import()`, so without the variable they are never loaded.
 *
 * What is sent: one request record per API call (method, route template, status, duration, correlation id),
 * sampled to `TRACES_PER_SECOND`, and the standard request metrics built from all of them. What is NOT sent:
 * - no automatic instrumentation at all (HTTP, PostgreSQL, Azure SDK, console, ...): it would add real URLs with
 *   their query strings and SQL text. Every record is written by hand in `recordRequest`;
 * - no user id, client address, header, body, path or query string;
 * - no live metrics stream, no performance counters, and no usage statistics about the SDK itself.
 *
 * Sign-in: the Application Insights resource accepts Entra tokens only (local auth is off, infra
 * `appInsights.bicep`). With AZURE_CLIENT_ID set (Container Apps), the user-assigned identity of the app is
 * used; it holds "Monitoring Metrics Publisher". Without it no credential is sent, which works only against a
 * developer's own resource that still allows keys.
 */
export const startAzureMonitor: TelemetryStarter = async (telemetry, probes) => {
  const [monitor, identity, api] = await Promise.all([
    import('@azure/monitor-opentelemetry'),
    import('@azure/identity'),
    import('@opentelemetry/api'),
  ]);
  // The distro reads these two from the environment only.
  process.env['OTEL_SERVICE_NAME'] ??= TELEMETRY_SERVICE_NAME;
  process.env['APPLICATIONINSIGHTS_STATSBEAT_DISABLED'] ??= 'true';
  process.env['APPLICATION_INSIGHTS_NO_STATSBEAT'] ??= 'true';

  const off = { enabled: false };
  monitor.useAzureMonitor({
    azureMonitorExporterOptions: {
      connectionString: telemetry.connectionString,
      // A container's disk is gone at the next restart: records that could not be sent are dropped, not kept.
      disableOfflineStorage: true,
      ...(telemetry.managedIdentityClientId === undefined
        ? {}
        : {
            credential: new identity.ManagedIdentityCredential({
              clientId: telemetry.managedIdentityClientId,
            }),
          }),
    },
    ...(probes?.spanProcessors === undefined ? {} : { spanProcessors: probes.spanProcessors }),
    tracesPerSecond: probes?.tracesPerSecond ?? TRACES_PER_SECOND,
    enableLiveMetrics: false,
    enablePerformanceCounters: false,
    enableStandardMetrics: true,
    instrumentationOptions: {
      azureSdk: off,
      http: off,
      mongoDb: off,
      mySql: off,
      postgreSql: off,
      redis: off,
      redis4: off,
      bunyan: off,
      winston: off,
      console: off,
    },
  });

  const tracer = api.trace.getTracer(TELEMETRY_SERVICE_NAME);
  return {
    recordRequest(request) {
      const end = Date.now();
      const span = tracer.startSpan(`${request.method} ${request.route}`, {
        kind: api.SpanKind.SERVER,
        root: true,
        startTime: new Date(end - request.durationMs),
        attributes: {
          'http.request.method': request.method,
          'http.route': request.route,
          'http.response.status_code': request.status,
          ...(request.correlationId === undefined
            ? {}
            : { 'nexus.correlation_id': request.correlationId }),
        },
      });
      if (request.status >= 500) span.setStatus({ code: api.SpanStatusCode.ERROR });
      span.end(new Date(end));
    },
    stop: () => monitor.shutdownAzureMonitor(),
  };
};
