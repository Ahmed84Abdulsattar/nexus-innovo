import {
  runCatalogueSync,
  type SourceReading,
  type SourceReadingBatch,
} from '@nexus/connectors-core';
import { createDatomsConnector } from '@nexus/connectors-datoms';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, type TestDatabase } from '@nexus/db/testing';
import type { LivePollWarning } from '@nexus/shared';
import { sql } from 'kysely';
import pg from 'pg';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';
import { LivePoller, type LivePollerDeps } from '../src/poll/live-poller.js';
import { PollStore } from '../src/poll/poll-store.js';

/** A database as the worker sees it (role nexus_worker), plus an admin client for assertions. */
export interface DbRig {
  testDb: TestDatabase;
  admin: pg.Client;
  db: Database;
  close: () => Promise<void>;
}

export async function makeDbRig(): Promise<DbRig> {
  const testDb = await createTestDatabase({ seed: true });
  const admin = new pg.Client({ connectionString: testDb.adminUrl });
  await admin.connect();
  const db = createDatabase({
    url: testDb.adminUrl,
    applicationName: 'test',
    sessionRole: 'nexus_worker',
    poolMax: 4,
  });
  return {
    testDb,
    admin,
    db,
    close: async () => {
      await db.destroy();
      await admin.end();
      await testDb.drop();
    },
  };
}

/** Loads the 22 fixture assets through the real catalogue path (typed from their DATOMS category). */
export async function seedFixtureCatalogue(db: Database): Promise<void> {
  const { connector } = createDatomsConnector({
    env: { DATOMS_LIVE: 'false' },
    maxShare: 0.1,
    maxShareCeiling: 0.1,
  });
  await runCatalogueSync({
    connector,
    repo: new KyselyCatalogueRepository(db),
    settings: (await loadCatalogueSettings(db)).retire,
  });
  // The asset-state job writes the DATOMS category id; tests use DG Set (18), which the seed lists as reviewed and
  // not withheld, so positions are kept (Q55, Q71).
  await sql`UPDATE core.asset SET source_type_id = '18'`.execute(db);
}

export const reading = (
  externalAssetId: string,
  ts: Date,
  values: Record<string, unknown>,
  nulls: string[] = [],
): SourceReading => ({
  externalAssetId,
  ts,
  values,
  seenKeys: [...Object.keys(values), ...nulls],
});

export interface FakeConnector {
  sourceSystem: string;
  readLatest: LivePollerDeps['connector']['readLatest'];
  scopes: unknown[];
}

/** A connector that serves the given batches (one array per call of `readLatest`). */
export function fakeConnector(
  script: (
    call: number,
    scope: unknown,
    signal?: AbortSignal,
  ) => SourceReadingBatch[] | Promise<SourceReadingBatch[]>,
): FakeConnector {
  const scopes: unknown[] = [];
  return {
    sourceSystem: 'datoms',
    scopes,
    readLatest(scope, options) {
      scopes.push(scope);
      const call = scopes.length;
      return (async function* () {
        for (const b of await script(call, scope, options?.signal)) yield b;
      })();
    },
  };
}

export const batch = (
  readings: SourceReading[],
  extra: Partial<SourceReadingBatch> = {},
): SourceReadingBatch => ({
  readings,
  noData: [],
  invalid: [],
  ...extra,
});

export interface PollerRig {
  poller: LivePoller;
  store: PollStore;
  clock: { t: number };
  warnings: LivePollWarning[];
  early: number[];
  logs: string[];
}

export function makePoller(
  db: Database,
  connector: LivePollerDeps['connector'],
  over: Partial<LivePollerDeps> = {},
  clock = { t: Date.now() },
): PollerRig {
  const warnings: LivePollWarning[] = [];
  const early: number[] = [];
  const logs: string[] = [];
  const store = new PollStore(db, 'datoms', () => clock.t);
  const poller = new LivePoller({
    db,
    store,
    connector,
    mode: 'fixtures',
    appEnv: 'local',
    slowdown: () => Promise.resolve(1),
    usage: () => ({ bulkCalls: 0, bulkCredits: 0 }),
    requestEarlyCatalogue: (n) => early.push(n),
    onWarning: (w) => warnings.push(w),
    log: {
      log: (m) => logs.push(m),
      warn: (m) => logs.push(m),
      error: (m) => logs.push(m),
    },
    now: () => clock.t,
    ...over,
  });
  return { poller, store, clock, warnings, early, logs };
}

export async function setSetting(admin: pg.Client, key: string, value: unknown): Promise<void> {
  await admin.query(
    `INSERT INTO core.setting (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, JSON.stringify(value)],
  );
}

export async function lastRun(admin: pg.Client, job = 'live_poll') {
  const r = await admin.query<{
    status: string;
    details: Record<string, unknown> | null;
    error: Record<string, unknown> | null;
    items_read: number;
    items_written: number;
    lag_seconds: number | null;
  }>(
    `SELECT status, details, error, items_read, items_written, lag_seconds
     FROM integration.sync_run WHERE job = $1 ORDER BY id DESC LIMIT 1`,
    [job],
  );
  return r.rows[0]!;
}

export async function scalar<T = string>(
  admin: pg.Client,
  text: string,
  params: unknown[] = [],
): Promise<T> {
  const r = await admin.query(text, params);
  return Object.values(r.rows[0] as Record<string, unknown>)[0] as T;
}
