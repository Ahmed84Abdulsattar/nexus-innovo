import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  createDataIssueBodySchema,
  createDataIssueResponseSchema,
  dataIssueListQuerySchema,
  dataIssuePageSchema,
  dataIssueUnreadCountQuerySchema,
  dataIssueUnreadCountSchema,
  markDataIssuesReadBodySchema,
  markDataIssuesReadResponseSchema,
  myDataIssuePageSchema,
  myDataIssuesQuerySchema,
  PROBLEM_JSON,
  updateDataIssueBodySchema,
  updateDataIssueResponseSchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { type AuditContext, CurrentAudit } from '../../common/audit/audit-context.js';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { ApiConflictCodes, ApiTooManyRequestsCodes } from '../../openapi/problem-responses.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { DataIssueRecipientsService } from './data-issue-recipients.service.js';
import { DataIssuesService } from './data-issues.service.js';

class CreateDataIssueBodyDto extends createZodDto(createDataIssueBodySchema) {}
class CreateDataIssueResponseDto extends createDto(createDataIssueResponseSchema) {}
class MyDataIssuesQueryDto extends createZodDto(myDataIssuesQuerySchema) {}
class MyDataIssuePageDto extends createDto(myDataIssuePageSchema) {}
class DataIssueListQueryDto extends createZodDto(dataIssueListQuerySchema) {}
class DataIssuePageDto extends createDto(dataIssuePageSchema) {}
class DataIssueUnreadCountQueryDto extends createZodDto(dataIssueUnreadCountQuerySchema) {}
class DataIssueUnreadCountDto extends createDto(dataIssueUnreadCountSchema) {}
class MarkDataIssuesReadBodyDto extends createZodDto(markDataIssuesReadBodySchema) {}
class MarkDataIssuesReadResponseDto extends createDto(markDataIssuesReadResponseSchema) {}
class UpdateDataIssueBodyDto extends createZodDto(updateDataIssueBodySchema) {}
class UpdateDataIssueResponseDto extends createDto(updateDataIssueResponseSchema) {}

/** The parts of the Fastify reply the create handler uses. */
interface Reply {
  status(code: number): Reply;
  header(name: string, value: string): Reply;
  send(body: unknown): Reply;
}

/** Recipients' 404: an unknown, out-of-scope or (except for an all-projects admin) retired project or report. */
const RECIPIENT_NOT_FOUND = {
  status: 404,
  description:
    "The project or report is unknown, retired or out of the caller's scope (the same body as every 404 of " +
    'this module).',
  content: { [PROBLEM_JSON]: { schema: { $ref: '#/components/schemas/ProblemDetails' } } },
} as const;

/** Unknown, out-of-scope or (except for an all-projects admin) retired project, or an invisible asset: one body. */
const NOT_FOUND = {
  status: 404,
  description:
    "The project or asset is unknown, retired or out of the caller's scope (one body for every case).",
  content: { [PROBLEM_JSON]: { schema: { $ref: '#/components/schemas/ProblemDetails' } } },
} as const;

/**
 * Data issue reports (ADR 0016, Q64; docs/10). A report is a message from a person about data they saw: it is never a
 * DATOMS event and changes no data.
 *   - The reporter's side (DI-03): create and "mine", with `data_issue.report` (every role holds it, docs/08 §3).
 *   - The recipients' side (DI-04): the list, the unread count and mark read with `data_issue.read`, resolve and
 *     reopen with `data_issue.read` and `data_issue.resolve` (Q118).
 * Scope is checked in the queries (`data-issue-scope.ts`); out of scope, unknown or retired is the one 404 body.
 */
@ApiTags('data-issues')
@Controller('data-issues')
export class DataIssuesController {
  constructor(
    @Inject(DataIssuesService) private readonly service: DataIssuesService,
    @Inject(DataIssueRecipientsService) private readonly recipients: DataIssueRecipientsService,
  ) {}

