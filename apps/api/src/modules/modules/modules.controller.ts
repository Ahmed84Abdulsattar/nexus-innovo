import { Controller, Get, Header, NotFoundException, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { projectModulesSchema, projectOverviewSchema } from '@nexus/shared';
import { ZodResponse } from 'nestjs-zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { ModulesService } from './modules.service.js';

class ProjectModulesDto extends createDto(projectModulesSchema) {}
class ProjectOverviewDto extends createDto(projectOverviewSchema) {}

/**
 * Phase 2 `modules` (05 section 7.1, openapi-phase2.yaml tag `modules`). `:projectId` routes are checked by the
 * ProjectScopeGuard (404 out of scope) and again by every repository query (withProjectScope). Read only.
 */
@ApiTags('modules')
@Controller('projects/:projectId')
export class ModulesController {
  constructor(private readonly service: ModulesService) {}

  /**
   * The tab list of the project page: one entry per module and source that is connected (a row that is not
   * retired), whose feature flag is on and whose permission the caller holds. A module that is not listed has no
   * tab and no box.
   */
  @RequirePermission('project.read')
  @Get('modules')
  @ApiOperation({
    operationId: 'listProjectModules',
    summary: 'The modules connected to a project, with source name and freshness.',
  })
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The modules, in tab order.', type: ProjectModulesDto })
  async modules(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
  ): Promise<ProjectModulesDto> {
    const result = await this.service.modules(auth.access, projectId);
    if (!result) throw new NotFoundException('Project not found.');
    return result;
  }

  /** One request for the panel under the map: the header, the modules and one small summary per listed module. */
  @RequirePermission('project.read')
  @Get('overview')
  @ApiOperation({
    operationId: 'getProjectOverview',
    summary: 'One request for the panel under the map and the Overview tab.',
  })
  @Header('Cache-Control', 'no-store')
  @ZodResponse({
    status: 200,
    description: 'Header, modules and summaries.',
    type: ProjectOverviewDto,
  })
  async overview(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
  ): Promise<ProjectOverviewDto> {
    const result = await this.service.overview(auth.access, projectId);
    if (!result) throw new NotFoundException('Project not found.');
    return result;
  }
}
