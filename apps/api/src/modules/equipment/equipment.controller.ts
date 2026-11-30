import { Controller, Get, Header, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { equipmentPageSchema, equipmentQuerySchema } from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import {
  decodeAssetCursor,
  encodeAssetCursor,
} from '../project-summary/project-summary.controller.js';
import { EQUIPMENT_REPOSITORY, type EquipmentRepository } from './equipment.repository.js';

class EquipmentQueryDto extends createZodDto(equipmentQuerySchema) {}
class EquipmentPageDto extends createDto(equipmentPageSchema) {}

/**
 * The equipment table of one project (S6-01, docs/10). `:projectId` routes are checked by the
 * ProjectScopeGuard (404 out of scope) and again by every repository query (withProjectScope).
 */
@ApiTags('equipment')
@Controller('projects/:projectId/equipment')
export class EquipmentController {
  constructor(@Inject(EQUIPMENT_REPOSITORY) private readonly repository: EquipmentRepository) {}

  /** Physical equipment of the project with nameplate and DATOMS status; no live values (device card). */
  @RequirePermission('asset.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Equipment of the project.', type: EquipmentPageDto })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
    @Query() query: EquipmentQueryDto,
  ): Promise<EquipmentPageDto> {
    const afterId = query.cursor ? decodeAssetCursor(query.cursor) : null;
    const result = await this.repository.list(
      auth.access,
      projectId,
      {
        type: query.type,
        category: query.category,
        status: query.status,
        q: query.q,
        sort: query.sort,
      },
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
