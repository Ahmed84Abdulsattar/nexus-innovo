import { afterAll, describe, expect, it } from 'vitest';
import {
  startAzureMonitor,
  TELEMETRY_SERVICE_NAME,
  type StartedTelemetry,
} from '../src/common/observability/telemetry.js';

/**
 * The real Azure Monitor distro, started the way the API starts it, against an address that does not exist
 * (`.invalid` never resolves), so nothing leaves this machine. It proves what the fake of
 * request-timing.test.ts cannot: the three packages load, the options have the names this version knows,
 * and a request record becomes a span. Whether Azure accepts it is only seen on dev (alerts.md section 4).
 */
describe(
  'startAzureMonitor with the installed @azure/monitor-opentelemetry',
  { timeout: 60_000 },
  () => {
    const saved = { ...process.env };
    let started: StartedTelemetry | undefined;

    afterAll(async () => {
      await started?.stop();
      for (const k of Object.keys(process.env)) delete process.env[k];
      Object.assign(process.env, saved);
    });

    it('starts, records requests and stops without an error', async () => {
      delete process.env['OTEL_SERVICE_NAME'];
      started = await startAzureMonitor({
        connectionString:
          'InstrumentationKey=00000000-0000-4000-8000-00000000a111;IngestionEndpoint=https://nexus-telemetry-test.invalid/',
        managedIdentityClientId: undefined,
      });
      expect(process.env['OTEL_SERVICE_NAME']).toBe(TELEMETRY_SERVICE_NAME);
      // No usage statistics about the SDK are sent.
      expect(process.env['APPLICATIONINSIGHTS_STATSBEAT_DISABLED']).toBe('true');

      // A tracer provider is registered: spans are recorded, not dropped by the no-op default.
      const api = await import('@opentelemetry/api');
      const probe = api.trace.getTracer('test').startSpan('probe');
      expect(probe.spanContext().traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(probe.spanContext().traceId).not.toBe('0'.repeat(32));
      probe.end();

      for (const status of [200, 404, 503]) {
        started.recordRequest({
          method: 'GET',
          route: '/v1/projects/:projectId',
          status,
          durationMs: 12.5,
          correlationId: '00000000-0000-4000-8000-00000000d444',
        });
      }
      started.recordRequest({
        method: 'POST',
        route: 'unmatched',
        status: 404,
        durationMs: 0,
        correlationId: undefined,
      });

      const stopping = started.stop();
      started = undefined;
      await expect(stopping).resolves.toBeUndefined();
    });
  },
);
