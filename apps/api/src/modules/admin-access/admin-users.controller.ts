import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  adminUserDetailSchema,
  adminUserListQuerySchema,
  adminUserPageSchema,
  adminUserParamsSchema,
  adminUserRoleGrantSchema,
  adminUserRoleParamsSchema,
  adminUserUpdateSchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { CurrentAudit, type AuditContext } from '../../common/audit/audit-context.js';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { ApiConflictCodes, ApiUnprocessableCodes } from '../../openapi/problem-responses.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { AdminUsersRepository } from './admin-users.repository.js';
import { actorOf } from './support.js';

class UserListQueryDto extends createZodDto(adminUserListQuerySchema) {}
class UserParamsDto extends createZodDto(adminUserParamsSchema) {}
class UserRoleParamsDto extends createZodDto(adminUserRoleParamsSchema) {}
class UserUpdateDto extends createZodDto(adminUserUpdateSchema) {}
class UserRoleGrantDto extends createZodDto(adminUserRoleGrantSchema) {}
class UserPageDto extends createDto(adminUserPageSchema) {}
class UserDetailDto extends createDto(adminUserDetailSchema) {}

/**
 * Users, active flag and direct roles (S2-06, docs/10). Everything needs `admin.users.manage`, which only
 * the admin role holds. Every change is audited in the same transaction and clears the access cache of
 * every API instance (a database trigger sends NOTIFY nexus_access).
 */
@ApiTags('admin-access')
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersRepository) {}

  /** Users Nexus has seen, with roles, groups of their last token and last seen time. */
  @RequirePermission('admin.users.manage')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Users, sorted by name.', type: UserPageDto })
  async list(@Query() query: UserListQueryDto): Promise<UserPageDto> {
    const { items, next } = await this.users.list(query);
    return { items, nextCursor: next };
  }

  @RequirePermission('admin.users.manage')
  @Get(':userId')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The user.', type: UserDetailDto })
  async get(@Param() params: UserParamsDto): Promise<UserDetailDto> {
    const user = await this.users.find(params.userId);
    if (!user) throw new NotFoundException();
    return user;
  }

  /** Activate or deactivate. 409 if it would deactivate the caller or leave Nexus without an admin. */
  @RequirePermission('admin.users.manage')
  @Patch(':userId')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The user after the change.', type: UserDetailDto })
  @ApiConflictCodes(
    ['cannot_deactivate_self', 'last_admin'],
    'Deactivating yourself, or leaving Nexus without an admin.',
  )
  async update(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: UserParamsDto,
    @Body() body: UserUpdateDto,
  ): Promise<UserDetailDto> {
    return (await this.users.setActive(params.userId, body.isActive, actorOf(auth), audit)).user;
  }

  /** Grant a role directly. 409 if the user already has it, 422 for an unknown role. */
  @RequirePermission('admin.users.manage')
  @Post(':userId/roles')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 201, description: 'The user after the change.', type: UserDetailDto })
  @ApiConflictCodes(['role_already_held'], 'The user already holds the role.')
  @ApiUnprocessableCodes(['unknown_role'], 'Unknown role.')
  async grantRole(
    @CurrentAudit() audit: AuditContext,
    @Param() params: UserParamsDto,
    @Body() body: UserRoleGrantDto,
  ): Promise<UserDetailDto> {
    return (await this.users.grantRole(params.userId, body.roleCode, audit)).user;
  }

  /** Revoke a directly granted role. 404 if the user does not hold it; 409 if it would leave no admin. */
  @RequirePermission('admin.users.manage')
  @Delete(':userId/roles/:roleCode')
  @HttpCode(204)
  @ApiResponse({ status: 204, description: 'The role was revoked.' })
  @ApiConflictCodes(['last_admin'], 'It would leave Nexus without an admin.')
  async revokeRole(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: UserRoleParamsDto,
  ): Promise<void> {
    await this.users.revokeRole(params.userId, params.roleCode, audit, actorOf(auth));
  }
}
