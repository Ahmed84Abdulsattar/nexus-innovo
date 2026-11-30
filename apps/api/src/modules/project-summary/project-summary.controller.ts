import {
  Controller,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Query,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  cursorPageQuerySchema,
  energyAssetPageSchema,
  energySummarySchema,
  equipmentSummarySchema,
  projectAssetPageSchema,
  projectAssetsQuerySchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import {
  PROJECT_SUMMARY_REPOSITORY,
  type ProjectSummaryRepository,
} from './project-summary.repository.js';

class ProjectAssetsQueryDto extends createZodDto(projectAssetsQuerySchema) {}
class EnergyAssetsQueryDto extends createZodDto(cursorPageQuerySchema) {}
class ProjectAssetPageDto extends createDto(projectAssetPageSchema) {}
class EnergyAssetPageDto extends createDto(energyAssetPageSchema) {}
class EquipmentSummaryDto extends createDto(equipmentSummarySchema) {}
class EnergySummaryDto extends createDto(energySummarySchema) {}

const cursorSchema = z.object({ i: z.uuid() });

/** Opaque cursor: only the id of the last item. The sort key (name) is looked up in the scoped query. */
export function encodeAssetCursor(id: string): string {
  return Buffer.from(JSON.stringify({ i: id })).toString('base64url');
}

export function decodeAssetCursor(cursor: string): string {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString())).i;
  } catch {
    throw new UnprocessableEntityException('Invalid cursor.');
  }
}

/**
 * Live state of one project for the project page (docs/10). `:projectId` routes are checked by the
 * ProjectScopeGuard (404 out of scope) and again by every repository query (withProjectScope).
 */
@ApiTags('projects')
@Controller('projects/:projectId')
export class ProjectSummaryController {
  constructor(
    @Inject(PROJECT_SUMMARY_REPOSITORY) private readonly repository: ProjectSummaryRepository,
  ) {}

  /** Box 2: physical equipment (not energy) by type and DATOMS status, with freshness counts. */
  @RequirePermission('project.read')
  @Get('equipment/summary')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Equipment box.', type: EquipmentSummaryDto })
  async equipment(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
  ): Promise<EquipmentSummaryDto> {
    const result = await this.repository.equipmentSummary(auth.access, projectId);
    if (!result) throw new NotFoundException('Project not found.');
    return result;
  }

  /** Box 3: energy equipment by status, energy-category values as reported, site-level records (capped). */
  @RequirePermission('project.read')
  @Get('energy/summary')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Energy box.', type: EnergySummaryDto })
  async energy(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
  ): Promise<EnergySummaryDto> {
    const result = await this.repository.energySummary(auth.access, projectId);
    if (!result) throw new NotFoundException('Project not found.');
    return result;
  }

  /** Every energy asset of the project with its energy values, paged (the summary is capped). */
  @RequirePermission('asset.read')
  @Get('energy/assets')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Energy assets.', type: EnergyAssetPageDto })
  async energyAssets(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
    @Query() query: EnergyAssetsQueryDto,
  ): Promise<EnergyAssetPageDto> {
    const afterId = query.cursor ? decodeAssetCursor(query.cursor) : null;
    const result = await this.repository.energyAssets(auth.access, projectId, query.limit, afterId);
    if (!result) throw new NotFoundException('Project not found.');
    return {
      items: result.items,
      nextCursor: result.nextId ? encodeAssetCursor(result.nextId) : null,
    };
  }

  /** Equipment of the project with live status, last packet time and location (no latest values). */
  @RequirePermission('asset.read')
  @Get('assets')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Assets of the project.', type: ProjectAssetPageDto })
  async assets(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
    @Query() query: ProjectAssetsQueryDto,
  ): Promise<ProjectAssetPageDto> {
    const afterId = query.cursor ? decodeAssetCursor(query.cursor) : null;
    const result = await this.repository.assets(
      auth.access,
      projectId,
      { type: query.type, category: query.category, status: query.status, q: query.q },
      query.limit,
      afterId,
    );
    if (!result) throw new NotFoundException('Project not found.');
    return {
      items: result.items,
      nextCursor: result.nextId ? encodeAssetCursor(result.nextId) : null,
    };
  }
}
