import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, type TestDatabase } from '@nexus/db/testing';
import { DEV_USERS, type PermissionKey } from '@nexus/shared';
import { sql } from 'kysely';
import pg from 'pg';
import { createAppModule } from '../../src/app.module.js';
import type { AccessContext } from '../../src/common/auth/access-context.js';
import type { AuthPrincipal } from '../../src/common/auth/request.js';
import { DB, STATEMENT_TIMEOUT_MS } from '../../src/common/db/database.module.js';
import { configureApp } from '../../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../../src/config/env.js';
import { usePerProjectAccess } from './per-project-access.js';

/**
 * Data of the DI-04 tests (recipients of data issue reports; plan docs/sprints/Q64-data-issue.md DI-04). The real
 * application against a throwaway database, its pool connected AS THE nexus_api ROLE (`-c role=nexus_api`), so the
 * migration 0021 column grants and the resolution guard trigger are exercised exactly as in production.
 *
 * Seed scope (db/seeds/dev-sample-projects.sql): admin (all projects, admin.projects.manage) and leadership (all
 * projects); project_manager P1..P4; site_user P2, P5 (no data_issue.read); viewer none (no data_issue.read).
 * A = P1 (project manager), B = P5 (site user only), C = P2 (both), R = P3 (project manager; retired by the fixture).
 * Reports are inserted directly (as the database owner) so their times and reporters are exact; the create endpoint
 * has its own tests (data-issues-create.test.ts).
 */
const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
export const A = sample(1);
export const B = sample(5);
export const C = sample(2);
export const R = sample(3);
export const NO_SUCH = '99999999-0000-4000-8000-000000000001';
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const USERS = ['admin', 'leadership', 'project_manager', 'site_user', 'viewer'] as const;
export type UserKey = (typeof USERS)[number];

export type Injected = Awaited<ReturnType<NestFastifyApplication['inject']>>;

export interface NewReport {
  project: string;
  by: UserKey | string;
  asset?: string | null;
  parameterKey?: string | null;
  /** Default: one minute ago. */
  at?: Date;
  description?: string;
  context?: string;
  /** Resolved by this user (stamped by the trigger as the owner). */
  resolvedBy?: UserKey | string;
  note?: string;
}

export interface Fixture {
  db: TestDatabase;
  admin: pg.Client;
  apiDb: Database;
  app: NestFastifyApplication;
  userIds: Record<UserKey, string>;
  /** The database clock when the fixture started, whole seconds. */
  now: Date;
  req: (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    user: UserKey | null,
    payload?: unknown,
  ) => Promise<Injected>;
  setSetting: (key: string, value: unknown) => Promise<void>;
  addAsset: (project: string | null, name: string, typeName?: string) => Promise<string>;
  addReport: (r: NewReport) => Promise<string>;
  /** A user row without a dev token (for the hand-made access contexts). */
  addUser: (name: string) => Promise<string>;
  /** A caller with a hand-made access context (a scoped admin, the project manager of B). */
  principal: (userId: string, access: Omit<AccessContext, 'userId'>) => AuthPrincipal;
  /** The permissions of a role, as seeded. */
  rolePermissions: (role: string) => Promise<Set<PermissionKey>>;
  close: () => Promise<void>;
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
  const req: Fixture['req'] = (method, url, user, payload) =>
    app.inject({
      method,
      url,
      headers: user === null ? {} : { authorization: `Bearer ${tokens[user] ?? ''}` },
      ...(payload === undefined ? {} : { payload: payload as never }),
    });
  const userIds = {} as Record<UserKey, string>;
  for (const u of USERS) {
    userIds[u] = (await req('GET', '/v1/me', u)).json<{ id: string }>().id;
  }
  const nowRow = await admin.query<{ t: Date }>(`SELECT date_trunc('second', now()) AS t`);
  const now = new Date((nowRow.rows[0] as { t: Date }).t);
  await admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [R]);

  const idOf = (u: string): string => (userIds as Record<string, string>)[u] ?? u;
  let assetNo = 0;
  let reportNo = 0;
  return {
    db,
    admin,
    apiDb,
    app,
    userIds,
    now,
    req,
    setSetting: async (key, value) => {
      await admin.query(
        `INSERT INTO core.setting (key, value) VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, JSON.stringify(value)],
      );
    },
    addAsset: async (project, name, typeName = 'DG Set') => {
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                                 created_at, first_seen_at)
         VALUES ($1, 'physical', $2, 'datoms', $3, $4, '18', now() - interval '60 days', now() - interval '60 days')
         RETURNING id`,
        [project, name, `di-04-asset-${++assetNo}`, typeName],
      );
      return (rows[0] as { id: string }).id;
    },
    addReport: async (r) => {
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO events.data_issue (project_id, asset_id, parameter_key, context, description, reported_by,
                                        reported_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [
          r.project,
          r.asset ?? null,
          r.parameterKey ?? null,
          r.context ?? 'project',
          r.description ?? `Report ${++reportNo}`,
          idOf(r.by),
          (r.at ?? new Date(Date.now() - MINUTE)).toISOString(),
        ],
      );
      const id = (rows[0] as { id: string }).id;
      if (r.resolvedBy !== undefined) {
        await admin.query(
          `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2, resolution_note = $3 WHERE id = $1`,
          [id, idOf(r.resolvedBy), r.note ?? null],
        );
      }
      return id;
    },
    addUser: async (name) => {
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO access.app_user (entra_oid, tenant_id, display_name)
         VALUES (gen_random_uuid(), gen_random_uuid(), $1) RETURNING id`,
        [name],
      );
      return (rows[0] as { id: string }).id;
    },
    principal: (userId, access) => ({ oid: 'x', userId, access: { ...access, userId } }),
    rolePermissions: async (roleCode) => {
      const { rows } = await admin.query<{ k: string }>(
        'SELECT permission_key AS k FROM access.role_permission WHERE role_code = $1',
        [roleCode],
      );
      return new Set(rows.map((r) => r.k as PermissionKey));
    },
    close: async () => {
      await app.close(); // destroys apiDb (DatabaseLifecycle)
      await admin.end();
      await db.drop();
    },
  };
}
