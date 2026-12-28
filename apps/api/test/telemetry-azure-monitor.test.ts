import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import {
  startAzureMonitor,
  TELEMETRY_SERVICE_NAME,
  type StartedTelemetry,
  type TelemetryProbes,
} from '../src/common/observability/telemetry.js';

/**
 * `require`, not `import`: the OpenTelemetry instrumentations patch modules as they are required, which is
 * how Fastify gets `http` and how `pg` loads its parts. An instrumentation that was active would patch these.
 */
const require = createRequire(import.meta.url);

type Processor = NonNullable<TelemetryProbes['spanProcessors']>[number];
type EndedSpan = Parameters<Processor['onEnd']>[0];

/** Keeps every span the SDK ends, in memory. */
function memoryProcessor(): { processor: Processor; spans: EndedSpan[] } {
  const spans: EndedSpan[] = [];
  const processor: Processor = {
    onStart: () => undefined,
    onEnd: (span) => void spans.push(span),
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
  return { processor, spans };
}

/** What an automatic instrumentation would add, and what must never leave the api. */
const FORBIDDEN_ATTRIBUTES = [
  'url.full',
  'url.path',
  'url.query',
  'http.url',
  'http.target',
  'http.host',
  'server.address',
  'client.address',
  'net.peer.ip',
  'net.peer.name',
  'user_agent.original',
  'http.user_agent',
  'db.statement',
  'db.query.text',
  'db.connection_string',
  'db.user',
];

/**
 * The real Azure Monitor distro, started the way the API starts it, against an address that does not exist
 * (`.invalid` never resolves), so nothing leaves this machine. It proves what the fake of
 * request-timing.test.ts cannot: the three packages load, the options have the names this version knows,
 * a request record becomes a span, and NO other span is made (review L3): an HTTP call and a PostgreSQL
 * call in the same process leave no trace. Whether Azure accepts the records is only seen on dev
 * (alerts.md section 4).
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

    it('starts, makes only the hand-written request spans, and stops without an error', async () => {
      delete process.env['OTEL_SERVICE_NAME'];
      const memory = memoryProcessor();
      started = await startAzureMonitor(
        {
          connectionString:
            'InstrumentationKey=00000000-0000-4000-8000-00000000a111;IngestionEndpoint=https://nexus-telemetry-test.invalid/',
          managedIdentityClientId: undefined,
        },
        // No rate limit, so every span that is made is seen here.
        { spanProcessors: [memory.processor], tracesPerSecond: 0 },
      );
      expect(process.env['OTEL_SERVICE_NAME']).toBe(TELEMETRY_SERVICE_NAME);
      // No usage statistics about the SDK are sent.
      expect(process.env['APPLICATIONINSIGHTS_STATSBEAT_DISABLED']).toBe('true');

      // A tracer provider is registered: spans are recorded, not dropped by the no-op default.
      const api = await import('@opentelemetry/api');
      const probe = api.trace.getTracer('test').startSpan('probe');
      expect(probe.spanContext().traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(probe.spanContext().traceId).not.toBe('0'.repeat(32));
      probe.end();
      expect(memory.spans.map((s) => s.name)).toEqual(['probe']);

      // Required AFTER the start, like the modules of the app: an active instrumentation patches them here.
      const http = require('http') as typeof import('node:http');
      const pg = require('pg') as typeof import('pg');

      // An incoming and an outgoing HTTP request, with a query string that must never be recorded.
      const server = http.createServer((_req, res) => res.end('ok'));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const port = (server.address() as AddressInfo).port;
        const body = await new Promise<string>((resolve, reject) => {
          http
            .get(`http://127.0.0.1:${port}/v1/secret-path?token=secret-query`, (res) => {
              let text = '';
              res.setEncoding('utf8');
              res.on('data', (chunk: string) => (text += chunk));
              res.on('end', () => resolve(text));
            })
            .on('error', reject);
        });
        expect(body).toBe('ok');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }

      // A PostgreSQL call: nothing listens on port 1, so it fails, which is enough for an instrumentation
      // to make a span for it.
      const client = new pg.Client({
        host: '127.0.0.1',
        port: 1,
        user: 'nexus_secret_user',
        database: 'nexus_secret_db',
        connectionTimeoutMillis: 3_000,
      });
      client.on('error', () => undefined);
      await expect(
        client.connect().then(() => client.query('SELECT 1 AS secret_statement')),
      ).rejects.toThrow();
      await client.end().catch(() => undefined);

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

      // Only the probe and the four hand-written request spans exist: no HTTP client or server span, and no
      // database span.
      expect(memory.spans.map((s) => s.name)).toEqual([
        'probe',
        'GET /v1/projects/:projectId',
        'GET /v1/projects/:projectId',
        'GET /v1/projects/:projectId',
        'POST unmatched',
      ]);
      const requests = memory.spans.slice(1);
      for (const span of requests) {
        expect(['GET /v1/projects/:projectId', 'POST unmatched']).toContain(span.name);
        expect(span.kind).toBe(api.SpanKind.SERVER);
        expect(span.parentSpanContext).toBeUndefined();
        for (const name of FORBIDDEN_ATTRIBUTES) {
          expect(span.attributes[name], `${span.name} ${name}`).toBeUndefined();
        }
        // Exactly what recordRequest writes. The SDK adds bookkeeping of its own (sampling, "already counted
        // in the standard metrics"), under its two prefixes; those hold no request data.
        const own = Object.keys(span.attributes).filter(
          (k) => !k.startsWith('microsoft.') && !k.startsWith('_MS.'),
        );
        for (const [k, v] of Object.entries(span.attributes)) {
          if (!own.includes(k)) expect(String(v).length, k).toBeLessThan(40);
        }
        expect(own).toEqual(
          span.name === 'POST unmatched'
            ? ['http.request.method', 'http.route', 'http.response.status_code']
            : [
                'http.request.method',
                'http.route',
                'http.response.status_code',
                'nexus.correlation_id',
              ],
        );
        expect(span.attributes['http.route']).toBe(span.name.split(' ')[1]);
        const status = span.attributes['http.response.status_code'] as number;
        expect(span.status.code).toBe(
          status >= 500 ? api.SpanStatusCode.ERROR : api.SpanStatusCode.UNSET,
        );
      }
      const everything = JSON.stringify(
        memory.spans.map((s) => [s.name, s.attributes, s.events, s.links]),
      );
      for (const secret of ['secret', '127.0.0.1', 'SELECT', 'token=']) {
        expect(everything).not.toContain(secret);
      }

      const stopping = started.stop();
      started = undefined;
      await expect(stopping).resolves.toBeUndefined();
    });
  },
);
