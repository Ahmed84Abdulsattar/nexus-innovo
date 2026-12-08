import { Module } from '@nestjs/common';
import { EventReadLimiter } from './event-read-limiter.js';
import { AssetEventsController, EventsController } from './events.controller.js';
import { EventsRepository } from './events.repository.js';
import { EventsService } from './events.service.js';
import { ReadStateRepository } from './read-state.repository.js';

/**
 * Notifications from DATOMS Customer Events (ADR 0015; D21-04a read side, D21-04b read state). Reads Nexus's
 * database only (the worker's events-sync job is the only DATOMS caller); writes only the caller's own read state.
 */
@Module({
  controllers: [EventsController, AssetEventsController],
  providers: [EventsService, EventsRepository, ReadStateRepository, EventReadLimiter],
})
export class EventsModule {}
