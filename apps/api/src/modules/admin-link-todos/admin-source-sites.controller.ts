import { Controller, ForbiddenException, Get, Header, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { adminSourceSiteListQuerySchema, adminSourceSitePageSchema } from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { AdminSourceSitesRepository } from './admin-source-sites.repository.js';

class AdminSourceSiteListQueryDto extends createZodDto(adminSourceSiteListQuerySchema) {}
class AdminSourceSitePageDto extends createDto(adminSourceSitePageSchema) {}

const NEEDS_ALL_PROJECTS = 'Needs a role with all projects.';

/**
 * The source's site list (D21-06g, ADR 0012 amendment, docs/10): every site as the source last listed it
 * (`core.source_site`), with its link and asset count. Needs `admin.integrations` and a role with all projects: site
 * ids, names, positions and the project each one is linked to are global admin information (docs/08 section 4).
 * Read from Nexus's database only; it never calls the source.
 */
@ApiTags('admin-source-sites')
@Controller('admin/source-sites')
export class AdminSourceSitesController {
  constructor(private readonly sites: AdminSourceSitesRepository) {}

  @RequirePermission('admin.integrations')
  @ApiOperation({
    summary: 'List the source sites (DATOMS List Sites)',
    description:
      'Every site as the source last listed it, sorted by name (sites without a name last), then id. Filters: status (active, retired, all; default active), linked (true, false), q (name or site id). Each field the source did not give is null. assetCount counts physical, non-retired assets that report the site. 403 "Needs a role with all projects." for a role that does not cover all projects.',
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
}
