import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  adminProjectAssetIdsSchema,
  adminProjectAssetsAssignSchema,
  adminProjectAssetsResultSchema,
  adminProjectCreateSchema,
  adminProjectListQuerySchema,
  adminProjectPageSchema,
  adminProjectParamsSchema,
  adminProjectSchema,
  adminProjectSourceCreateSchema,
  adminProjectSourceParamsSchema,
  adminProjectSourceSchema,
  adminProjectSourcesSchema,
  adminProjectSourceUnlinkSchema,
  adminProjectSourceUpdateSchema,
  adminProjectUpdateSchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { CurrentAudit, type AuditContext } from '../../common/audit/audit-context.js';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { ApiConflictCodes, ApiUnprocessableCodes } from '../../openapi/problem-responses.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { AdminProjectAssetsRepository } from './admin-project-assets.repository.js';
import { AdminProjectSourcesRepository } from './admin-project-sources.repository.js';
import { AdminProjectsRepository } from './admin-projects.repository.js';

class AdminProjectListQueryDto extends createZodDto(adminProjectListQuerySchema) {}
class AdminProjectParamsDto extends createZodDto(adminProjectParamsSchema) {}
class AdminProjectSourceParamsDto extends createZodDto(adminProjectSourceParamsSchema) {}
class AdminProjectCreateDto extends createZodDto(adminProjectCreateSchema) {}
class AdminProjectUpdateDto extends createZodDto(adminProjectUpdateSchema) {}
class AdminSourceCreateDto extends createZodDto(adminProjectSourceCreateSchema) {}
class AdminSourceUpdateDto extends createZodDto(adminProjectSourceUpdateSchema) {}
class AdminSourceUnlinkDto extends createZodDto(adminProjectSourceUnlinkSchema) {}
class AdminAssetIdsDto extends createZodDto(adminProjectAssetIdsSchema) {}
class AdminAssetsAssignDto extends createZodDto(adminProjectAssetsAssignSchema) {}
class AdminProjectPageDto extends createDto(adminProjectPageSchema) {}
class AdminProjectDto extends createDto(adminProjectSchema) {}
class AdminSourceDto extends createDto(adminProjectSourceSchema) {}
class AdminSourcesDto extends createDto(adminProjectSourcesSchema) {}
class AdminAssetsResultDto extends createDto(adminProjectAssetsResultSchema) {}

/**
 * Admin projects (S3-09, R-63, ADR 0012): create, edit and retire projects, link source site ids to them and
 * assign assets. Everything needs `admin.projects.manage` (the admin role) and is audited in the same
 * transaction as the change (`admin.project_changed`). Nothing is deleted. Routes with `:projectId` pass the
 * global ProjectScopeGuard, so a project outside the caller's scope is a 404.
 */
@ApiTags('admin-projects')
@Controller('admin/projects')
export class AdminProjectsController {
  constructor(
    private readonly projects: AdminProjectsRepository,
    private readonly sources: AdminProjectSourcesRepository,
    private readonly assets: AdminProjectAssetsRepository,
  ) {}

