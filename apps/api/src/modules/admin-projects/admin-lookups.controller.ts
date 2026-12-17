import { Controller, Get, Header, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  adminAssetListQuerySchema,
  adminAssetPageSchema,
  adminDistrictListSchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { AdminProjectAssetsRepository } from './admin-project-assets.repository.js';

class AdminAssetListQueryDto extends createZodDto(adminAssetListQuerySchema) {}
class AdminAssetPageDto extends createDto(adminAssetPageSchema) {}
class AdminDistrictListDto extends createDto(adminDistrictListSchema) {}

/** What the admin project screens pick from: assets (also those with no project yet) and districts. */
@ApiTags('admin-projects')
@Controller('admin')
export class AdminLookupsController {
  constructor(private readonly assets: AdminProjectAssetsRepository) {}

  /**
   * Assets for the assignment screen, sorted by name. `unassigned=true` lists the assets no project has yet (the
   * assets of the linking to-do); `projectId` lists one project's assets; `ids` reads up to 100 known assets
   * again. Retired assets only with `includeRetired`.
   */
  @RequirePermission('admin.projects.manage')
  @Get('assets')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Assets.', type: AdminAssetPageDto })
  async listAssets(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: AdminAssetListQueryDto,
  ): Promise<AdminAssetPageDto> {
    const { items, next } = await this.assets.listAssets(auth.access, query);
    return { items, nextCursor: next };
  }

  /** Every district, for the project form. */
  @RequirePermission('admin.projects.manage')
  @Get('districts')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Districts.', type: AdminDistrictListDto })
  async listDistricts(): Promise<AdminDistrictListDto> {
    return { items: await this.assets.listDistricts() };
  }
}
