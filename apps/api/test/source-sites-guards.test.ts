import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import type {
  AdminLinkTodoListQuery,
  AdminSourceSiteListQuery,
  IntegrationHealth,
  IntegrationRun,
  IntegrationRunsQuery,
  PermissionKey,
} from '@nexus/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AuditContext } from '../src/common/audit/audit-context.js';
import type { AccessContext } from '../src/common/auth/access-context.js';
import type { AuthPrincipal } from '../src/common/auth/request.js';
import {
  AdminIntegrationsController,
  healthFor,
  withoutSiteDetails,
} from '../src/modules/admin-integrations/admin-integrations.controller.js';
import type { AdminIntegrationsRepository } from '../src/modules/admin-integrations/admin-integrations.repository.js';
import { AdminLinkTodosController } from '../src/modules/admin-link-todos/admin-link-todos.controller.js';
import type { AdminLinkTodosRepository } from '../src/modules/admin-link-todos/admin-link-todos.repository.js';
import { AdminSourceSitesController } from '../src/modules/admin-link-todos/admin-source-sites.controller.js';
import type { AdminSourceSitesRepository } from '../src/modules/admin-link-todos/admin-source-sites.repository.js';

/**
 * D21-06g security review M2: the defence-in-depth checks for a caller that holds `admin.integrations` without all
 * projects. Q115 (migration 0022) makes such a role impossible in the database and strips the key in the API, so the
 * DB tests cannot build one; these tests call the controllers and helpers with a fabricated AccessContext instead, and
 * pass whether or not 0022 is present.
 */
const NEEDS_ALL = 'Needs a role with all projects.';

function principal(allProjects: boolean): AuthPrincipal {
  const access: AccessContext = {
    userId: '00000000-0000-4000-8000-0000000000a1',
    roles: [],
    permissions: new Set<PermissionKey>(['admin.integrations', 'admin.projects.manage']),
    allProjects,
    projectIds: new Set(allProjects ? [] : ['00000000-0000-4000-8000-00000000e001']),
  };
  return { oid: '00000000-0000-4000-8000-0000000000b1', userId: access.userId, access };
}

