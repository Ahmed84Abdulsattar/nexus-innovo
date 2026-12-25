import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, type TestDatabase } from '@nexus/db/testing';
import { DEV_USERS } from '@nexus/shared';
import { sql } from 'kysely';
import pg from 'pg';
import { createAppModule } from '../src/app.module.js';
import { DB, STATEMENT_TIMEOUT_MS } from '../src/common/db/database.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

/**
 * QA DI-03 fixture (not a test file). The real application against a throwaway database, with its pool connected AS
 * THE nexus_api ROLE (startup option `-c role=nexus_api`), so the migration 0021 grants are exercised exactly as in
 * production. The builder's own tests (data-issues-create.test.ts) run the app as the database owner.
 *
 * Seed scope (db/seeds/dev-sample-projects.sql): admin and leadership see every project; project_manager P1..P4;
 * site_user P2 and P5; viewer none.
 */
export const P = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
export const GROUP = (n: number): string => `00000000-0000-4000-8000-00000000a00${n}`;
export const USERS = ['admin', 'leadership', 'project_manager', 'site_user', 'viewer'] as const;
export type UserKey = (typeof USERS)[number];
export const SECOND = 1_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export type Injected = Awaited<ReturnType<NestFastifyApplication['inject']>>;

export interface Fixture {
  db: TestDatabase;
  admin: pg.Client;
  apiDb: Database;
  app: NestFastifyApplication;
  tokens: Record<string, string>;
  userIds: Record<UserKey, string>;
  post: (
    payload: unknown,
    user: UserKey | null,
    headers?: Record<string, string>,
  ) => Promise<Injected>;
  postRaw: (raw: string, user: UserKey, contentType?: string) => Promise<Injected>;
  get: (url: string, user: UserKey | null) => Promise<Injected>;
  setSetting: (key: string, value: unknown) => Promise<void>;
  deleteSetting: (key: string) => Promise<void>;
  /** Moves every report of the user out of both limit windows (2 days back), so a limit test starts at 0. */
  resetCounts: (user: UserKey) => Promise<void>;
  reportsOf: (user: UserKey) => Promise<number>;
  auditRowsOf: (user: UserKey) => Promise<number>;
  addAsset: (a: AssetSpec) => Promise<string>;
  addParameter: (typeName: string, key: string, hidden?: boolean) => Promise<number>;
  reports: (assetId: string, parameterIds: number[]) => Promise<void>;
  waitForMe: (user: UserKey, done: (me: Record<string, unknown>) => boolean) => Promise<void>;
  close: () => Promise<void>;
}

export interface AssetSpec {
  project: string | null;
  name: string;
  kind?: 'physical' | 'site_metric';
  typeName?: string;
  typeId?: string | null;
  retired?: boolean;
}

/** The problem body without its per-request correlationId (what must be byte-equal between cases). */
export function problemBody(res: Injected): string {
  const b = res.json<Record<string, unknown>>();
  delete b['correlationId'];
  return JSON.stringify(b);
}

/**
 * `perProjectAccess`: put the database back to per-project access first (helpers/per-project-access.ts), for the
 * suites that test the scope rules. Without it the roles are as seeded: everyone sees every project (ADR 0024).
 */
export interface FixtureAccess {
  perProjectAccess?: boolean;
}

