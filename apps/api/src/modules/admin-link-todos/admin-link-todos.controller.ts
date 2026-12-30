import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  adminLinkTodoConfirmResultSchema,
  adminLinkTodoDismissSchema,
  adminLinkTodoListQuerySchema,
  adminLinkTodoPageSchema,
  adminLinkTodoParamsSchema,
  adminLinkTodoSchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { CurrentAudit, type AuditContext } from '../../common/audit/audit-context.js';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { ApiConflictCodes, ApiUnprocessableCodes } from '../../openapi/problem-responses.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { AdminLinkTodosRepository } from './admin-link-todos.repository.js';

class AdminLinkTodoListQueryDto extends createZodDto(adminLinkTodoListQuerySchema) {}
class AdminLinkTodoParamsDto extends createZodDto(adminLinkTodoParamsSchema) {}
class AdminLinkTodoDismissDto extends createZodDto(adminLinkTodoDismissSchema) {}
class AdminLinkTodoPageDto extends createDto(adminLinkTodoPageSchema) {}
class AdminLinkTodoDto extends createDto(adminLinkTodoSchema) {}
class AdminLinkTodoConfirmResultDto extends createDto(adminLinkTodoConfirmResultSchema) {}

const NEEDS_ALL_PROJECTS = 'Needs a role with all projects.';

/**
 * The linking to-do (S3-02, ADR 0012 section 4.3, docs/10): what the worker could not link to a project on its own.
 * Needs `admin.integrations` and a role with all projects (an item names a source id, which is global, and a
 * suggestion names a project). Linking a site from the project screen is `POST /admin/projects/{id}/sources`.
 */
@ApiTags('admin-link-todo')
@Controller('admin/link-todo')
export class AdminLinkTodosController {
  constructor(private readonly todos: AdminLinkTodosRepository) {}

  /** Items, oldest first. Filters: `status` (default open), `entityType`, `sourceSystem`, `hasSuggestion`, `q`. */
  @RequirePermission('admin.integrations')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Linking to-do items.', type: AdminLinkTodoPageDto })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: AdminLinkTodoListQueryDto,
  ): Promise<AdminLinkTodoPageDto> {
    if (!auth.access.allProjects) throw new ForbiddenException(NEEDS_ALL_PROJECTS);
    const { items, next } = await this.todos.list(auth.access, query);
    return { items, nextCursor: next };
  }

  /**
   * Accept the suggested project of a `site` item: the site id is linked to it (`link_method = admin`). 404 unknown
   * item; 409 when the item is not open, has no suggestion, or the suggestion is no longer the single exact-name
   * match; 422 for an item that is not a site.
   */
  @RequirePermission('admin.integrations')
  @Post(':id/confirm')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({
    status: 201,
    description: 'The item and the new link.',
    type: AdminLinkTodoConfirmResultDto,
  })
  @ApiConflictCodes(
    [
      'link_todo_not_open',
      'link_todo_no_suggestion',
      'project_retired',
      'link_todo_suggestion_stale',
      'source_already_linked',
    ],
    'The item is not open or has no suggestion, the suggested project was retired, the exact-name match changed, or the site id was linked meanwhile.',
  )
  @ApiUnprocessableCodes(
    ['link_todo_not_site', 'source_system_unavailable', 'source_system_not_linkable'],
    'Not a site item, a disabled source system, or a source of models that has no sites.',
  )
  async confirm(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: AdminLinkTodoParamsDto,
  ): Promise<AdminLinkTodoConfirmResultDto> {
    if (!auth.access.allProjects) throw new ForbiddenException(NEEDS_ALL_PROJECTS);
    return this.todos.confirm(auth.access, params.id, auth.userId, audit);
  }

  /**
   * Dismiss an item (status `ignored`). A dismissal blocks automatic linking: the worker never links or creates a
   * project for that site on its own again (even with `linking.name_match = auto`), and never reopens the item,
   * except when the site's link points at a project that was retired. 404 unknown; 409 when it is already linked.
   */
  @RequirePermission('admin.integrations')
  @ApiOperation({
    summary: 'Dismiss a linking to-do item',
    description:
      'Sets the item to ignored. A dismissal blocks automatic linking: the worker never links the site or creates a project for it on its own, whatever linking.name_match says, and never reopens the item (except when the site is linked to a project that was retired).',
  })
  @Post(':id/dismiss')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The item after the change.', type: AdminLinkTodoDto })
  @ApiConflictCodes(['link_todo_already_linked'], 'The item is already linked.')
  async dismiss(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() audit: AuditContext,
    @Param() params: AdminLinkTodoParamsDto,
    @Body() body: AdminLinkTodoDismissDto,
  ): Promise<AdminLinkTodoDto> {
    if (!auth.access.allProjects) throw new ForbiddenException(NEEDS_ALL_PROJECTS);
    return this.todos.dismiss(auth.access, params.id, body.reason, auth.userId, audit);
  }
}