/** Freezes every object and array, so any write to the shared answer throws. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

const catalogueRun = (): IntegrationRun => ({
  id: '1',
  job: 'catalogue_sync',
  status: 'partial',
  startedAt: '2026-12-14T08:00:00.000Z',
  finishedAt: '2026-12-14T08:01:00.000Z',
  durationMs: 60_000,
  itemsRead: 22,
  itemsWritten: 0,
  apiCalls: 3,
  creditsUsed: 0,
  lagSeconds: null,
  error: null,
  detailsState: 'ok',
  details: {
    job: 'catalogue_sync',
    seen: 22,
    total: 22,
    complete: true,
    warnings: [
      { code: 'sites_incomplete', listed: 4, total: 5 },
      { code: 'site_retire_blocked', wouldRetire: 2, maxPerRun: 1, reason: 'over_cap' },
      { code: 'sites_forbidden' },
      { code: 'sites_failed', errorCode: 'HTTP_503' },
      { code: 'projects_retired', count: 1 },
      { code: 'project_write_refused', count: 1 },
      { code: 'project_write_busy', count: 1 },
      { code: 'duplicate_ids', count: 1 },
    ],
    linking: {
      sites: 5,
      links: [
        {
          siteExternalId: '4127',
          projectId: '00000000-0000-4000-8000-00000000e009',
          method: 'created',
        },
      ],
    },
    sites: { state: 'read', listed: 4, total: 5, complete: false },
  },
});

const pollRun = (): IntegrationRun => ({
  ...catalogueRun(),
  id: '2',
  job: 'live_poll',
  details: { job: 'live_poll', warnings: [{ code: 'sites_lookalike' }], linking: { kept: true } },
});

const health = (): IntegrationHealth => ({
  generatedAt: '2026-12-14T08:02:00.000Z',
  sourceSystem: 'datoms',
  enabled: true,
  jobs: [
    {
      job: 'catalogue_sync',
      lastRun: catalogueRun(),
      lastSuccessAt: null,
      lastCompletedAt: '2026-12-14T08:01:00.000Z',
      runs24h: 1,
      failed24h: 0,
      partial24h: 1,
      skipped24h: 0,
      lag: null,
      rollup: null,
      warnings24h: [
        { code: 'site_retire_blocked', runs: 1, lastSeenAt: '2026-12-14T08:00:00.000Z' },
        { code: 'sites_forbidden', runs: 1, lastSeenAt: '2026-12-14T08:00:00.000Z' },
        { code: 'projects_retired', runs: 1, lastSeenAt: '2026-12-14T08:00:00.000Z' },
        { code: 'duplicate_ids', runs: 1, lastSeenAt: '2026-12-14T08:00:00.000Z' },
      ],
      notShownRun: null,
    },
    {
      job: 'live_poll',
      lastRun: pollRun(),
      lastSuccessAt: null,
      lastCompletedAt: null,
      runs24h: 1,
      failed24h: 0,
      partial24h: 0,
      skipped24h: 0,
      lag: null,
      rollup: null,
      warnings24h: [],
      notShownRun: null,
    },
  ],
  budget: { windows: [], configuredShare: null, lastCallAt: null, latestRateLimit: null },
  linkTodos: [],
});

describe('all-projects-only routes refuse a caller with the permission but not every project', () => {
  it('GET /admin/source-sites: 403 "Needs a role with all projects." and the repository is never read', async () => {
    const repo = { list: vi.fn() };
    const controller = new AdminSourceSitesController(
      repo as unknown as AdminSourceSitesRepository,
    );
    const query = { status: 'active', limit: 50 } as AdminSourceSiteListQuery;
    const call = controller.list(principal(false), query);
    await expect(call).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.list(principal(false), query)).rejects.toThrow(NEEDS_ALL);
    expect(repo.list).not.toHaveBeenCalled();

    repo.list.mockResolvedValue({ items: [], next: null });
    await expect(controller.list(principal(true), query)).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    expect(repo.list).toHaveBeenCalledTimes(1);
  });

  it('POST /admin/source-sites/{id}/retire: the same 403, the repository is never called', async () => {
    const repo = { retire: vi.fn() };
    const controller = new AdminSourceSitesController(
      repo as unknown as AdminSourceSitesRepository,
    );
    const audit = {} as AuditContext;
    const params = { id: '00000000-0000-4000-8000-0000000000c1' };
    await expect(controller.retire(principal(false), audit, params, {})).rejects.toThrow(NEEDS_ALL);
    expect(repo.retire).not.toHaveBeenCalled();
  });

  it('GET /admin/link-todo: the same 403, the repository is never read', async () => {
    const repo = { list: vi.fn() };
    const controller = new AdminLinkTodosController(repo as unknown as AdminLinkTodosRepository);
    const query = { status: 'open', limit: 50 } as AdminLinkTodoListQuery;
    await expect(controller.list(principal(false), query)).rejects.toThrow(NEEDS_ALL);
    expect(repo.list).not.toHaveBeenCalled();
  });
});

describe('integration health without all projects: no site or link details (defence in depth after Q115)', () => {
  it('withoutSiteDetails drops details.sites, details.linking and the site warnings, and leaves the original untouched', () => {
    const run = deepFreeze(catalogueRun());
    const before = structuredClone(run);
    const out = withoutSiteDetails(run);
    expect(out.details).not.toHaveProperty('sites');
    expect(out.details).not.toHaveProperty('linking');
    expect(out.details?.['warnings']).toEqual([{ code: 'duplicate_ids', count: 1 }]);
    expect(out.details).toMatchObject({ job: 'catalogue_sync', seen: 22, total: 22 });
    expect(JSON.stringify(out)).not.toContain('4127');
    expect(run).toEqual(before);
  });

  it('withoutSiteDetails leaves runs of other jobs and runs without details as they are', () => {
    const poll = deepFreeze(pollRun());
    expect(withoutSiteDetails(poll)).toBe(poll);
    const none = deepFreeze({ ...catalogueRun(), details: null, detailsState: 'none' as const });
    expect(withoutSiteDetails(none)).toBe(none);
  });

  it('healthFor strips the catalogue job (last run and 24 h site codes) for such a caller only, never the shared answer', () => {
    const shared = deepFreeze(health());
    const before = structuredClone(shared);
    expect(healthFor(shared, true)).toBe(shared);
    const scoped = healthFor(shared, false);
    const cat = scoped.jobs.find((j) => j.job === 'catalogue_sync')!;
    expect(cat.lastRun?.details).not.toHaveProperty('sites');
    expect(cat.lastRun?.details).not.toHaveProperty('linking');
    expect(cat.warnings24h.map((w) => w.code)).toEqual(['duplicate_ids']);
    // Other jobs are passed through unchanged.
    expect(scoped.jobs.find((j) => j.job === 'live_poll')).toBe(shared.jobs[1]);
    expect(shared).toEqual(before);
  });

  it('the health and runs routes apply it per caller, from one shared answer', async () => {
    const shared = deepFreeze(health());
    const frozenRun = deepFreeze(catalogueRun());
    const repo: AdminIntegrationsRepository = {
      health: vi.fn().mockResolvedValue(shared),
      runs: vi.fn().mockResolvedValue({ items: [frozenRun], next: null }),
      sources: vi.fn().mockResolvedValue([]),
    };
    const controller = new AdminIntegrationsController(repo);
    const query = { job: 'catalogue_sync', limit: 25 } as IntegrationRunsQuery;

    const scopedHealth = await controller.health(principal(false), { sourceSystem: 'datoms' });
    expect(scopedHealth.jobs[0]!.lastRun?.details).not.toHaveProperty('sites');
    const fullHealth = await controller.health(principal(true), { sourceSystem: 'datoms' });
    expect(fullHealth.jobs[0]!.lastRun?.details).toHaveProperty('sites');
    expect(fullHealth.jobs[0]!.lastRun?.details).toHaveProperty('linking');

    const scopedRuns = await controller.runs(principal(false), query);
    expect(scopedRuns.items[0]!.details).not.toHaveProperty('linking');
    const fullRuns = await controller.runs(principal(true), query);
    expect(fullRuns.items[0]!.details).toHaveProperty('sites');
  });
});
