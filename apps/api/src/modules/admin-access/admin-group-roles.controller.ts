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
  adminGroupRoleCreateSchema,
  adminGroupRoleListQuerySchema,
  adminGroupRolePageSchema,
  adminGroupRoleParamsSchema,
  adminGroupRoleSchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { CurrentAudit, type AuditContext } from '../../common/audit/audit-context.js';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { ApiConflictCodes, ApiUnprocessableCodes } from '../../openapi/problem-responses.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { AdminGroupRolesRepository } from './admin-group-roles.repository.js';
import { actorOf } from './support.js';

class GroupRoleListQueryDto extends createZodDto(adminGroupRoleListQuerySchema) {}
class GroupRoleCreateDto extends createZodDto(adminGroupRoleCreateSchema) {}
class GroupRoleParamsDto extends createZodDto(adminGroupRoleParamsSchema) {}
class GroupRolePageDto extends createDto(adminGroupRolePageSchema) {}
class GroupRoleDto extends createDto(adminGroupRoleSchema) {}

/** Entra group to role mapping (S2-06, R-60). `admin.users.manage` only; audited; clears every access cache. */
@ApiTags('admin-access')
@Controller('admin/group-roles')
export class AdminGroupRolesController {
  constructor(private readonly groupRoles: AdminGroupRolesRepository) {}

  /** The mapped groups, with whether any token has carried each one (`seenInToken`). */
  @RequirePermission('admin.users.manage')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Group to role mappings.', type: GroupRolePageDto })
  async list(@Query() query: GroupRoleListQueryDto): Promise<GroupRolePageDto> {
    const { items, next } = await this.groupRoles.list(query);
    return { items, nextCursor: next };
  }

  /** Map a group to a role. 409 if the mapping exists, 422 for a bad group id or an unknown role. */
  @RequirePermission('admin.users.manage')
  @Post()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 201, description: 'The new mapping.', type: GroupRoleDto })
  @ApiConflictCodes(['group_role_exists'], 'The mapping exists.')
  @ApiUnprocessableCodes(['unknown_role'], 'Unknown role.')
  async add(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Body() body: GroupRoleCreateDto,
  ): Promise<GroupRoleDto> {
    return this.groupRoles.add(body, auth.userId, audit);
  }

  /** Remove a mapping. 409 when it is the last mapping that gives an admin role (D6). */
  @RequirePermission('admin.users.manage')
  @Delete(':groupId/:roleCode')
  @HttpCode(204)
  @ApiResponse({ status: 204, description: 'The mapping was removed.' })
  @ApiConflictCodes(
    ['last_admin_group_mapping', 'last_admin'],
    'The last mapping that gives an admin role, or no admin would be left.',
  )
  async remove(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: GroupRoleParamsDto,
  ): Promise<void> {
    await this.groupRoles.remove(params.groupId, params.roleCode, audit, actorOf(auth));
  }
}