  /**
   * Sends a report. `reportedBy` comes from the token; a body with any other key (for example `reportedBy`, `status`
   * or `resolvedBy`) is 422. 201 when stored; 200 with the existing report when the same user sent the same report
   * (project, asset, parameter, data times, context, cleaned description) within 60 s, also at the limit.
   */
  @RequirePermission('data_issue.report')
  @Post()
  @ApiResponse({
    status: 201,
    description: 'Stored.',
    type: CreateDataIssueResponseDto.Output,
  })
  @ApiResponse({
    status: 200,
    description:
      'The same report (project, asset, parameter, data times, context, cleaned description) was sent by the same user within 60 s: the existing one (nothing stored, nothing audited; also at the limit).',
    type: CreateDataIssueResponseDto.Output,
  })
  @ApiResponse(NOT_FOUND)
  @ApiResponse({
    status: 422,
    description:
      'Validation failed; see `errors`. A parameter the asset does not report, a hidden one, or a position key of ' +
      'an asset whose location is not shown, all answer one body: `errors: [{ path: "parameterKey", message: ' +
      '"Parameter not available for this asset." }]`.',
    content: { [PROBLEM_JSON]: { schema: { $ref: '#/components/schemas/ProblemDetails' } } },
  })
  @ApiTooManyRequestsCodes(
    ['data_issue_rate_limited'],
    'More reports than `data_issue.max_per_user_per_hour` or `data_issue.max_per_user_per_day` allow; nothing stored.',
  )
  @ApiConflictCodes([], 'The data was busy; nothing was stored.')
  async create(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() context: AuditContext,
    @Body() body: CreateDataIssueBodyDto,
    @Res() reply: Reply,
  ): Promise<void> {
    const result = await this.service.create(auth, body, context);
    // Checked like @ZodResponse would (which cannot answer two success statuses).
    const response = createDataIssueResponseSchema.parse(result.report);
    reply
      .status(result.created ? 201 : 200)
      .header('cache-control', 'no-store')
      .send(response);
  }

  /** The caller's own reports in projects they can still see, newest first. The resolver is never returned. */
  @RequirePermission('data_issue.report')
  @Get('mine')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({
    status: 200,
    description: 'Your reports, newest first.',
    type: MyDataIssuePageDto,
  })
  async mine(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: MyDataIssuesQueryDto,
  ): Promise<MyDataIssuePageDto> {
    return this.service.mine(auth, query);
  }

  /**
   * Recipients (DI-04): the visible reports (the report's stored project in scope, not retired unless all-projects
   * admin), newest first, with the reporter, the resolver and the caller's read state.
   */
  @RequirePermission('data_issue.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(RECIPIENT_NOT_FOUND)
  @ZodResponse({ status: 200, description: 'Reports, newest first.', type: DataIssuePageDto })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: DataIssueListQueryDto,
  ): Promise<DataIssuePageDto> {
    return this.recipients.list(auth, query);
  }

  /** Open, recent reports the caller did not send and has not read, capped at 100. Never the DATOMS events count. */
  @RequirePermission('data_issue.read')
  @Get('unread-count')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(RECIPIENT_NOT_FOUND)
  @ZodResponse({ status: 200, description: 'Unread count.', type: DataIssueUnreadCountDto })
  async unreadCount(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: DataIssueUnreadCountQueryDto,
  ): Promise<DataIssueUnreadCountDto> {
    return this.recipients.unreadCount(auth, query.projectId);
  }

  /** Marks reports read for the caller (`ids`, or `all`); reports the caller cannot see are ignored silently. */
  @RequirePermission('data_issue.read')
  @Post('read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiResponse(RECIPIENT_NOT_FOUND)
  @ApiConflictCodes([], 'The data was busy; nothing was marked.')
  @ZodResponse({
    status: 200,
    description: 'Read state updated.',
    type: MarkDataIssuesReadResponseDto,
  })
  async markRead(
    @CurrentAuth() auth: CurrentAuthValue,
    @Body() body: MarkDataIssuesReadBodyDto,
  ): Promise<MarkDataIssuesReadResponseDto> {
    return this.recipients.markRead(auth, body);
  }

  /**
   * Resolves (optional note) or reopens a report. `resolvedBy` is the caller from the token; a body with any other
   * key (for example `resolvedBy` or `reportedBy`) is 422. The same status is a 200 no-op (no audit row, no read row).
   * A change also marks the report read for the caller, and only for them (Q210).
   * Needs both `data_issue.read` and `data_issue.resolve` (Q118, Ahmed 2026-12-14): the answer is the recipient's item,
   * with the reporter's name, which only a recipient may see.
   */
  @RequirePermission('data_issue.read', 'data_issue.resolve')
  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(RECIPIENT_NOT_FOUND)
  @ApiConflictCodes([], 'The data was busy; nothing was changed.')
  @ZodResponse({
    status: 200,
    description:
      'The report after the change, which also marks it read for the caller only (`read: true`). Unchanged, also its read state, when it already had that status.',
    type: UpdateDataIssueResponseDto,
  })
  async update(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() context: AuditContext,
    @Param('id') id: string,
    @Body() body: UpdateDataIssueBodyDto,
  ): Promise<UpdateDataIssueResponseDto> {
    return this.recipients.update(auth, id, body, context);
  }
}
