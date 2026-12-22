import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';
import { safeStartupError } from '../../config/startup-error.js';
import { correlationId } from '../http/correlation.js';
import { RequestStats } from './request-stats.js';
import type { StartedTelemetry, TelemetryStarter } from './telemetry.js';

/** The name of the summary line (the alert rule searches for it; infra alert-signals.test.mjs checks it). */
export const REQUESTS_METRIC = 'nexus.api.requests';
/** One summary line per this many seconds, when at least one request came. */
export const REQUESTS_WINDOW_SECONDS = 60;
/** Stopping waits this long for the last telemetry to be sent. */
const TELEMETRY_STOP_MS = 5_000;

/** How telemetry is started: Azure Monitor in the app (observability.module.ts), a fake in the tests. */
export const TELEMETRY_STARTER = Symbol('TELEMETRY_STARTER');

/** The parts of Fastify this service uses (fastify is not a direct dependency of the api). */
interface TimedRequest {
  id?: unknown;
  method: string;
  is404?: boolean;
  routeOptions?: { url?: string };
}
interface TimedReply {
  statusCode: number;
  elapsedTime: number;
}
interface HookHost {
  addHook(
    name: 'onResponse',
    hook: (request: TimedRequest, reply: TimedReply) => Promise<void>,
  ): unknown;
}

/** Every path no route matched is one bucket: a scanner must not create one series per made-up path. */
export const UNMATCHED_ROUTE = 'unmatched';

/**
 * How long the API takes to answer (Q292, N-04: p95 under 300 ms).
 *
 * - Always: every `REQUESTS_WINDOW_SECONDS` one log line `{"metric":"nexus.api.requests", ..., "p95Ms": ...}`
 *   with the count, the 5xx count and p50, p95, p99 and the maximum of that window, for this replica. One line a
 *   minute instead of one per request keeps the log small; nothing about a single request or user is in it.
 * - With APPLICATIONINSIGHTS_CONNECTION_STRING set: each request also goes to Application Insights
 *   (telemetry.ts). A telemetry problem never stops or slows the API: it is logged once and the API goes on.
 *
 * The probes (`/health/*`) are left out: they are fast and frequent, and would hide slow real requests.
 */
@Injectable()
export class RequestTimingService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('Metrics');
  private readonly stats = new RequestStats();
  private timer: ReturnType<typeof setInterval> | undefined;
  private telemetry: StartedTelemetry | undefined;
  private telemetryBroken = false;

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(TELEMETRY_STARTER) private readonly starter: TelemetryStarter,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.startTelemetry();
    const fastify = this.adapterHost.httpAdapter?.getInstance<HookHost>();
    fastify?.addHook('onResponse', async (request, reply) => {
      this.observe(request, reply);
    });
    this.timer = setInterval(() => this.writeSummary(), REQUESTS_WINDOW_SECONDS * 1000);
    // The summary never keeps a stopping process alive.
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.timer);
    this.writeSummary();
    const telemetry = this.telemetry;
    this.telemetry = undefined;
    if (telemetry === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, TELEMETRY_STOP_MS);
    });
    try {
      await Promise.race([telemetry.stop(), gaveUp]);
    } catch (error) {
      this.logger.warn(`telemetry: could not send the last records (${safeStartupError(error)})`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async startTelemetry(): Promise<void> {
    const telemetry = this.config.telemetry;
    if (telemetry === undefined) return;
    try {
      this.telemetry = await this.starter(telemetry);
      this.logger.log('telemetry: request records go to Application Insights');
    } catch (error) {
      this.logger.warn(
        `telemetry: could not start, the API runs without it (${safeStartupError(error)})`,
      );
    }
  }

  private observe(request: TimedRequest, reply: TimedReply): void {
    const route = request.is404 === true ? UNMATCHED_ROUTE : request.routeOptions?.url;
    if (route === undefined || route.startsWith('/health/')) return;
    this.stats.record(reply.elapsedTime, reply.statusCode);
    if (this.telemetry === undefined) return;
    try {
      this.telemetry.recordRequest({
        method: request.method,
        route,
        status: reply.statusCode,
        durationMs: reply.elapsedTime,
        correlationId: correlationId(request),
      });
    } catch (error) {
      if (this.telemetryBroken) return;
      this.telemetryBroken = true;
      this.logger.warn(`telemetry: a record could not be written (${safeStartupError(error)})`);
    }
  }

  /** Public for the tests: writes the line of the window that just ended, if any request came. */
  writeSummary(): void {
    const summary = this.stats.flush();
    if (summary === undefined) return;
    this.logger.log(
      JSON.stringify({
        metric: REQUESTS_METRIC,
        windowSeconds: REQUESTS_WINDOW_SECONDS,
        ...summary,
      }),
    );
  }
}
