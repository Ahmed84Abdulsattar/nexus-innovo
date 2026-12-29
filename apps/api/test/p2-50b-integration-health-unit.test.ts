import 'reflect-metadata';
import {
  integrationHealthSchema,
  integrationRunSchema,
  type IntegrationHealth,
  type IntegrationRun,
} from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import {
  healthFor,
  withoutSiteDetails,
  withoutSourceProjectDetails,
} from '../src/modules/admin-integrations/admin-integrations.controller.js';
import {
  cutNotShown,
  detailsOf,
  healthDetailsMaxChars,
  sourceOf,
} from '../src/modules/admin-integrations/admin-integrations.repository.js';

/** P2-50b: the size limit of a run's details, and what a caller without all projects is not given (Q671, Q672). */
const PROJECT = '00000000-0000-4000-8000-00000000e001';
const line = (name: string) => ({
  kind: 'floor_plan',
  projectId: PROJECT,
  name,
  reason: 'no_view_for_level',
});
const written = { seen: 0, inserted: 0, updated: 0, retired: 0, revived: 0 };
const bimDetails = (notShown: unknown[], extra: Record<string, unknown> = {}) => ({
  job: 'bim_source_sync',
  projects: { ...written, listed: false, complete: false },
  walks: { ...written, due: 0, done: 0, complete: 0, left: 0 },
  versions: { ...written, files: 0, read: 0, left: 0 },
  steps: [],
  calls: 0,
  warnings: [
    { code: 'model_files_failed', count: 1 },
    { code: 'source_project_ambiguous', kept: 'urn:kept', others: ['urn:other'] },
  ],
  notShown,
  notShownCount: notShown.length,
  notShownTruncated: false,
  ...extra,
});

function run(details: Record<string, unknown>): IntegrationRun {
  return integrationRunSchema.parse({
    id: '7',
    job: details['job'],
    status: 'partial',
    startedAt: '2026-12-29T08:00:00.000Z',
    finishedAt: '2026-12-29T08:00:01.000Z',
    durationMs: 1000,
    itemsRead: 0,
    itemsWritten: 0,
    apiCalls: 0,
    creditsUsed: 0,
    lagSeconds: null,
    error: null,
    detailsState: 'ok',
    details,
  });
}

describe('the details of a run in an answer (P2-50b, Q671)', () => {
  it('reads the model source job from its own source system', () => {
    expect(sourceOf('bim_source_sync')).toBe('autodesk_forma');
    expect(sourceOf('live_poll')).toBe('datoms');
    expect(sourceOf('rollup')).toBe('nexus');
    expect(healthDetailsMaxChars('bim_source_sync')).toBe(100_000);
    expect(healthDetailsMaxChars('catalogue_sync')).toBe(20_000);
  });

  it('passes details that fit as they are', () => {
    const details = bimDetails([line('B1')]);
    expect(detailsOf({ job: 'bim_source_sync', details })).toEqual({ details, detailsState: 'ok' });
  });

  it('cuts a notShown list from its end to the limit, exactly, and keeps the real count', () => {
    const lines = Array.from({ length: 200 }, (_, i) => line(`Floor ${i} ${'é"\\'.repeat(60)}`));
    const details = bimDetails(lines);
    for (const max of [5_000, 20_000, 60_000]) {
      const cut = cutNotShown(details, max)!;
      const size = JSON.stringify(cut).length;
      expect(size).toBeLessThanOrEqual(max);
      const kept = cut['notShown'] as unknown[];
      expect(kept).toEqual(lines.slice(0, kept.length));
      // One more line would not have fitted.
      const more = { ...cut, notShown: lines.slice(0, kept.length + 1) };
      expect(JSON.stringify(more).length).toBeGreaterThan(max);
      expect(cut['notShownCount']).toBe(200);
      expect(cut['notShownTruncated']).toBe(true);
    }
    expect(detailsOf({ job: 'bim_source_sync', details }, 20_000).detailsState).toBe('ok');
  });

  it('is too_large only when the details do not fit with no line, or have no list to cut', () => {
    const details = bimDetails([line('B1')]);
    expect(cutNotShown(details, 100)).toBeNull();
    expect(detailsOf({ job: 'bim_source_sync', details }, 100)).toEqual({
      details: null,
      detailsState: 'too_large',
    });
    // A job with no notShown list is not cut.
    expect(cutNotShown({ job: 'x', warnings: [] }, 5)).toBeNull();
  });

  it('counts the whole list when the worker wrote no count', () => {
    const { notShownCount: _count, ...details } = bimDetails([line('a'), line('b'), line('c')]);
    void _count;
    const cut = cutNotShown(details, JSON.stringify(details).length - 1)!;
    expect(cut['notShownCount']).toBe(3);
    expect(cut['notShown']).toHaveLength(2);
  });
});

describe('a caller without all projects (P2-50b, Q672)', () => {
  it('keeps the counts and loses the list and the source project warnings', () => {
    const full = run(bimDetails([line('B1')]));
    const scoped = withoutSourceProjectDetails(full);
    expect(scoped.details).not.toHaveProperty('notShown');
    expect(scoped.details).toMatchObject({ notShownCount: 1, notShownTruncated: false });
    expect(scoped.details!.warnings!.map((w) => w.code)).toEqual(['model_files_failed']);
    // The same through the rule of the run list, and the shared answer is not changed.
    expect(withoutSiteDetails(full)).toEqual(scoped);
    expect(full.details).toHaveProperty('notShown');
  });

  it('the health answer applies it to the model source job, and gives all of it to an all-projects caller', () => {
    const lastRun = run(bimDetails([line('B1')]));
    const health: IntegrationHealth = integrationHealthSchema.parse({
      generatedAt: '2026-12-29T08:00:02.000Z',
      sourceSystem: 'autodesk_forma',
      jobs: [
        {
          job: 'bim_source_sync',
          lastRun,
          lastSuccessAt: null,
          lastCompletedAt: '2026-12-29T08:00:01.000Z',
          runs24h: 1,
          failed24h: 0,
          partial24h: 1,
          skipped24h: 0,
          lag: null,
          rollup: null,
          warnings24h: [
            { code: 'source_project_ambiguous', runs: 1, lastSeenAt: '2026-12-29T08:00:00.000Z' },
            { code: 'model_files_failed', runs: 1, lastSeenAt: '2026-12-29T08:00:00.000Z' },
          ],
        },
      ],
      budget: { windows: [], configuredShare: null, lastCallAt: null, latestRateLimit: null },
      linkTodos: [],
    });
    expect(healthFor(health, true)).toBe(health);
    const job = healthFor(health, false).jobs[0]!;
    expect(job.lastRun!.details).not.toHaveProperty('notShown');
    expect(job.warnings24h.map((w) => w.code)).toEqual(['model_files_failed']);
  });
});
