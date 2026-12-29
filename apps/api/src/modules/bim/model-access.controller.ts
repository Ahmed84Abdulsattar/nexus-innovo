import { Controller, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  MODEL_ACCESS_MAX_PER_USER_PER_MINUTE,
  modelAccessSchema,
  type modelAccessApsSchema,
} from '@nexus/shared';
import { ZodResponse } from 'nestjs-zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { NoCompression } from '../../common/http/compression.js';
import { createDto } from '../../common/http/dto.js';
import { EmptyBodyAccepted } from '../../common/http/empty-body.js';
import { PerUserLimit } from '../../common/rate-limit/per-user-limit.js';
import {
  ApiServiceUnavailableCodes,
  ApiTooManyRequestsCodes,
} from '../../openapi/problem-responses.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { ModelAccessService } from './model-access.service.js';

/**
 * The whole contract answer (`openapi-phase2.yaml`): the live `aps_viewable` form and the `arcgis_scene_layer`
 * form, which is not built (ADR 0026) and is never answered. Both are here so that the answer keeps one shape.
 *
 * A class cannot extend a union type, so the class is typed as the form that is answered (`aps_viewable`).
 * The schema that checks the answer and that is written to the OpenAPI document is still the whole union.
 */
class ModelAccessDto extends (createDto(modelAccessSchema) as unknown as ReturnType<
  typeof createDto<typeof modelAccessApsSchema>
>) {}

/**
 * `POST /v1/projects/{projectId}/models/{modelId}/access` (P2-38, docs/10 "Site layout"; ADR 0025).
 *
 * THIS ROUTE RETURNS A CREDENTIAL. So:
 * - `@NoCompression()`: `Cache-Control: no-store` on the answer and on every error (ProblemJsonFilter sets it
 *   there), and no answer of the route is ever compressed, whatever the request accepts (docs/10 "Compression");
 * - NEVER `@ConditionalGet`: no ETag, no 304, nothing a browser or a proxy may keep or compare;
 * - the token is never logged and never in an address (it is only in the body of the 200).
 *
 * The per-user limit (30 a minute over all models) is counted by the PerUserLimitGuard for every signed-in call,
 * before the permission and the scope checks. `:projectId` is then checked by the ProjectScopeGuard (404 out of scope) and again by the repository's query
 * (withProjectScope). A POST because each call may make a token; it changes nothing in Nexus.
 */
@ApiTags('bim')
@Controller('projects/:projectId')
export class ModelAccessController {
  constructor(@Inject(ModelAccessService) private readonly service: ModelAccessService) {}

  @RequirePermission('project.read')
  // Counted for every signed-in call, before the permission and the scope checks: a call that ends as a 403, a
  // 404 (also a project out of scope) or a 503 counts too.
  @PerUserLimit({
    name: 'model-access',
    maxPerMinute: MODEL_ACCESS_MAX_PER_USER_PER_MINUTE,
    code: 'model_access_rate_limited',
    message: 'Too many model access calls. Try again later.',
  })
  @Post('models/:modelId/access')
  // The route reads no body. A client that names a JSON body and sends none is answered like any other.
  @EmptyBodyAccepted()
  @HttpCode(200)
  @NoCompression()
  @ApiOperation({
    operationId: 'createModelAccess',
    summary: "Short-lived access to a model's current version, for the Autodesk viewer.",
  })
  @ZodResponse({ status: 200, description: 'Access for the wrapper.', type: ModelAccessDto })
  @ApiTooManyRequestsCodes(
    ['model_access_rate_limited'],
    'This user asked more than 30 times in a minute; nothing was asked of the model host.',
  )
  @ApiServiceUnavailableCodes(
    ['model_host_unavailable'],
    'The model host is not set up, did not answer in time or refused. Try again later.',
  )
  async access(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
    @Param('modelId') modelId: string,
  ): Promise<ModelAccessDto> {
    return this.service.access(auth, projectId, modelId);
  }
}
