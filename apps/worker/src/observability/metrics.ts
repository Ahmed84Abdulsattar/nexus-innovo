import { Injectable, Logger } from '@nestjs/common';

/**
 * A counter with attributes. The worker never imports an APM SDK in jobs: it calls this, and the
 * implementation decides. It writes a structured log line, which is what the alert rules read in Log
 * Analytics (infra/modules/alerts.bicep): the worker sends no telemetry to Application Insights (Q292).
 */
export abstract class Metrics {
  abstract increment(name: string, attributes?: Record<string, string | number>): void;
}

@Injectable()
export class LoggingMetrics extends Metrics {
  private readonly logger = new Logger('Metrics');

  increment(name: string, attributes: Record<string, string | number> = {}): void {
    this.logger.log(JSON.stringify({ metric: name, value: 1, ...attributes }));
  }
}
