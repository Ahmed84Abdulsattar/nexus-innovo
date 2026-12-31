import { readFileSync } from 'node:fs';
import {
  assetStateDetailsSchema,
  catalogueSyncDetailsSchema,
  eventsSyncDetailsSchema,
  livePollDetailsSchema,
} from '@nexus/shared';
import { createAutodeskFormaConnector } from '@nexus/connectors-autodesk-forma';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, type TestDatabase } from '@nexus/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fakeAutodesk,
  syntheticAccount,
  SYNTHETIC_SECRET,
} from '../../../packages/connectors/autodesk-forma/test/fake-autodesk.js';
import type { JobRunContext } from '../src/common/job-runner.js';
import { AUTODESK_ENV_NAMES, loadWorkerConfig } from '../src/config/env.js';
import { autodeskModelSource } from '../src/jobs/bim-source-sync/autodesk-model-source.js';
import { runBimSourceSync } from '../src/jobs/bim-source-sync/bim-source-sync.js';
import { workerBimSourceSyncSteps } from '../src/jobs/jobs.module.js';
import { formatRealRunSummary, readRealRunSummary } from './demo/real-run-summary.js';

/**
 * P2-25-PREP (Q830, Q834): the laptop demo's real-content mode, ready before the keys arrive. `pnpm demo:start --real`
 * gives the worker the five `AUTODESK_*` names from `.env.demo`; the worker then builds the Forma connector and runs
 * the PRODUCTION steps of `bim-source-sync` (jobs.module.ts `workerBimSourceSyncSteps`). Here the same config path and
 * the same steps run against the Autodesk test kit's fake HTTP (`fake-autodesk.ts`): no request leaves the test. The
 * run's call count, which the demo prints at the end of the start (Q527), is checked against the requests the fake
 * answered, and the kill switch (Q717) gives its own line.
 */

const repoRoot = new URL('../../../', import.meta.url);

/** The worker's environment as scripts/demo/lib.mjs `childEnvs` builds it for --real (the names; made-up values). */
const demoWorkerEnv = (shapeReader: 'true' | 'false'): Record<string, string> => {
  const account = syntheticAccount();
  return {
    APP_ENV: 'local',
    WORKER_DATABASE_URL: 'postgres://nexus_worker_local@localhost:5432/nexus_demo_real',
    DATOMS_LIVE: 'false',
    DATOMS_MAX_SHARE_CEILING: '0.1',
    LIVE_MODE: 'poll',
    AUTODESK_CLIENT_ID: account.clientId,
    AUTODESK_CLIENT_SECRET: account.clientSecret,
    AUTODESK_SERVICE_ACCOUNT_ID: account.serviceAccountId,
    AUTODESK_SERVICE_ACCOUNT_KEY_ID: account.keyId,
    AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: account.privateKey,
    AUTODESK_SHAPE_READER_ENABLED: shapeReader,
  };
};

describe('the demo and the worker agree on the Autodesk names (Q830)', () => {
  it('scripts/demo/lib.mjs AUTODESK_ACCOUNT_NAMES is the worker own list of five', () => {
    const lib = readFileSync(new URL('scripts/demo/lib.mjs', repoRoot), 'utf8');
    const block = /export const AUTODESK_ACCOUNT_NAMES = \[([^\]]*)\]/.exec(lib)?.[1] ?? '';
    const names = [...block.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);
    expect(names.sort()).toEqual([...AUTODESK_ENV_NAMES].sort());
  });

  it('scripts/demo/lib.mjs passes the OSS bucket and region names of P2-OSS (#61) to the worker', () => {
    // P2-OSS adds AUTODESK_OSS_BUCKETS and AUTODESK_OSS_REGION to the worker's env; a worker before it ignores them.
    // When #61 is on p2-main, compare with the worker's own names instead of this list.
    const lib = readFileSync(new URL('scripts/demo/lib.mjs', repoRoot), 'utf8');
    const block = /export const AUTODESK_OSS_NAMES = \[([^\]]*)\]/.exec(lib)?.[1] ?? '';
    expect([...block.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1])).toEqual([
      'AUTODESK_OSS_BUCKETS',
      'AUTODESK_OSS_REGION',
    ]);
  });

  it('the demo env builds the production steps; the shape fill only with AUTODESK_SHAPE_READER_ENABLED=true', () => {
    const fake = fakeAutodesk();
    for (const [flag, expected] of [
      ['false', ['levels-plans', 'model-sync']],
      ['true', ['levels-plans', 'model-sync', 'shape-fill']],
    ] as const) {
      const config = loadWorkerConfig(demoWorkerEnv(flag));
      const connector = createAutodeskFormaConnector(config.autodesk!.env, { fetch: fake.fetch });
      const steps = workerBimSourceSyncSteps(connector, config)!;
      expect(
        steps.afterVersions!.map((s) => s.name).filter((n) => expected.includes(n as never)),
      ).toEqual(expected);
    }
    expect(fake.calls).toHaveLength(0);
  });
});

