import type { SourceEventPage } from '@nexus/connectors-core';
import { createDatomsConnector, type DatomsConnectorHandle } from '@nexus/connectors-datoms';
import { describe, expect, it } from 'vitest';
import type { WorkerConfig } from '../src/config/env.js';
import { LivePollJob } from '../src/jobs/live-poll.job.js';
import { WorkerConnector } from '../src/jobs/worker-connector.js';
import type { Database } from '@nexus/db';
import type { Metrics } from '../src/observability/metrics.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';
import type { CatalogueSyncJob } from '../src/jobs/catalogue-sync.job.js';
import type { ApiCallLog } from '../src/budget/api-call-store.js';

/**
 * D21-03b security review M4: the live poll's adaptive slow-down reads the `bulk` group only. A busy events quota
 * (its own budget group, ADR 0015) must never stretch the 60 s poll interval.
 */

const WINDOW = {
  from: new Date('2026-10-18T00:00:00.000Z'),
  to: new Date('2026-10-18T12:00:00.000Z'),
};

async function readWindow(handle: DatomsConnectorHandle): Promise<number> {
  let calls = 0;
  for await (const page of handle.connector.readEvents!(WINDOW, {})) {
    calls += (page as SourceEventPage).attempts;
  }
  return calls;
}

/** A WorkerConnector over a fixture-mode DATOMS handle at share 1 (events: 30 calls per 5 minutes). */
async function rig() {
  let handle: DatomsConnectorHandle | undefined;
  const c = new WorkerConnector(
    () => Promise.resolve(1),
    (maxShare) => (handle = createDatomsConnector({ env: {}, maxShare, maxShareCeiling: 1 })),
    { warn() {} },
    1,
  );
  await c.refreshBudgetShare('live_poll');
  await c.listAssets();
  return { c, handle: handle! };
}

describe('M4: events usage never slows the live poll', () => {
  it('with the events group at 85% of its 5-minute window, the bulk factor stays 1', async () => {
    const { c, handle } = await rig();
    // The synthetic window is 2 pages: 13 reads are 26 of 30 calls (87%, above the 80% slow-down, below the 90% skip).
    let calls = 0;
    for (let i = 0; i < 13; i++) calls += await readWindow(handle);
    expect(calls).toBe(26);
    const used = handle.usage().find((u) => u.name === 'events-requests-5m')!;
    expect(used.used / used.cap).toBeGreaterThanOrEqual(0.85);
    expect(await c.slowdownFactor('events')).toBeGreaterThan(1);
    expect(await c.slowdownFactor('bulk')).toBe(1);
  });

  it('the live poll job asks the connector for the bulk factor', async () => {
    const asked: unknown[] = [];
    const connector = Object.assign(Object.create(WorkerConnector.prototype) as WorkerConnector, {
      sourceSystem: 'datoms',
      slowdownFactor: (group?: unknown) => {
        asked.push(group);
        return Promise.resolve(1 as const);
      },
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
    );
    const deps = (job.poller as unknown as { deps: { slowdown: () => Promise<number> } }).deps;
    expect(await deps.slowdown()).toBe(1);
    expect(asked).toEqual(['bulk']);
  });
});
