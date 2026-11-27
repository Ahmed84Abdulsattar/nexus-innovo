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
  energySummarySchema,
  equipmentSummarySchema,
  hasNoControlCharacters,
  projectAssetPageSchema,
  projectAssetsQuerySchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import {
  type AssetKeyset,
  PROJECT_SUMMARY_REPOSITORY,
  type ProjectSummaryRepository,
} from './project-summary.repository.js';

class ProjectAssetsQueryDto extends createZodDto(projectAssetsQuerySchema) {}
class ProjectAssetPageDto extends createDto(projectAssetPageSchema) {}
class EquipmentSummaryDto extends createDto(equipmentSummarySchema) {}
class EnergySummaryDto extends createDto(energySummarySchema) {}

const cursorSchema = z.object({ n: z.string().max(500), i: z.uuid() });

export function encodeAssetCursor(keyset: AssetKeyset): string {
  return Buffer.from(JSON.stringify({ n: keyset.name, i: keyset.id })).toString('base64url');
}

export function decodeAssetCursor(cursor: string): AssetKeyset {
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    if (hasNoControlCharacters(parsed.n)) return { name: parsed.n, id: parsed.i };
  } catch {
    // falls through
  }
  throw new UnprocessableEntityException('Invalid cursor.');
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

  /** Box 3: energy equipment by status, energy-category values as reported, site-level records. */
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
    const after = query.cursor ? decodeAssetCursor(query.cursor) : null;
    const result = await this.repository.assets(
      auth.access,
      projectId,
      { type: query.type, category: query.category, status: query.status, q: query.q },
      query.limit,
      after,
    );
    if (!result) throw new NotFoundException('Project not found.');
    return {
      items: result.items,
      nextCursor: result.next ? encodeAssetCursor(result.next) : null,
    };
  }
}
