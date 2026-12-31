import {
  RequestBudget,
  type DailyFactConnector,
  type SourceDailyFactPage,
} from '@nexus/connectors-core';
import {
  SYNTHETIC_TRIPS_SUMMARY,
  SyntheticDailyFactConnector,
  dailyFactReadViolations,
  drain,
  tripDaysFromSummary,
} from '@nexus/connectors-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolatedJob, type JobRunResult } from '../src/common/job-runner.js';

/**
 * P2-04: the parts together, as the jobs of P2-14, P2-18 and P2-28 will use them. A worker test imports the kit
 * through the package entry (`@nexus/connectors-core/testing`), reads a synthetic connector inside an isolated job,
 * and asks a `RequestBudget` before every read. No network, no database.
 */

const WINDOW = { fromDay: '2026-01-10', toDay: '2026-01-11' };
const alive = new AbortController().signal;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-11T09:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

/** The smallest daily facts job: one budgeted, timed read per site; a day is kept only when it is complete. */
function job(connector: DailyFactConnector, budget: RequestBudget<'summary'>, sites: string[]) {
  const kept = new Map<string, number>();
  const skipped: string[] = [];
  const results: JobRunResult[] = [];
  const scheduled = isolatedJob({
    name: 'daily-facts-sync:test',
    intervalMs: () => 60 * 60_000,
    maxRunMs: () => 60_000,
    callTimeoutMs: 10_000,
    onResult: (r) => void results.push(r),
    run: async (ctx) => {
      for (const siteExternalId of sites) {
        if (ctx.signal.aborted) break;
        try {
          await budget.acquire('summary', { signal: ctx.signal });
        } catch (error) {
          if ((error as Error).name !== 'RequestBudgetExceededError') throw error;
          skipped.push(siteExternalId);
          continue;
        }
        let pages: SourceDailyFactPage[];
        try {
          pages = await ctx.call((signal) =>
            drain(connector.readDailyFacts({ ...WINDOW, siteExternalId }, { signal })),
          );
        } catch (error) {
          if ((error as Error).name !== 'JobCallTimeoutError') throw error;
          skipped.push(siteExternalId);
          continue; // a slow site changes nothing that is stored; the next site is still read
        }
        for (const day of pages.flatMap((p) => p.completedDays)) {
          const facts = pages
            .flatMap((p) => p.facts)
            .filter((f) => f.siteExternalId === day.siteExternalId && f.day === day.day);
          kept.set(
            `${day.siteExternalId} ${day.day}`,
            facts.reduce((sum, f) => sum + f.value, 0),
          );
        }
      }
    },
  });
  return { scheduled, kept, skipped, results };
}

const connector = (): SyntheticDailyFactConnector =>
  new SyntheticDailyFactConnector({
    moduleKey: 'trips',
    days: tripDaysFromSummary(SYNTHETIC_TRIPS_SUMMARY),
  });

describe('the kit, the budget and the job runner together', () => {
  it('the kit loads through the package entry in a worker test, and its contract checks run here too', async () => {
    const pages = await drain(connector().readDailyFacts(WINDOW));
    expect(dailyFactReadViolations(pages, { moduleKey: 'trips', window: WINDOW })).toEqual([]);
  });

  it('a job keeps complete days only, including an empty day the source reported', async () => {
    const budget = new RequestBudget({ classes: { summary: { perMinute: 10 } } });
    const j = job(connector(), budget, ['syn-site-a', 'syn-site-b']);
    await j.scheduled.run(alive);
    expect(Object.fromEntries(j.kept)).toEqual({
      'syn-site-a 2026-01-10': 33,
      'syn-site-a 2026-01-11': 3,
      'syn-site-b 2026-01-10': 0, // reported empty: a zero, not a gap
    });
    expect(j.results.map((r) => r.status)).toEqual(['completed']);
    expect(budget.usage('summary').lastMinute).toBe(2);
  });

  it('a source that hangs on one site costs one call timeout, and the other site is still read', async () => {
    const real = connector();
    const hanging: DailyFactConnector = {
      sourceSystem: real.sourceSystem,
      moduleKey: real.moduleKey,
      health: (o) => real.health(o),
      readDailyFacts: (window, options) =>
        window.siteExternalId === 'syn-site-a'
          ? { [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }) }
          : real.readDailyFacts(window, options),
    };
    const budget = new RequestBudget({ classes: { summary: { perMinute: 10 } } });
    const j = job(hanging, budget, ['syn-site-a', 'syn-site-b']);
    const running = j.scheduled.run(alive);
    await vi.advanceTimersByTimeAsync(10_000);
    await running;
    expect(j.skipped).toEqual(['syn-site-a']);
    expect(Object.fromEntries(j.kept)).toEqual({ 'syn-site-b 2026-01-10': 0 });
    expect(j.results).toEqual([
      expect.objectContaining({ status: 'completed', durationMs: 10_000 }),
    ]);
  });

  it('a used-up budget skips the read and never calls the source', async () => {
    const source = connector();
    const budget = new RequestBudget({ classes: { summary: { perMinute: 1 } } });
    const j = job(source, budget, ['syn-site-a', 'syn-site-b']);
    await j.scheduled.run(alive);
    expect(j.skipped).toEqual(['syn-site-b']);
    expect(source.reads).toEqual([{ ...WINDOW, siteExternalId: 'syn-site-a' }]);

    // After a 429 with Retry-After the class is paused: the next run reads nothing at all.
    budget.noteRateLimited('summary', '120');
    await vi.advanceTimersByTimeAsync(61_000);
    const again = job(source, budget, ['syn-site-a']);
    await again.scheduled.run(alive);
    expect(again.skipped).toEqual(['syn-site-a']);
    expect(source.reads).toHaveLength(1);
  });
});