describe('the live-DATOMS scan of --live-datoms reads details.mode of every DATOMS job (review M1, Q833)', () => {
  it('scripts/demo/lib.mjs DATOMS_RUN_JOBS are the DATOMS jobs, and each one writes mode live or fixtures', () => {
    const lib = readFileSync(new URL('scripts/demo/lib.mjs', repoRoot), 'utf8');
    const block = /export const DATOMS_RUN_JOBS = \[([^\]]*)\]/.exec(lib)?.[1] ?? '';
    const jobs = [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    const schemas = [
      livePollDetailsSchema,
      catalogueSyncDetailsSchema,
      assetStateDetailsSchema,
      eventsSyncDetailsSchema,
    ];
    expect(jobs).toEqual(schemas.map((schema) => schema.shape.job.value));
    for (const schema of schemas) {
      const accepts = (value: string) => schema.shape.mode.safeParse(value).success;
      expect([accepts('live'), accepts('fixtures'), accepts('recorded')]).toEqual([
        true,
        true,
        false,
      ]);
    }
  });
});

describe('demo:start --real: one production run against fake Autodesk, then its call count (PostgreSQL)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let db: Database;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    db = createDatabase({
      url: testDb.adminUrl,
      applicationName: 'test',
      sessionRole: 'nexus_worker',
      poolMax: 2,
    });
  });
  afterAll(async () => {
    await db?.destroy();
    await admin?.end();
    await testDb?.drop();
  });

  const context = (): JobRunContext => {
    const controller = new AbortController();
    return {
      signal: controller.signal,
      deadlineAt: Date.now() + 600_000,
      remainingMs: () => 600_000,
      timedOut: false,
      call: async (fn) => fn(controller.signal),
    };
  };

  it('runs the steps the worker runs, counts every request it made, and prints the count without a secret', async () => {
    const fake = fakeAutodesk();
    const config = loadWorkerConfig(demoWorkerEnv('false'));
    const connector = createAutodeskFormaConnector(config.autodesk!.env, {
      fetch: fake.fetch,
      sleep: () => Promise.resolve(),
    });
    const since = new Date(Date.now() - 1000);
    const outcome = await runBimSourceSync(
      {
        db,
        source: autodeskModelSource(connector),
        steps: workerBimSourceSyncSteps(connector, config)!,
        memory: { budgetRestored: false },
      },
      context(),
    );
    expect(outcome.status).toBe('ok');
    // Every request went to the fake: none to Autodesk.
    expect(fake.calls.length).toBeGreaterThan(0);

    const summary = await readRealRunSummary(db, since);
    expect(summary.killSwitchOff).toBe(false);
    expect(summary.run).toMatchObject({ status: 'ok' });
    // Q527: the run's count is the connector's requests to Autodesk's API (the token exchange is counted by the
    // sign-in's own budget, not here).
    expect({ apiCalls: summary.run!.apiCalls, reported: summary.run!.reportedCalls }).toEqual({
      apiCalls: fake.apiCalls().length,
      reported: fake.apiCalls().length,
    });
    const lines = formatRealRunSummary(summary, 600);
    expect(lines[0]).toMatch(
      new RegExp(`^First model-source run: ok, ${fake.apiCalls().length} calls to Autodesk`),
    );
    expect(lines.join('\n')).not.toContain(SYNTHETIC_SECRET);
    expect(lines.join('\n')).toMatch(/Q527/);
  });

  it('the kill switch off: the summary says so, and that no call was made', async () => {
    await admin.query(
      `UPDATE core.source_system SET enabled = false WHERE code = 'autodesk_forma'`,
    );
    try {
      const summary = await readRealRunSummary(db, new Date());
      expect(summary.killSwitchOff).toBe(true);
      expect(formatRealRunSummary(summary, 600)[0]).toMatch(
        /switched off .*Q717.*no call was made/,
      );
    } finally {
      await admin.query(
        `UPDATE core.source_system SET enabled = true WHERE code = 'autodesk_forma'`,
      );
    }
  });

  it('no finished run yet: the summary says it goes on in the background', async () => {
    const summary = await readRealRunSummary(db, new Date(Date.now() + 3_600_000));
    expect(summary.run).toBeUndefined();
    expect(formatRealRunSummary(summary, 30)[0]).toMatch(/had not finished after 30 s/);
  });
});
