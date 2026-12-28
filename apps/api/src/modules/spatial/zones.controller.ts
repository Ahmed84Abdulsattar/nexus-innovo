import { Controller, Get, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { zoneListQuerySchema, zoneListSchema } from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { ConditionalGet } from '../../common/http/conditional-get.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { ZONES_REPOSITORY, type ZonesRepository } from './zones.repository.js';

class ZoneListQueryDto extends createZodDto(zoneListQuerySchema) {}
class ZoneListDto extends createDto(zoneListSchema) {}

/**
 * The zones of one project (P2-31, docs/10 "Endpoints (phase 2, built)"). `:projectId` routes are checked by the
 * ProjectScopeGuard (404 out of scope) and again by the repository query (withProjectScope). Read only: zones come
 * from the model's rooms and areas, synced by the worker (ADR 0026, P2-51). No route draws or changes one.
 */
@ApiTags('spatial')
@Controller('projects/:projectId')
export class ZonesController {
  constructor(@Inject(ZONES_REPOSITORY) private readonly repository: ZonesRepository) {}

  /**
   * Zones with their boundaries as stored; `boundary` null = no outline. 404 when the project is not in scope, is
   * retired or does not exist, and while the feature flag `project.bim` is off. 422 for `scope=level` without
   * `levelId`, `scope=site` with one, or an unknown query key. The order is Nest's: the guards first (401, and
   * 404 for a project out of scope), then the query (422), then this handler's check of the project and its flag
   * (404). So a bad query on a project in the caller's scope whose flag is off is 422, not 404.
   */
  @RequirePermission('project.read')
  @Get('zones')
  @ApiOperation({ operationId: 'listZones', summary: 'Zones of a project with their boundaries.' })
  @ConditionalGet()
  @ZodResponse({ status: 200, description: 'Zones.', type: ZoneListDto })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
    @Query() query: ZoneListQueryDto,
  ): Promise<ZoneListDto> {
    const items = await this.repository.zones(auth.access, projectId, query);
    if (!items) throw new NotFoundException('Project not found.');
    return { items };
  }
}
