import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  adminProjectAccessCreateSchema,
  adminProjectAccessListQuerySchema,
  adminProjectAccessPageSchema,
  adminProjectAccessParamsSchema,
  adminProjectAccessSchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { CurrentAudit, type AuditContext } from '../../common/audit/audit-context.js';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { ApiConflictCodes } from '../../openapi/problem-responses.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { AdminProjectAccessRepository } from './admin-project-access.repository.js';

class ProjectAccessListQueryDto extends createZodDto(adminProjectAccessListQuerySchema) {}
class ProjectAccessCreateDto extends createZodDto(adminProjectAccessCreateSchema) {}
class ProjectAccessParamsDto extends createZodDto(adminProjectAccessParamsSchema) {}
class ProjectAccessPageDto extends createDto(adminProjectAccessPageSchema) {}
class ProjectAccessDto extends createDto(adminProjectAccessSchema) {}

/**
 * Project assignment to users and groups (S2-06, R-60). `admin.users.manage` only; audited; clears the
 * access cache of every API instance; the affected users' live connections are signalled for closing
 * through AccessChangedBus (docs/08 section 4, wired by S4-02).
 */
@ApiTags('admin-access')
@Controller('admin/project-access')
export class AdminProjectAccessController {
  constructor(private readonly projectAccess: AdminProjectAccessRepository) {}

  /** Grants, newest first. Filters: `projectId`, `userId`, `groupId`. */
  @RequirePermission('admin.users.manage')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Project grants.', type: ProjectAccessPageDto })
  async list(@Query() query: ProjectAccessListQueryDto): Promise<ProjectAccessPageDto> {
    const { items, next } = await this.projectAccess.list(query);
    return { items, nextCursor: next };
  }

  /**
   * Grant a project to a user or a group. 404 when the project is missing or retired, or the user is
   * unknown; 409 when the grant exists; 422 unless exactly one of `userId` and `groupId` is given.
   */
  @RequirePermission('admin.users.manage')
  @Post()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 201, description: 'The new grant.', type: ProjectAccessDto })
  @ApiConflictCodes(['project_access_exists'], 'The grant exists.')
  async grant(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Body() body: ProjectAccessCreateDto,
  ): Promise<ProjectAccessDto> {
    return this.projectAccess.grant(body, auth.userId, audit);
  }

  /** Revoke a grant by its id. The user or group loses the project on the next request. */
  @RequirePermission('admin.users.manage')
  @Delete(':id')
  @HttpCode(204)
  @ApiResponse({ status: 204, description: 'The grant was revoked.' })
  @ApiConflictCodes([], 'Only when the data was busy.')
  async revoke(
    @CurrentAudit() audit: AuditContext,
    @Param() params: ProjectAccessParamsDto,
  ): Promise<void> {
    await this.projectAccess.revoke(params.id, audit);
  }
}
