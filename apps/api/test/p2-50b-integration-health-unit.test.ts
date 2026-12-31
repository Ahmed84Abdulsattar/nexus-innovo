import 'reflect-metadata';
import {
  RUN_DETAILS_MAX_CHARS,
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
  notShownRunOf,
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

  it('keeps the counted lines with no project first, then fills with the others (Q703)', () => {
    const counted = {
      kind: 'source_project',
      projectId: null,
      name: null,
      reason: 'no_project_code_match',
      count: 250,
    };
    const zones = { kind: 'zone', projectId: null, name: null, reason: 'unknown_level', count: 7 };
    const lines = [
      ...Array.from({ length: 199 }, (_, i) => line(`Floor ${i} ${'x'.repeat(200)}`)),
      counted,
    ];
    const details = bimDetails(lines);
    expect(JSON.stringify(details).length).toBeGreaterThan(RUN_DETAILS_MAX_CHARS);
    const cut = detailsOf({ job: 'bim_source_sync', details }, RUN_DETAILS_MAX_CHARS);
    expect(cut.detailsState).toBe('ok');
    const kept = (cut.details as Record<string, unknown>)['notShown'] as unknown[];
    expect(JSON.stringify(cut.details).length).toBeLessThanOrEqual(RUN_DETAILS_MAX_CHARS);
    // The counted line stays, last as the worker wrote it; the named lines are the first ones that fit.
    expect(kept.at(-1)).toEqual(counted);
    expect(kept.slice(0, -1)).toEqual(lines.slice(0, kept.length - 1));
    expect(kept.length).toBeLessThan(lines.length);
    expect((cut.details as Record<string, unknown>)['notShownCount']).toBe(200);
    // Two counted lines in the worker's order, both kept; a limit with room for them alone keeps only them.
    const two = bimDetails([...lines.slice(0, 50), zones, counted]);
    const onlyCounted = { ...two, notShown: [zones, counted], notShownTruncated: true };
    const tight = cutNotShown(two, JSON.stringify(onlyCounted).length)!;
    expect(tight['notShown']).toEqual([zones, counted]);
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
      enabled: true,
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
          notShownRun: {
            id: '7',
            startedAt: '2026-12-29T07:00:00.000Z',
            notShown: [line('B2')],
            notShownCount: 1,
            notShownTruncated: false,
          },
        },
      ],
      budget: null,
      linkTodos: [],
    });
    expect(healthFor(health, true)).toBe(health);
    const job = healthFor(health, false).jobs[0]!;
    expect(job.lastRun!.details).not.toHaveProperty('notShown');
    expect(job.warnings24h.map((w) => w.code)).toEqual(['model_files_failed']);
    // The older run's list too (Q675): its run and counts stay, its lines go.
    expect(job.notShownRun).toEqual({
      id: '7',
      startedAt: '2026-12-29T07:00:00.000Z',
      notShownCount: 1,
      notShownTruncated: false,
    });
  });
});

describe('notShownRunOf: the list of an older run when the newest has none (Q675)', () => {
  const row = (id: string, details: unknown) => ({
    id,
    job: 'bim_source_sync',
    status: 'partial',
    started_at: new Date('2026-12-29T07:00:00.000Z'),
    finished_at: null,
    duration_ms: null,
    items_read: 0,
    items_written: 0,
    api_calls: 0,
    credits_used: '0',
    lag_seconds: null,
    error: null,
    details,
  });

  it('is null with no such run, and when that run is the newest run (its list is in lastRun)', () => {
    expect(notShownRunOf(undefined, '9')).toBeNull();
    expect(notShownRunOf(row('9', bimDetails([line('B1')])), '9')).toBeNull();
  });

  it('answers the older run with its list and counts', () => {
    expect(notShownRunOf(row('7', bimDetails([line('B1'), line('B2')])), '9')).toEqual({
      id: '7',
      startedAt: '2026-12-29T07:00:00.000Z',
      notShown: [line('B1'), line('B2')],
      notShownCount: 2,
      notShownTruncated: false,
    });
    // With no newest run at all (the 92 days hold only this one) it is answered too.
    expect(notShownRunOf(row('7', bimDetails([line('B1')])), null)?.id).toBe('7');
  });

  it('is cut like lastRun, keeps the real count, and is null for details it cannot answer', () => {
    const lines = Array.from({ length: 50 }, (_, i) => line(`L${i}`));
    const cut = notShownRunOf(row('7', bimDetails(lines)), '9', 2_000)!;
    expect(cut.notShown!.length).toBeGreaterThan(0);
    expect(cut.notShown!.length).toBeLessThan(50);
    expect([cut.notShownCount, cut.notShownTruncated]).toEqual([50, true]);
    expect(notShownRunOf(row('7', { job: 'live_poll' }), '9')).toBeNull();
    expect(notShownRunOf(row('7', bimDetails([line('B1')])), '9', 10)).toBeNull();
  });
});