  /** Projects, sorted by name. Filters: `q` (name or code), `state`, `status` (active, retired, all), `awaitingSource`. */
  @RequirePermission('admin.projects.manage')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Projects.', type: AdminProjectPageDto })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: AdminProjectListQueryDto,
  ): Promise<AdminProjectPageDto> {
    const { items, next } = await this.projects.list(auth.access, query);
    return { items, nextCursor: next };
  }

  /** Create a project (all-projects admin only, else 403). 409 on a duplicate name or code; 422 for an unknown district or time zone, or bad fields. */
  @RequirePermission('admin.projects.manage')
  @Post()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 201, description: 'The new project.', type: AdminProjectDto })
  @ApiConflictCodes(['project_name_taken', 'project_code_taken'], 'Duplicate name or code.')
  @ApiUnprocessableCodes(
    ['unknown_district', 'unknown_time_zone'],
    'Unknown district or time zone.',
  )
  async create(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Body() body: AdminProjectCreateDto,
  ): Promise<AdminProjectDto> {
    // Names and codes are global: the duplicate check would show a scoped admin projects outside the scope.
    if (!auth.access.allProjects) throw new ForbiddenException('Needs a role with all projects.');
    return this.projects.create(body, audit);
  }

  /** One project with its boundary and all its links, retired ones included. 404 when unknown or out of scope. */
  @RequirePermission('admin.projects.manage')
  @Get(':projectId')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The project.', type: AdminProjectDto })
  async get(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param() params: AdminProjectParamsDto,
  ): Promise<AdminProjectDto> {
    const project = await this.projects.find(auth.access, params.projectId);
    if (!project) throw new NotFoundException('Project not found.');
    return project;
  }

  /**
   * Edit fields, or retire / restore with `{ retired }` on its own. 404 unknown; 409 for a retired project, a
   * duplicate name or code, or a retire that the worker owns (`project_has_created_link`, also on a restore); 422 for
   * bad fields; 403 "Needs a role with all projects." when a caller without all projects changes the name or the
   * code, or restores a project (L7).
   */
  @RequirePermission('admin.projects.manage')
  @Patch(':projectId')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The project after the change.', type: AdminProjectDto })
  @ApiConflictCodes(
    ['project_retired', 'project_name_taken', 'project_code_taken', 'project_has_created_link'],
    'Retired project, duplicate name or code, or a retire the worker owns.',
  )
  @ApiUnprocessableCodes(
    ['unknown_district', 'unknown_time_zone'],
    'Unknown district or time zone.',
  )
  async update(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: AdminProjectParamsDto,
    @Body() body: AdminProjectUpdateDto,
  ): Promise<AdminProjectDto> {
    const caller = { allProjects: auth.access.allProjects };
    if (body.retired !== undefined) {
      return this.projects.setRetired(params.projectId, body.retired, audit, caller);
    }
    return this.projects.update(params.projectId, body, audit, caller);
  }

  /** Every link of the project, newest first, with unlinked history. */
  @RequirePermission('admin.projects.manage')
  @Get(':projectId/sources')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The links of the project.', type: AdminSourcesDto })
  async listSources(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param() params: AdminProjectParamsDto,
  ): Promise<AdminSourcesDto> {
    const items = await this.sources.list(auth.access, params.projectId);
    if (!items) throw new NotFoundException('Project not found.');
    return { items };
  }

  /**
   * Link a source site id to the project (all-projects admin only, else 404), also before the source reports it. Resolves the site's linking to-do
   * item. 409 for a retired project, an id already linked (to any project) or a second feeding link; 422 for an
   * unknown or disabled source system, or a source of models that has no sites (Q723).
   */
  @RequirePermission('admin.projects.manage')
  @Post(':projectId/sources')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 201, description: 'The new link.', type: AdminSourceDto })
  @ApiConflictCodes(
    ['project_retired', 'source_already_linked', 'source_feed_taken'],
    'Retired project, an id already linked, or a second feeding link.',
  )
  @ApiUnprocessableCodes(
    ['source_system_unavailable', 'source_system_not_linkable'],
    'Unknown or disabled source system, or a source of models that has no sites.',
  )
  async link(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: AdminProjectParamsDto,
    @Body() body: AdminSourceCreateDto,
  ): Promise<AdminSourceDto> {
    // A source id is global: the "already linked" answer would reveal projects outside the scope.
    if (!auth.access.allProjects) throw new NotFoundException('Project not found.');
    return this.sources.link(params.projectId, body, auth.userId, audit);
  }

  /** Switch `feedsFields` of a link. 404 unknown link; 409 for an unlinked link or a second feeding link. */
  @RequirePermission('admin.projects.manage')
  @Patch(':projectId/sources/:linkId')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The link after the change.', type: AdminSourceDto })
  @ApiConflictCodes(
    ['source_link_unlinked', 'source_feed_taken'],
    'An unlinked link, or a second feeding link.',
  )
  async updateSource(
    @CurrentAudit() audit: AuditContext,
    @Param() params: AdminProjectSourceParamsDto,
    @Body() body: AdminSourceUpdateDto,
  ): Promise<AdminSourceDto> {
    return this.sources.update(params.projectId, params.linkId, body, audit);
  }

  /** Unlink (the row stays as history). The site's linking to-do item reopens. 404 unknown link; 409 when already unlinked. */
  @RequirePermission('admin.projects.manage')
  @Post(':projectId/sources/:linkId/unlink')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The unlinked link.', type: AdminSourceDto })
  @ApiConflictCodes(['source_link_unlinked'], 'The link is already unlinked.')
  async unlink(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: AdminProjectSourceParamsDto,
    @Body() body: AdminSourceUnlinkDto,
  ): Promise<AdminSourceDto> {
    return this.sources.unlink(params.projectId, params.linkId, body, auth.userId, audit);
  }

  /**
   * Assign assets to the project (all or nothing). Clears their building, level and zone. 404 when an asset id
   * is unknown; 409 for a retired project or asset, or when an asset is no longer in the project that
   * `expectedProjects` says.
   */
  @RequirePermission('admin.projects.manage')
  @Post(':projectId/assets')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Which assets changed.', type: AdminAssetsResultDto })
  @ApiConflictCodes(
    ['project_retired', 'asset_retired', 'asset_project_changed'],
    'A retired project or asset, or an asset is no longer in the project `expectedProjects` says. Nothing was changed.',
  )
  async assignAssets(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: AdminProjectParamsDto,
    @Body() body: AdminAssetsAssignDto,
  ): Promise<AdminAssetsResultDto> {
    return this.assets.assign(auth.access, params.projectId, body, auth.userId, audit);
  }

  /** Take assets out of the project (their project becomes null; nothing is deleted). */
  @RequirePermission('admin.projects.manage')
  @Post(':projectId/assets/remove')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Which assets changed.', type: AdminAssetsResultDto })
  @ApiConflictCodes([], 'Only when the data was busy.')
  async unassignAssets(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: AdminProjectParamsDto,
    @Body() body: AdminAssetIdsDto,
  ): Promise<AdminAssetsResultDto> {
    return this.assets.unassign(auth.access, params.projectId, body.assetIds, audit);
  }
}
