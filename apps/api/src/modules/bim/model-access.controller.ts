import { Controller, Header, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { modelAccessSchema } from '@nexus/shared';
import { ZodResponse } from 'nestjs-zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { ModelAccessService } from './model-access.service.js';

/**
 * The whole contract answer (`openapi-phase2.yaml`): the live `aps_viewable` form and the `arcgis_scene_layer`
 * form, which is not built (ADR 0026) and is never answered. Both are here so that the answer keeps one shape.
 */
class ModelAccessDto extends createDto(modelAccessSchema) {}

/**
 * `POST /v1/projects/{projectId}/models/{modelId}/access` (P2-38, docs/10 "Site layout"; ADR 0025).
 *
 * THIS ROUTE RETURNS A CREDENTIAL. So:
 * - `Cache-Control: no-store` on the answer, and on every error (ProblemJsonFilter sets it);
 * - NEVER `@ConditionalGet`: no ETag, no 304, nothing a browser or a proxy may keep or compare;
 * - the token is never logged and never in an address (it is only in the body of the 200).
 *
 * `:projectId` is checked by the ProjectScopeGuard (404 out of scope) and again by the repository's query
 * (withProjectScope). A POST because each call may make a token; it changes nothing in Nexus.
 */
@ApiTags('bim')
@Controller('projects/:projectId')
export class ModelAccessController {
  constructor(@Inject(ModelAccessService) private readonly service: ModelAccessService) {}

  @RequirePermission('project.read')
  @Post('models/:modelId/access')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'createModelAccess',
    summary: "Short-lived access to a model's current version, for the Autodesk viewer.",
  })
  @ZodResponse({ status: 200, description: 'Access for the wrapper.', type: ModelAccessDto })
  async access(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
    @Param('modelId') modelId: string,
  ): Promise<ModelAccessDto> {
    return this.service.access(auth, projectId, modelId);
  }
}
