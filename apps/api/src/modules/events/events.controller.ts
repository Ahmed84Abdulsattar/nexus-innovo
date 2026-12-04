import { Controller, Get, Header, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import { ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  assetEventListQuerySchema,
  eventListQuerySchema,
  eventPageSchema,
  PROBLEM_JSON,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { EventsService } from './events.service.js';

class EventListQueryDto extends createZodDto(eventListQuerySchema) {}
class AssetEventListQueryDto extends createZodDto(assetEventListQuerySchema) {}
class EventPageDto extends createDto(eventPageSchema) {}

const assetIdSchema = z.uuid();

/** `projectId` or `assetId` unknown, out of scope or invisible: one body for all (no oracle). */
const NOT_FOUND = {
  status: 404,
  description: "The project or asset is unknown or out of the caller's scope.",
  content: { [PROBLEM_JSON]: { schema: { $ref: '#/components/schemas/ProblemDetails' } } },
} as const;

/**
 * DATOMS Customer Events as Nexus stored them (ADR 0015; D21-04a, D21-04b; docs/10). Every handler needs
 * `events.read` (the viewer role has none, docs/08 section 3). Scope is in the queries (event-scope.ts): asset events
 * by `core.asset_project_period` at `occurred_at`, site events by their link's project; out of scope is 404.
 */
@ApiTags('events')
@Controller('events')
export class EventsController {
  constructor(@Inject(EventsService) private readonly service: EventsService) {}

  /** The caller's visible events, newest first, every category, as reported. Always time-bounded (default 7 days). */
  @RequirePermission('events.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(NOT_FOUND)
  @ZodResponse({ status: 200, description: 'Events, newest first.', type: EventPageDto })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: EventListQueryDto,
  ): Promise<EventPageDto> {
    return this.service.list(auth, {}, query);
  }
}

/** Recent events of one asset (device card, side panel): the list, limited to the asset's in-scope periods. */
@ApiTags('assets')
@Controller('assets/:assetId')
export class AssetEventsController {
  constructor(@Inject(EventsService) private readonly service: EventsService) {}

  @RequirePermission('events.read')
  @Get('events')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({
    status: 200,
    description: 'Events of the asset, newest first.',
    type: EventPageDto,
  })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('assetId') assetId: string,
    @Query() query: AssetEventListQueryDto,
  ): Promise<EventPageDto> {
    if (!assetIdSchema.safeParse(assetId).success) throw new NotFoundException('Asset not found.');
    const id = await this.service.requireAsset(auth, assetId);
    return this.service.list(auth, { assetId: id }, query);
  }
}
