import type { Database } from '@nexus/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASSET_STATE_JOB_NAME, AssetStateJob } from '../src/jobs/asset-state.job.js';
import type { CatalogueSyncJob } from '../src/jobs/catalogue-sync.job.js';
import type { WorkerConnector } from '../src/jobs/worker-connector.js';
import { DEFAULT_ASSET_LIST_SECONDS, MIN_ASSET_LIST_SECONDS } from '../src/poll/poll-settings.js';
import { Scheduler, type ScheduledJob } from '../src/scheduler/scheduler.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';

/**
 * D21-02 (Q54): the asset status is read every 60 s, and the run after a catalogue sync is an EARLY run (at least
 * 60 s after the last start), so a regular walk and the post-catalogue walk never fall in the same minute as the
 * catalogue walk (each costs one Asset List request per 1,000 assets, 60 per minute per key and organisation).
 */
describe('D21-02: the asset-state cadence', () => {
  it('defaults to 60 s, never faster', () => {
    expect(DEFAULT_ASSET_LIST_SECONDS).toBe(60);
    expect(MIN_ASSET_LIST_SECONDS).toBe(60);
  });

  function build() {
    const registered: ScheduledJob[] = [];
    const early: string[] = [];
    const now: string[] = [];
    const listeners: (() => void)[] = [];
    const scheduler = {
      register: (job: ScheduledJob) => registered.push(job),
      requestEarly: (name: string) => {
        early.push(name);
        return 'started';
      },
      runNow: (name: string) => {
        now.push(name);
        return Promise.resolve('ran');
      },
    } as unknown as SchedulerService;
    const catalogue = {
      onCompleted: (l: () => void) => listeners.push(l),
    } as unknown as CatalogueSyncJob;
    const failingDb = {
      selectFrom: () => {
        throw new Error('no database');
      },
    } as unknown as Database;
    const job = new AssetStateJob(
      failingDb,
      {} as WorkerConnector,
      scheduler,
      catalogue,
      'fixtures',
    );
    job.onModuleInit();
    return { registered, early, now, listeners };
  }

  it('registers a 60 s early gap and a 60 s fallback interval', async () => {
    const { registered } = build();
    const spec = registered.find((j) => j.name === ASSET_STATE_JOB_NAME)!;
    expect(spec.minEarlyGapMs).toBe(60_000);
    expect(spec.runOnStart).toBe(false);
    expect(await spec.intervalMs()).toBe(60_000); // the setting cannot be read: the 60 s default
  });

  it('a finished catalogue sync asks for an early run, not an immediate one', () => {
    const { listeners, early, now } = build();
    for (const l of listeners) l();
    expect(early).toEqual([ASSET_STATE_JOB_NAME]);
    expect(now).toEqual([]);
  });

  describe('with the real scheduler', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('an early run right after a regular walk waits for the rest of the 60 s gap', async () => {
      const starts: number[] = [];
      const scheduler = new Scheduler({ ensureLeader: () => Promise.resolve(true) });
      scheduler.register({
        name: ASSET_STATE_JOB_NAME,
        runOnStart: false,
        minEarlyGapMs: MIN_ASSET_LIST_SECONDS * 1000,
        intervalMs: () => 60_000,
        run: () => {
          starts.push(Date.now());
          return Promise.resolve();
        },
      });
      const t0 = Date.now();
      await scheduler.runNow(ASSET_STATE_JOB_NAME); // a regular walk
      expect(scheduler.requestEarly(ASSET_STATE_JOB_NAME)).toBe('deferred'); // the catalogue just finished
      await vi.advanceTimersByTimeAsync(59_000);
      expect(starts).toEqual([t0]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(starts).toEqual([t0, t0 + 60_000]);
      scheduler.stop();
    });
  });
});
