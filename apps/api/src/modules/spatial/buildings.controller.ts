import { Controller, Get, Inject, NotFoundException, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { buildingListSchema } from '@nexus/shared';
import { ZodResponse } from 'nestjs-zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { ConditionalGet } from '../../common/http/conditional-get.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { BUILDINGS_REPOSITORY, type BuildingsRepository } from './buildings.repository.js';

class BuildingListDto extends createDto(buildingListSchema) {}

/**
 * The site layout of one project (P2-09, docs/10 "Site layout"). `:projectId` routes are checked by the
 * ProjectScopeGuard (404 out of scope) and again by every repository query (withProjectScope). Read only: the
 * worker fills the buildings and levels from the Autodesk model (ADR 0026).
 */
@ApiTags('spatial')
@Controller('projects/:projectId')
export class BuildingsController {
  constructor(@Inject(BUILDINGS_REPOSITORY) private readonly repository: BuildingsRepository) {}

  /**
   * Buildings with their live levels. Each level carries its 2D plan, or why it has none. 404 when the project
   * is not in scope, is retired or does not exist, and while the feature flag `project.bim` is off.
   */
  @RequirePermission('project.read')
  @Get('buildings')
  @ApiOperation({
    operationId: 'listBuildings',
    summary: 'Buildings of a project with their levels, their shape and their floor slices.',
  })
  @ConditionalGet()
  @ZodResponse({ status: 200, description: 'Buildings with levels.', type: BuildingListDto })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
  ): Promise<BuildingListDto> {
    const items = await this.repository.buildings(auth.access, projectId);
    if (!items) throw new NotFoundException('Project not found.');
    return { items };
  }
}
