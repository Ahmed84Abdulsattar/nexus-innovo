import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  adminSourceSiteListQuerySchema,
  adminSourceSitePageSchema,
  adminSourceSiteParamsSchema,
  adminSourceSiteRetireSchema,
  adminSourceSiteSchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { CurrentAudit, type AuditContext } from '../../common/audit/audit-context.js';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { ApiConflictCodes } from '../../openapi/problem-responses.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { AdminSourceSitesRepository } from './admin-source-sites.repository.js';

class AdminSourceSiteListQueryDto extends createZodDto(adminSourceSiteListQuerySchema) {}
class AdminSourceSitePageDto extends createDto(adminSourceSitePageSchema) {}
class AdminSourceSiteParamsDto extends createZodDto(adminSourceSiteParamsSchema) {}
class AdminSourceSiteRetireDto extends createZodDto(adminSourceSiteRetireSchema) {}
class AdminSourceSiteDto extends createDto(adminSourceSiteSchema) {}

const NEEDS_ALL_PROJECTS = 'Needs a role with all projects.';

/**
 * The source's site list (D21-06g, ADR 0012 amendment, docs/10): every site as the source last listed it
 * (`core.source_site`), with its link and asset count. Needs `admin.integrations` and a role with all projects: site
 * ids, names, positions and the project each one is linked to are global admin information (docs/08 section 4).
 * Nexus's database only; it never calls the source. One write: retire a site that the source no longer lists (D21-06j).
 */
@ApiTags('admin-source-sites')
@Controller('admin/source-sites')
export class AdminSourceSitesController {
  constructor(private readonly sites: AdminSourceSitesRepository) {}

  @RequirePermission('admin.integrations')
  @ApiOperation({
    summary: 'List the source sites (DATOMS List Sites)',
    description:
      'Every site as the source last listed it, sorted by name (sites without a name last), then id. Filters: status (active, missing, retired, all; default active; missing = the active sites with retirable true, none while no complete site list is known), linked (true, false), q (name or site id). Each field the source did not give is null. assetCount counts physical, non-retired assets that report the site. retirable is true when the site can be retired by hand now (POST /admin/source-sites/{id}/retire). 403 "Needs a role with all projects." for a role that does not cover all projects.',
  })
  @Get()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Source sites.', type: AdminSourceSitePageDto })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: AdminSourceSiteListQueryDto,
  ): Promise<AdminSourceSitePageDto> {
    if (!auth.access.allProjects) throw new ForbiddenException(NEEDS_ALL_PROJECTS);
    const { items, next } = await this.sites.list(auth.access, query);
    return { items, nextCursor: next };
  }

  @RequirePermission('admin.integrations')
  @ApiOperation({
    summary: 'Retire a source site that the source no longer lists',
    description:
      'For a site the catalogue sync cannot retire by itself (the warning site_retire_blocked), for example because the source replaced its id. Only for a site that was missing from the last complete site lists (catalogue.retire_after_misses of them, the newest read in the last 24 hours); otherwise 409 source_site_not_missing. The record and its link in force are marked retired; nothing is deleted. The project is not changed: the catalogue sync retires it later by its usual rule (docs/07 section 6). If the source lists the site again, the next sync brings the record back, and the link too, but only while its project has not retired. A project that has already retired never comes back by itself: for that an admin unlinks the site, restores the project and links the site again. Clearing one stuck site can let the next sync retire other missing sites by itself, and their projects can follow after 24 hours. expectedProjectId (optional) is the project of the link the caller was shown, null for none: when the link in force is another one by now (a retired link that still holds the site id counts), the answer is 409 source_site_project_changed and nothing is changed. Retiring a retired site changes nothing.',
  })
  @Post(':id/retire')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The site after the change.', type: AdminSourceSiteDto })
  @ApiConflictCodes(
    ['source_site_not_missing', 'source_site_project_changed'],
    'The source still lists the site, it is not missing for long enough, or no complete site list was read in the last 24 hours; or the site is no longer linked as `expectedProjectId` says. Nothing was changed.',
  )
  async retire(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: AdminSourceSiteParamsDto,
    @Body() body: AdminSourceSiteRetireDto,
  ): Promise<AdminSourceSiteDto> {
    if (!auth.access.allProjects) throw new ForbiddenException(NEEDS_ALL_PROJECTS);
    return this.sites.retire(auth.access, params.id, body, audit);
  }
}
