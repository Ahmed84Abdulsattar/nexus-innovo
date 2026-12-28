import type { Database } from '@nexus/db';
import { describe, expect, it } from 'vitest';
import type { ApiCallLog } from '../src/budget/api-call-store.js';
import type { WorkerConfig } from '../src/config/env.js';
import type { CatalogueSyncJob } from '../src/jobs/catalogue-sync.job.js';
import { LivePollJob } from '../src/jobs/live-poll.job.js';
import type {
  ModuleFreshnessOptions,
  ModuleFreshnessStep,
} from '../src/jobs/module-freshness.step.js';
import { WorkerConnector } from '../src/jobs/worker-connector.js';
import type { Metrics } from '../src/observability/metrics.js';
import type { PollOutcome } from '../src/poll/live-poller.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';

/** P2-03: the live poll job runs the module-freshness step after each tick. No database. */
describe('the live poll job and the module-freshness step', () => {
  function rig(status: PollOutcome, options: { paused?: boolean; throws?: Error } = {}) {
    const calls: { job: string; options: ModuleFreshnessOptions }[] = [];
    const order: string[] = [];
    const freshness = {
      runAfter: (job: string, options: ModuleFreshnessOptions) => {
        calls.push({ job, options });
        order.push('freshness');
        return Promise.resolve(null);
      },
    } as unknown as ModuleFreshnessStep;
    const connector = Object.assign(Object.create(WorkerConnector.prototype) as WorkerConnector, {
      sourceSystem: 'datoms',
      refreshBudgetShare: () => Promise.resolve(),
    });
    const job = new LivePollJob(
      {} as Database,
      connector,
      {} as Metrics,
      {} as SchedulerService,
      {} as CatalogueSyncJob,
      { appEnv: 'local' } as WorkerConfig,
      {} as ApiCallLog,
      'fixtures',
      options.paused ? ({ paused: true, remainingMs: 1000 } as never) : undefined,
      freshness,
    );
    const details = {
      requestMode: 'ids',
      requested: 0,
      rows: 0,
      written: 0,
      unchanged: 0,
      unknownIds: 0,
      slowdown: 1,
      durationMs: 1,
    };
    (job as unknown as { poller: unknown }).poller = {
      run: () => {
        order.push('poll');
        if (options.throws) return Promise.reject(options.throws);
        return Promise.resolve({ status, details });
      },
    };
    return { job, calls, order };
  }

  it('after a poll that read the source, the step runs and marks the feed as checked', async () => {
    const { job, calls, order } = rig('ok');
    const signal = new AbortController().signal;
    await job.run(signal);
    expect(order).toEqual(['poll', 'freshness']);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.job).toBe('live_poll');
    expect(calls[0]?.options.checkedSource).toBe('datoms');
    expect(calls[0]?.options.signal).toBe(signal);
  });

  it.each(['partial', 'skipped', 'failed'] as const)(
    'after a %s poll the step still runs, without marking the feed as checked',
    async (status) => {
      const { job, calls } = rig(status);
      await job.run(new AbortController().signal);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.options.checkedSource).toBeNull();
    },
  );

  it('a paused tick calls no poll, and the step still runs', async () => {
    const { job, calls, order } = rig('ok', { paused: true });
    await job.run(new AbortController().signal);
    expect(order).toEqual(['freshness']);
    expect(calls[0]?.options.checkedSource).toBeNull();
  });

  it('a tick whose poll throws still runs the step, and the error still reaches the scheduler', async () => {
    const { job, calls, order } = rig('ok', { throws: new Error('poll broke') });
    await expect(job.run(new AbortController().signal)).rejects.toThrow('poll broke');
    expect(order).toEqual(['poll', 'freshness']);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options.checkedSource).toBeNull();
  });
});
