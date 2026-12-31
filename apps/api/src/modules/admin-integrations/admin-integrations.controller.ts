import { Controller, Get, Header, Inject, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  RUNS_DEFAULT_RANGE_DAYS,
  RUNS_MAX_RANGE_DAYS,
  integrationHealthQuerySchema,
  integrationHealthSchema,
  integrationRunPageSchema,
  integrationRunsQuerySchema,
  integrationSourceListSchema,
  type IntegrationHealth,
  type IntegrationRun,
  type NotShownRun,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { FixedWindowLimiter } from '../../common/rate-limit/fixed-window-limiter.js';
import { TooManyRequestsException } from '../../common/rate-limit/rate-limit.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { createDto } from '../../common/http/dto.js';
import { assertTimeRange, fieldError, invalidCursor } from '../../common/http/field-error.js';
import {
  ADMIN_INTEGRATIONS_REPOSITORY,
  type AdminIntegrationsRepository,
  type RunKeyset,
} from './admin-integrations.repository.js';

class IntegrationHealthDto extends createDto(integrationHealthSchema) {}
class IntegrationHealthQueryDto extends createZodDto(integrationHealthQuerySchema) {}
class IntegrationRunsQueryDto extends createZodDto(integrationRunsQuerySchema) {}
class IntegrationRunPageDto extends createDto(integrationRunPageSchema) {}
class IntegrationSourceListDto extends createDto(integrationSourceListSchema) {}

const DAY_MS = 86_400_000;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const MAX_BIGINT = 2n ** 63n - 1n;

const cursorSchema = z.object({
  at: z.string().regex(TIMESTAMP),
  id: z
    .string()
    .regex(/^\d{1,19}$/)
    .refine((v) => BigInt(v) <= MAX_BIGINT, { message: 'Out of range.' }),
  /** The bounds the first page resolved, so a default range does not slide between pages. */
  f: z.iso.datetime(),
  t: z.iso.datetime(),
});

export function encodeRunCursor(keyset: RunKeyset, from: Date, to: Date): string {
  return Buffer.from(
    JSON.stringify({ at: keyset.at, id: keyset.id, f: from.toISOString(), t: to.toISOString() }),
  ).toString('base64url');
}

export function decodeRunCursor(cursor: string): { keyset: RunKeyset; from: Date; to: Date } {
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    // `at` goes into a typed SQL comparison: it must be a real instant that reads back the same.
    const instant = new Date(parsed.at);
    if (
      Number.isFinite(instant.getTime()) &&
      instant.toISOString().slice(0, 19) === parsed.at.slice(0, 19)
    ) {
      return {
        keyset: { at: parsed.at, id: parsed.id },
        from: new Date(parsed.f),
        to: new Date(parsed.t),
      };
    }
  } catch {
    // falls through to the same error
  }
  throw invalidCursor();
}

/**
 * The site and project warning codes of a catalogue run: `sites_forbidden`, `sites_incomplete`, `sites_failed`,
 * `site_retire_blocked`, and the linker's `projects_retired`, `project_write_refused`, `project_write_busy` (D21-06f).
 */
const SITE_WARNING_CODE = /^(sites?|projects?)_/;

const isSiteWarning = (warning: unknown): boolean =>
  typeof warning === 'object' &&
  warning !== null &&
  typeof (warning as { code?: unknown }).code === 'string' &&
  SITE_WARNING_CODE.test((warning as { code: string }).code);

/**
 * The model source's warnings that name source projects (`source_project_ambiguous`: their own ids, and its `_more`
 * count, P2-50 review M2).
 */
const SOURCE_PROJECT_WARNING_CODE = /^source_project_/;
const isSourceProjectWarning = (warning: unknown): boolean =>
  typeof warning === 'object' &&
  warning !== null &&
  typeof (warning as { code?: unknown }).code === 'string' &&
  SOURCE_PROJECT_WARNING_CODE.test((warning as { code: string }).code);

/**
 * What a catalogue run says about sites and links across all projects is for a role with all projects only (D21-06g,
 * like `/admin/source-sites` and `/admin/link-todo`): `details.sites` (counts of every DATOMS site), `details.linking`
 * (the links the run made, with site and project ids) and the site and project warnings (`site_*`, `sites_*`, `project_*`,
 * `projects_*`, with their counts).
 * For any other caller the run is returned without them. Never mutates the shared (cached) answer.
 *
 * Defence in depth only: the primary guard is Q115, which makes `admin.integrations` all-projects only (a database
 * trigger plus an API backstop), so no caller of these routes lacks all projects (Q120 (a), 2026-12-14).
 */
export function withoutSiteDetails(run: IntegrationRun): IntegrationRun {
  if (run.job === 'bim_source_sync') return withoutSourceProjectDetails(run);
  if (run.job !== 'catalogue_sync' || run.details === null) return run;
  const { sites: _sites, linking: _linking, ...details } = run.details;
  void _sites;
  void _linking;
  const warnings = details['warnings'];
  return {
    ...run,
    details: {
      ...details,
      ...(Array.isArray(warnings)
        ? { warnings: warnings.filter((w: unknown) => !isSiteWarning(w)) }
        : {}),
    },
  };
}

/**
 * The same rule for the model source's run (P2-50b, Q672): `details.notShown[]` names Nexus projects and the
 * source's own project, file and level names across all projects, and `source_project_ambiguous` names source
 * project ids. For a caller without all projects the run keeps its counts (`notShownCount`, `notShownTruncated`)
 * and loses the list and those warnings. Defence in depth, as above (Q115).
 */
