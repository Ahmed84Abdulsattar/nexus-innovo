import { Module } from '@nestjs/common';
import { ClientTimingsController } from './client-timings.controller.js';
import { CLIENT_TIMINGS_SINK, LogClientTimingsSink } from './client-timings.sink.js';

/** The timing marks of the viewer, as metric lines (P2-36a, `06` section 8.5). */
@Module({
  controllers: [ClientTimingsController],
  providers: [{ provide: CLIENT_TIMINGS_SINK, useClass: LogClientTimingsSink }],
})
export class ClientTimingsModule {}
