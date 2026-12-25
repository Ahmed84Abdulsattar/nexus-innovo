import { Controller, Get, Header, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  hasNoControlCharacters,
  projectListQuerySchema,
  projectLiveDetailSchema,
  projectLivePageSchema,
  projectSummarySchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { fieldError } from '../../common/http/field-error.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import {
  PROJECTS_REPOSITORY,
  type ProjectKeyset,
  type ProjectsRepository,
} from './projects.repository.js';

class ProjectListQueryDto extends createZodDto(projectListQuerySchema) {}
class ProjectPageDto extends createDto(projectLivePageSchema) {}
class ProjectDetailDto extends createDto(projectLiveDetailSchema) {}
class ProjectSummaryDto extends createDto(projectSummarySchema) {}

const cursorSchema = z.object({ s: z.string(), v: z.string(), i: z.uuid() });

/** The cursor is opaque to clients; it holds the sort it belongs to and the last row's keyset. */
export function encodeCursor(sort: string, keyset: ProjectKeyset): string {
  return Buffer.from(JSON.stringify({ s: sort, v: keyset.value, i: keyset.id })).toString(
    'base64url',
  );
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** Whether `value` is a legal keyset value for the sort (it goes into a typed SQL comparison). */
function validKeysetValue(sort: string, value: string): boolean {
  if (sort.replace(/^-/, '') === 'updatedAt') {
    return TIMESTAMP.test(value) && Number.isFinite(Date.parse(value));
  }
  return value.length <= 500 && hasNoControlCharacters(value);
}

export function decodeCursor(cursor: string, sort: string): ProjectKeyset {
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    if (parsed.s === sort && validKeysetValue(sort, parsed.v)) {
      return { value: parsed.v, id: parsed.i };
    }
  } catch {
    // falls through to the same error as a cursor for another sort
  }
  throw fieldError('cursor', 'Invalid cursor for this sort.');
}

@ApiTags('projects')
@Controller('projects')
export class ProjectsController {
  constructor(@Inject(PROJECTS_REPOSITORY) private readonly repository: ProjectsRepository) {}

  /**
   * docs/10. Only projects in the caller's scope (the repository applies withProjectScope).
   * Filters: state, type, district; `q` searches name and code; paged by cursor. Each item carries the live
   * fields (phase 2): `live`, `lastDataAt`, `liveSources`, worked out from core.project_module when the answer is built.
   */
  @RequirePermission('portfolio.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Projects in scope.', type: ProjectPageDto })
  async list(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: ProjectListQueryDto,
  ): Promise<ProjectPageDto> {
    const after = query.cursor ? decodeCursor(query.cursor, query.sort) : null;
    const { items, next } = await this.repository.list(
      auth.access,
      { state: query.state, type: query.type, district: query.district, q: query.q },
      query.sort,
      query.limit,
      after,
    );
    return { items, nextCursor: next ? encodeCursor(query.sort, next) : null };
  }

  /** Counts for the portfolio tiles and the filter lists, over the caller's projects only. */
  @RequirePermission('portfolio.read')
  @Get('summary')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({
    status: 200,
    description: 'Counts of projects in scope.',
    type: ProjectSummaryDto,
  })
  async summary(@CurrentAuth() auth: CurrentAuthValue): Promise<ProjectSummaryDto> {
    return this.repository.summary(auth.access);
  }

  /** 404 when the project is not in scope (ProjectScopeGuard) or does not exist. */
  @RequirePermission('project.read')
  @Get(':projectId')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The project.', type: ProjectDetailDto })
  async get(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('projectId') projectId: string,
  ): Promise<ProjectDetailDto> {
    const project = await this.repository.find(auth.access, projectId);
    if (!project) throw new NotFoundException('Project not found.');
    return project;
  }
}
