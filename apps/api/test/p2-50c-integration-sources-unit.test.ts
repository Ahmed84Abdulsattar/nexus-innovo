import 'reflect-metadata';
import {
  INTEGRATION_SOURCE_CODE_MAX,
  INTEGRATION_SOURCE_NAME_MAX,
  integrationSourceListSchema,
  integrationSourceSchema,
  type IntegrationSource,
} from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import { REQUIRE_PERMISSION_KEY } from '../src/common/auth/decorators.js';
import { TooManyRequestsException } from '../src/common/rate-limit/rate-limit.js';
import { AdminIntegrationsController } from '../src/modules/admin-integrations/admin-integrations.controller.js';
import {
  newestRunPerSource,
  type AdminIntegrationsRepository,
  type SourceJobRunRow,
} from '../src/modules/admin-integrations/admin-integrations.repository.js';

/** P2-50c: the source list (Q691). Its order of "newest", its shape, its guard and its rate limit. */
const run = (
  owner: string,
  job: string,
  at: string,
  id: string,
  status = 'ok',
): SourceJobRunRow => ({
  owner,
  job,
  status,
  started_at: new Date(at),
  id,
});

describe('newestRunPerSource', () => {
  it('takes the newest start of each source, then the larger id, as `started_at DESC, id DESC`', () => {
    const rows = [
      run('datoms', 'live_poll', '2026-12-30T08:00:00Z', '9'),
      run('datoms', 'maintenance', '2026-12-30T08:05:00Z', '3', 'failed'),
      run('autodesk_forma', 'bim_source_sync', '2026-12-30T07:00:00Z', '5', 'running'),
      // One start time: a bigint as text compares by length first ('10' is larger than '9').
      run('other', 'live_poll', '2026-12-30T06:00:00Z', '9'),
      run('other', 'asset_state', '2026-12-30T06:00:00Z', '10'),
      run('other', 'rollup', '2026-12-30T06:00:00Z', '1'),
    ];
    const newest = newestRunPerSource(rows);
    expect(newest.get('datoms')).toMatchObject({ job: 'maintenance', status: 'failed' });
    expect(newest.get('autodesk_forma')).toMatchObject({ status: 'running' });
    expect(newest.get('other')).toMatchObject({ job: 'asset_state', id: '10' });
    // The order of the rows does not matter.
    expect(newestRunPerSource([...rows].reverse())).toEqual(newest);
    expect(newestRunPerSource([]).size).toBe(0);
  });
});

describe('the source list schema', () => {
  const item: IntegrationSource = {
    sourceSystem: 'autodesk_forma',
    sourceName: 'A model source',
    enabled: false,
    jobs: ['bim_source_sync'],
    lastRun: { job: 'bim_source_sync', status: 'partial', startedAt: '2026-12-30T08:00:00.000Z' },
  };

  it('carries the stored status, never a yes or no, and no job that is not a run job', () => {
    expect(INTEGRATION_SOURCE_CODE_MAX).toBe(60);
    expect(
      integrationSourceSchema.safeParse({ ...item, sourceSystem: 'x'.repeat(60) }).success,
    ).toBe(true);
    expect(integrationSourceSchema.parse(item)).toEqual(item);
    expect(integrationSourceSchema.parse({ ...item, jobs: [], lastRun: null })).toMatchObject({
      jobs: [],
      lastRun: null,
    });
    for (const bad of [
      { ...item, lastRun: { ...item.lastRun, status: 'good' } },
      { ...item, jobs: ['bim_check'] },
      { ...item, sourceName: 'x'.repeat(INTEGRATION_SOURCE_NAME_MAX + 1) },
      // The code limit is the health query's 60 (review N2).
      { ...item, sourceSystem: 'x'.repeat(INTEGRATION_SOURCE_CODE_MAX + 1) },
      { sourceSystem: 'datoms', sourceName: 'A source', enabled: true },
    ]) {
      expect(integrationSourceSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('GET /v1/admin/integrations/sources (controller)', () => {
  const items: IntegrationSource[] = [
    {
      sourceSystem: 'datoms',
      sourceName: 'A source',
      enabled: true,
      jobs: ['live_poll'],
      lastRun: null,
    },
  ];
  const repository = {
    health: () => Promise.resolve(null),
    runs: () => Promise.resolve({ items: [], next: null }),
    sources: () => Promise.resolve(items),
  } satisfies AdminIntegrationsRepository;
  const authOf = (userId: string) => ({ userId, access: { allProjects: true } }) as never;
  const auth = authOf('u1');

  it('needs admin.integrations, like health and runs', () => {
    const proto = AdminIntegrationsController.prototype;
    for (const method of ['sources', 'health', 'runs'] as const) {
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, proto[method]), method).toEqual([
        'admin.integrations',
      ]);
    }
  });

  it('answers the repository list, and has its own per-user limit of 30 a minute', async () => {
    const controller = new AdminIntegrationsController(repository);
    const answer = await controller.sources(auth);
    expect(integrationSourceListSchema.parse(answer)).toEqual({ items });
    for (let i = 1; i < 30; i += 1) await controller.sources(auth);
    await expect(controller.sources(auth)).rejects.toBeInstanceOf(TooManyRequestsException);
    // Another user keeps a budget of their own.
    await expect(controller.sources(authOf('u2'))).resolves.toBeDefined();
  });
});
