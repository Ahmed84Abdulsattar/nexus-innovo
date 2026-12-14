import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  assetEventListQuerySchema,
  eventListQuerySchema,
  eventPageSchema,
  markEventsReadBodySchema,
  markEventsReadResponseSchema,
  PROBLEM_JSON,
  unreadCountQuerySchema,
  unreadCountSchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { EventReadLimiter } from './event-read-limiter.js';
import { EventsService } from './events.service.js';

class EventListQueryDto extends createZodDto(eventListQuerySchema) {}
class AssetEventListQueryDto extends createZodDto(assetEventListQuerySchema) {}
class EventPageDto extends createDto(eventPageSchema) {}
class UnreadCountQueryDto extends createZodDto(unreadCountQuerySchema) {}
class UnreadCountDto extends createDto(unreadCountSchema) {}
class MarkEventsReadBodyDto extends createZodDto(markEventsReadBodySchema) {}
class MarkEventsReadResponseDto extends createDto(markEventsReadResponseSchema) {}

const assetIdSchema = z.uuid();

/**
 * The reads answer 429 above 4 concurrent reads per user, `POST /events/read` above 2 concurrent writes per user, and
 * every one 503 at the statement timeout, all with Retry-After (L5, re-check Low-2 and Nit-1; event-read-limiter.ts).
 */
const PROBLEM = {
  [PROBLEM_JSON]: { schema: { $ref: '#/components/schemas/ProblemDetails' } },
} as const;
const TOO_MANY = {
  status: 429,
  description: 'The caller already has 4 event reads running (per API replica); see Retry-After.',
  content: PROBLEM,
} as const;
const TOO_MANY_WRITES = {
  status: 429,
  description:
    'The caller already has 2 of these requests running (per API replica); see Retry-After.',
  content: PROBLEM,
} as const;
const BUSY = {
  status: 503,
  description: 'The database cancelled the statement at the statement timeout; see Retry-After.',
  content: PROBLEM,
} as const;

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
  constructor(
    @Inject(EventsService) private readonly service: EventsService,
    @Inject(EventReadLimiter) private readonly limiter: EventReadLimiter,
  ) {}

  /** The caller's visible events, newest first, every category, as reported. Always time-bounded (default 7 days). */
  @RequirePermission('events.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(NOT_FOUND)
  @ApiResponse(TOO_MANY)
  @ApiResponse(BUSY)
  @ZodResponse({ status: 200, description: 'Events, newest first.', type: EventPageDto })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: EventListQueryDto,
  ): Promise<EventPageDto> {
    return this.limiter.run(auth.userId, () => this.service.list(auth, {}, query));
  }

  /**
   * The bell: unread visible events of the `events.bell_categories` within `events.unread_window_days`, capped at 100,
   * with the window it counted (`windowDays`, Q113).
   */
  @RequirePermission('events.read')
  @Get('unread-count')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(NOT_FOUND)
  @ApiResponse(TOO_MANY)
  @ApiResponse(BUSY)
  @ZodResponse({ status: 200, description: 'Unread count.', type: UnreadCountDto })
  async unreadCount(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: UnreadCountQueryDto,
  ): Promise<UnreadCountDto> {
    return this.limiter.run(auth.userId, () => this.service.unreadCount(auth, query.projectId));
  }

  /** Marks events read one by one (`items`) or moves the caller's marker (`all`). Invisible events are ignored. */
  @RequirePermission('events.read')
  @Post('read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiResponse(NOT_FOUND)
  @ApiResponse(TOO_MANY_WRITES)
  @ApiResponse(BUSY)
  @ZodResponse({ status: 200, description: 'Read state updated.', type: MarkEventsReadResponseDto })
  async markRead(
    @CurrentAuth() auth: CurrentAuthValue,
    @Body() body: MarkEventsReadBodyDto,
  ): Promise<MarkEventsReadResponseDto> {
    return this.limiter.write(auth.userId, () => this.service.markRead(auth, body));
  }
}

/** Recent events of one asset (device card, side panel): the list, limited to the asset's in-scope periods. */
@ApiTags('assets')
@Controller('assets/:assetId')
export class AssetEventsController {
  constructor(
    @Inject(EventsService) private readonly service: EventsService,
    @Inject(EventReadLimiter) private readonly limiter: EventReadLimiter,
  ) {}

  @RequirePermission('events.read')
  @Get('events')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(TOO_MANY)
  @ApiResponse(BUSY)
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
    return this.limiter.run(auth.userId, async () => {
      const id = await this.service.requireAsset(auth, assetId);
      return this.service.list(auth, { assetId: id }, query);
    });
  }
}
