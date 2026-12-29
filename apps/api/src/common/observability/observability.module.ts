import { Module } from '@nestjs/common';
import { RequestTimingService, TELEMETRY_STARTER } from './request-timing.service.js';
import { startAzureMonitor } from './telemetry.js';

/** Request times as a log line a minute, and Application Insights when it is configured (Q292). */
@Module({
  providers: [{ provide: TELEMETRY_STARTER, useValue: startAzureMonitor }, RequestTimingService],
})
export class ObservabilityModule {}
