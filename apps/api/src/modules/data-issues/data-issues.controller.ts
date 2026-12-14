import { Body, Controller, Get, Header, Inject, Post, Query, Res } from '@nestjs/common';
import { ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  createDataIssueBodySchema,
  createDataIssueResponseSchema,
  myDataIssuePageSchema,
  myDataIssuesQuerySchema,
  PROBLEM_JSON,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { type AuditContext, CurrentAudit } from '../../common/audit/audit-context.js';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { ApiConflictCodes, ApiTooManyRequestsCodes } from '../../openapi/problem-responses.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { DataIssuesService } from './data-issues.service.js';

class CreateDataIssueBodyDto extends createZodDto(createDataIssueBodySchema) {}
class CreateDataIssueResponseDto extends createDto(createDataIssueResponseSchema) {}
class MyDataIssuesQueryDto extends createZodDto(myDataIssuesQuerySchema) {}
class MyDataIssuePageDto extends createDto(myDataIssuePageSchema) {}

/** The parts of the Fastify reply the create handler uses. */
interface Reply {
  status(code: number): Reply;
  header(name: string, value: string): Reply;
  send(body: unknown): Reply;
}

/** Unknown, out-of-scope or (except for an all-projects admin) retired project, or an invisible asset: one body. */
const NOT_FOUND = {
  status: 404,
  description:
    "The project or asset is unknown, retired or out of the caller's scope (one body for every case).",
  content: { [PROBLEM_JSON]: { schema: { $ref: '#/components/schemas/ProblemDetails' } } },
} as const;

/**
 * Data issue reports, the reporter's side (DI-03; ADR 0016, Q64; docs/10). A report is a message from a person about
 * data they saw: it is never a DATOMS event and changes no data. Every handler needs `data_issue.report` (every role
 * holds it, docs/08 section 3); scope is checked in the queries (`data-issue-scope.ts`), out of scope is 404.
 */
@ApiTags('data-issues')
@Controller('data-issues')
export class DataIssuesController {
  constructor(@Inject(DataIssuesService) private readonly service: DataIssuesService) {}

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
}
