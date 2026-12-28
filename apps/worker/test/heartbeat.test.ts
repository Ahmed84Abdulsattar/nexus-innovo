import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKER_HEARTBEAT_METRIC,
  WORKER_HEARTBEAT_MS,
  WorkerHeartbeat,
} from '../src/observability/heartbeat.js';
import { LoggingMetrics, type Metrics } from '../src/observability/metrics.js';
import { Scheduler } from '../src/scheduler/scheduler.js';

type Beat = [string, Record<string, string | number> | undefined];

function rig(state: { leader: boolean; running: string[] }) {
  const beats: Beat[] = [];
  const metrics: Metrics = { increment: (name, attributes) => void beats.push([name, attributes]) };
  const heartbeat = new WorkerHeartbeat({
    metrics,
    isLeader: () => state.leader,
    runningJobs: () => state.running,
  });
  return { beats, heartbeat };
}

describe('the worker heartbeat (Q292)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('beats at the start and then once a minute, with the leader state of that moment', () => {
    const state = { leader: false, running: [] as string[] };
    const { beats, heartbeat } = rig(state);
    heartbeat.start();
    expect(beats).toEqual([
      [WORKER_HEARTBEAT_METRIC, { leader: 'false', running: 0, uptimeSeconds: 0 }],
    ]);

    state.leader = true;
    state.running = ['live-poll'];
    vi.advanceTimersByTime(WORKER_HEARTBEAT_MS);
    expect(beats.at(-1)).toEqual([
      'nexus.worker.heartbeat',
      { leader: 'true', running: 1, uptimeSeconds: 60 },
    ]);

    // The lock is lost: the next line says so.
    state.leader = false;
    state.running = [];
    vi.advanceTimersByTime(9 * WORKER_HEARTBEAT_MS);
    expect(beats).toHaveLength(11);
    expect(beats.at(-1)?.[1]).toEqual({ leader: 'false', running: 0, uptimeSeconds: 600 });

    // Starting twice makes no second timer; stopping ends the lines.
    heartbeat.start();
    vi.advanceTimersByTime(WORKER_HEARTBEAT_MS);
    expect(beats).toHaveLength(12);
    heartbeat.stop();
    vi.advanceTimersByTime(10 * WORKER_HEARTBEAT_MS);
    expect(beats).toHaveLength(12);
  });

  it('never throws into the worker when the signal cannot be written', () => {
    const heartbeat = new WorkerHeartbeat({
      metrics: {
        increment: () => {
          throw new Error('log closed');
        },
      },
      isLeader: () => true,
      runningJobs: () => [],
    });
    expect(() => heartbeat.start()).not.toThrow();
    expect(() => vi.advanceTimersByTime(3 * WORKER_HEARTBEAT_MS)).not.toThrow();
    heartbeat.stop();
  });

  it('writes the log line in the form the alert query reads', async () => {
    const { Logger } = await import('@nestjs/common');
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const heartbeat = new WorkerHeartbeat({
      metrics: new LoggingMetrics(),
      isLeader: () => true,
      runningJobs: () => ['rollup', 'live-poll'],
    });
    heartbeat.beat();
    const line = String(log.mock.calls.at(-1)?.[0]);
    expect(line).toBe(
      '{"metric":"nexus.worker.heartbeat","value":1,"leader":"true","running":2,"uptimeSeconds":0}',
    );
    // infra/modules/alerts.bicep: Log contains "nexus.worker.heartbeat" and Log contains '"leader":"true"'.
    expect(line).toContain('nexus.worker.heartbeat');
    expect(line).toContain('"leader":"true"');
  });

  it('the scheduler names the jobs that are running', async () => {
    vi.useRealTimers();
    let release: () => void = () => undefined;
    const scheduler = new Scheduler({ ensureLeader: () => Promise.resolve(true) });
    scheduler.register({
      name: 'slow',
      runOnStart: false,
      intervalMs: () => 3_600_000,
      run: () => new Promise<void>((resolve) => (release = resolve)),
    });
    scheduler.register({
      name: 'idle',
      runOnStart: false,
      intervalMs: () => 3_600_000,
      run: () => Promise.resolve(),
    });
    expect(scheduler.runningJobs()).toEqual([]);
    const run = scheduler.runNow('slow');
    await vi.waitFor(() => expect(scheduler.runningJobs()).toEqual(['slow']));
    release();
    expect(await run).toBe('ran');
    expect(scheduler.runningJobs()).toEqual([]);
  });
});