export async function createFixture(access: FixtureAccess = {}): Promise<Fixture> {
  const db = await createTestDatabase({ seed: true });
  if (access.perProjectAccess) await usePerProjectAccess(db.adminUrl);
  const admin = new pg.Client({ connectionString: db.adminUrl });
  await admin.connect();
  const config = loadConfig({ APP_ENV: 'local', AUTH_MODE: 'dev', DATABASE_URL: db.adminUrl });
  const apiDb = createDatabase({
    url: db.adminUrl,
    applicationName: 'nexus-api',
    sessionRole: 'nexus_api',
    statementTimeoutMs: STATEMENT_TIMEOUT_MS,
    poolMax: config.database.poolMax,
  });
  const role = await sql<{ r: string }>`SELECT current_user AS r`.execute(apiDb);
  if (role.rows[0]?.r !== 'nexus_api') throw new Error('the API pool is not the nexus_api role');
  const moduleRef = await Test.createTestingModule({ imports: [await createAppModule(config)] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(DB)
    .useValue(apiDb)
    .compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config));
  configureApp(app);
  await applySecurity(app, config);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const tokens: Record<string, string> = {};
  for (const u of DEV_USERS) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/dev/token',
      payload: { user: u.key },
    });
    tokens[u.key] = res.json<{ accessToken: string }>().accessToken;
  }
  const auth = (user: UserKey | null): Record<string, string> =>
    user === null ? {} : { authorization: `Bearer ${tokens[user] ?? ''}` };
  const get = (url: string, user: UserKey | null): Promise<Injected> =>
    app.inject({ method: 'GET', url, headers: auth(user) });
  const post = (
    payload: unknown,
    user: UserKey | null,
    headers: Record<string, string> = {},
  ): Promise<Injected> =>
    app.inject({
      method: 'POST',
      url: '/v1/data-issues',
      headers: { ...auth(user), ...headers },
      payload: payload as never,
    });
  const postRaw = (
    raw: string,
    user: UserKey,
    contentType = 'application/json',
  ): Promise<Injected> =>
    app.inject({
      method: 'POST',
      url: '/v1/data-issues',
      headers: { ...auth(user), 'content-type': contentType },
      payload: raw,
    });
  const userIds = {} as Record<UserKey, string>;
  for (const u of USERS) userIds[u] = (await get('/v1/me', u)).json<{ id: string }>().id;

  const setSetting = async (key: string, value: unknown): Promise<void> => {
    await admin.query(
      `INSERT INTO core.setting (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, JSON.stringify(value)],
    );
  };
  const deleteSetting = async (key: string): Promise<void> => {
    await admin.query('DELETE FROM core.setting WHERE key = $1', [key]);
  };
  const resetCounts = async (user: UserKey): Promise<void> => {
    await admin.query(
      `UPDATE events.data_issue SET reported_at = reported_at - interval '2 days'
        WHERE reported_by = $1 AND reported_at > now() - interval '25 hours'`,
      [userIds[user]],
    );
  };
  const reportsOf = async (user: UserKey): Promise<number> => {
    const { rows } = await admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM events.data_issue WHERE reported_by = $1',
      [userIds[user]],
    );
    return rows[0]?.n ?? -1;
  };
  const auditRowsOf = async (user: UserKey): Promise<number> => {
    const { rows } = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit.log WHERE action = 'data_issue.reported' AND user_id = $1`,
      [userIds[user]],
    );
    return rows[0]?.n ?? -1;
  };
  let assetNo = 0;
  const addAsset = async (a: AssetSpec): Promise<string> => {
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                               created_at, first_seen_at, retired_at)
       VALUES ($1, $2, $3, 'datoms', $4, $5, $6, now() - interval '60 days', now() - interval '60 days',
               CASE WHEN $7 THEN now() END)
       RETURNING id`,
      [
        a.project,
        a.kind ?? 'physical',
        a.name,
        `qa-di-03-asset-${++assetNo}`,
        a.typeName ?? 'DG Set',
        a.typeId === undefined ? '18' : a.typeId,
        a.retired === true,
      ],
    );
    return (rows[0] as { id: string }).id;
  };
  const addParameter = async (typeName: string, key: string, hidden = false): Promise<number> => {
    const { rows } = await admin.query<{ id: number }>(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, is_hidden)
       VALUES ('datoms', $1, $2, $3, $4) RETURNING id`,
      [typeName, key, `${typeName} ${key}`, hidden],
    );
    return (rows[0] as { id: number }).id;
  };
  const reports = async (assetId: string, parameterIds: number[]): Promise<void> => {
    for (const id of parameterIds) {
      await admin.query(
        `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id, first_seen_at)
         VALUES ($1, $2, now() - interval '400 days')`,
        [assetId, id],
      );
    }
  };
  const waitForMe = async (
    user: UserKey,
    done: (me: Record<string, unknown>) => boolean,
  ): Promise<void> => {
    for (let i = 0; i < 150; i += 1) {
      const res = await get('/v1/me', user);
      if (res.statusCode === 200 && done(res.json())) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`access change not seen for ${user}`);
  };
  const close = async (): Promise<void> => {
    await app.close(); // destroys apiDb (DatabaseLifecycle)
    await admin.end();
    await db.drop();
  };
  return {
    db,
    admin,
    apiDb,
    app,
    tokens,
    userIds,
    post,
    postRaw,
    get,
    setSetting,
    deleteSetting,
    resetCounts,
    reportsOf,
    auditRowsOf,
    addAsset,
    addParameter,
    reports,
    waitForMe,
    close,
  };
}

/** Project ids the caller sees now, from GET /v1/me (`all` for all-projects roles). */
export function scopeOf(me: Record<string, unknown>): 'all' | string[] {
  const scope = me['projectScope'] as { all?: boolean; projectIds?: string[] } | undefined;
  if (scope?.all === true) return 'all';
  return scope?.projectIds ?? [];
}
