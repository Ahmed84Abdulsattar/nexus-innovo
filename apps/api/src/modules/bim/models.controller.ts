import { Controller, Get, Inject, NotFoundException, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { modelListSchema } from '@nexus/shared';
import { ZodResponse } from 'nestjs-zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { ConditionalGet } from '../../common/http/conditional-get.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { MODELS_REPOSITORY, type ModelsRepository } from './models.repository.js';

class ModelListDto extends createDto(modelListSchema) {}

/**
 * The models of one project, for the model panel (P2-09, docs/10 "Site layout"; ADR 0025). `:projectId` routes are
 * checked by the ProjectScopeGuard (404 out of scope) and again by every repository query (withProjectScope).
 * Read only: the worker makes the models and their versions (ADR 0026). `POST …/models/{modelId}/access`, the
 * viewer token, is P2-38 and is not here.
 */
@ApiTags('bim')
@Controller('projects/:projectId')
export class ModelsController {
  constructor(@Inject(MODELS_REPOSITORY) private readonly repository: ModelsRepository) {}

  /**
   * Only models with a current version. 404 when the project is not in scope, is retired or does not exist, and
   * while the feature flag `project.bim` is off.
   */
  @RequirePermission('project.read')
  @Get('models')
  @ApiOperation({
    operationId: 'listModels',
    summary: 'The models of a project that have a current version.',
  })
  @ConditionalGet()
  @ZodResponse({
    status: 200,
    description: 'Models with their current version.',
    type: ModelListDto,
  })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
  ): Promise<ModelListDto> {
    const items = await this.repository.models(auth.access, projectId);
    if (!items) throw new NotFoundException('Project not found.');
    return { items };
  }
}