export function withoutSourceProjectDetails(run: IntegrationRun): IntegrationRun {
  if (run.job !== 'bim_source_sync' || run.details === null) return run;
  const { notShown: _notShown, ...details } = run.details;
  void _notShown;
  const warnings = details['warnings'];
  return {
    ...run,
    details: {
      ...details,
      ...(Array.isArray(warnings)
        ? { warnings: warnings.filter((w: unknown) => !isSourceProjectWarning(w)) }
        : {}),
    },
  };
}

/** The older run's list (Q675) for a caller without all projects: its run and counts, not its lines (Q672). */
export function withoutNotShownList(run: NotShownRun | null): NotShownRun | null {
  if (run === null) return null;
  const { notShown: _notShown, ...rest } = run;
  void _notShown;
  return rest;
}

/**
 * The health answer for one caller: without the site details of `withoutSiteDetails` (and the model source's list
 * of `withoutSourceProjectDetails`) unless they see all projects.
 */
export function healthFor(health: IntegrationHealth, allProjects: boolean): IntegrationHealth {
  if (allProjects) return health;
  const hidden: Partial<Record<string, (warning: unknown) => boolean>> = {
    catalogue_sync: isSiteWarning,
    bim_source_sync: isSourceProjectWarning,
  };
  return {
    ...health,
    jobs: health.jobs.map((j) => {
      const isHidden = hidden[j.job];
      return isHidden === undefined
        ? j
        : {
            ...j,
            lastRun: j.lastRun === null ? null : withoutSiteDetails(j.lastRun),
            warnings24h: j.warnings24h.filter((w) => !isHidden(w)),
            notShownRun: withoutNotShownList(j.notShownRun),
          };
    }),
  };
}

/**
 * Per-route limit (M1): the existing per-user limiter has one budget for the whole API, so these two routes keep
 * their own, per user. In memory and per instance, like the global one (docs/08 section 6). The page itself asks
 * once a minute, so 30 leaves room for the refresh button and several open tabs.
 */
export const INTEGRATION_ROUTE_LIMIT_PER_MINUTE = 30;

/** Integration health (S3-06, R-61). Admin-wide, `admin.integrations`; reads Nexus's database only. */
@ApiTags('admin-integrations')
@Controller('admin/integrations')
export class AdminIntegrationsController {
  private readonly healthLimit = new FixedWindowLimiter(INTEGRATION_ROUTE_LIMIT_PER_MINUTE);
  private readonly runsLimit = new FixedWindowLimiter(INTEGRATION_ROUTE_LIMIT_PER_MINUTE);
  private readonly sourcesLimit = new FixedWindowLimiter(INTEGRATION_ROUTE_LIMIT_PER_MINUTE);

  constructor(
    @Inject(ADMIN_INTEGRATIONS_REPOSITORY)
    private readonly repository: AdminIntegrationsRepository,
  ) {}

  /**
   * Per job of one source system (`?sourceSystem=`, default `datoms`; P2-50b): last run, last success, 24 h
   * failures, lag, warnings; budget use per window; open link to-dos. 422 for a code that `core.source_system`
   * does not have.
   */
  @RequirePermission('admin.integrations')
  @Get('health')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Integration health.', type: IntegrationHealthDto })
  async health(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: IntegrationHealthQueryDto,
  ): Promise<IntegrationHealthDto> {
    this.limit(this.healthLimit, auth.userId);
    const health = await this.repository.health(query.sourceSystem);
    if (health === null) throw fieldError('sourceSystem', 'Unknown source system.');
    return healthFor(health, auth.access.allProjects);
  }

  /**
   * The source systems for the health screen's source choice (P2-50c, Q691): every code of `core.source_system`,
   * enabled or not (the health route takes each of them, Q670), with its name, whether it is enabled, the jobs its
   * health answer lists and its newest run. Admin-wide like health: the answer names no project.
   */
  @RequirePermission('admin.integrations')
  @Get('sources')
  @ApiOperation({
    operationId: 'listIntegrationSources',
    summary: 'The source systems Nexus knows, for the health screen (admin).',
  })
  @Header('Cache-Control', 'no-store')
  @ZodResponse({
    status: 200,
    description: 'The source systems, by code.',
    type: IntegrationSourceListDto,
  })
  async sources(@CurrentAuth() auth: CurrentAuthValue): Promise<IntegrationSourceListDto> {
    this.limit(this.sourcesLimit, auth.userId);
    return { items: await this.repository.sources() };
  }

  /** `sync_run` history of one job, newest first, with the typed details. Always time-bounded. */
  @RequirePermission('admin.integrations')
  @Get('runs')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Job runs, newest first.', type: IntegrationRunPageDto })
  async runs(
    @CurrentAuth() auth: CurrentAuthValue,
    @Query() query: IntegrationRunsQueryDto,
  ): Promise<IntegrationRunPageDto> {
    this.limit(this.runsLimit, auth.userId);
    const decoded = query.cursor ? decodeRunCursor(query.cursor) : null;
    const to = query.to ? new Date(query.to) : (decoded?.to ?? new Date());
    const from = query.from
      ? new Date(query.from)
      : (decoded?.from ?? new Date(to.getTime() - RUNS_DEFAULT_RANGE_DAYS * DAY_MS));
    assertTimeRange(query, from.getTime(), to.getTime(), RUNS_MAX_RANGE_DAYS);
    const { items, next } = await this.repository.runs(
      { job: query.job, status: query.status, sourceSystem: query.sourceSystem, from, to },
      query.limit,
      decoded?.keyset ?? null,
    );
    return {
      items: auth.access.allProjects ? items : items.map(withoutSiteDetails),
      nextCursor: next ? encodeRunCursor(next, from, to) : null,
    };
  }

  private limit(limiter: FixedWindowLimiter, userId: string): void {
    const result = limiter.hit(`user:${userId}`);
    if (!result.allowed) throw new TooManyRequestsException(result.retryAfterSeconds);
  }
}
