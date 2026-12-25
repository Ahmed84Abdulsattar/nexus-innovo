import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestDatabase, type TestDatabase } from '@nexus/db/testing';
import pg from 'pg';
import { createDbApp } from './db-app.js';
import { usePerProjectAccess } from './per-project-access.js';

/**
 * Data of the event API tests (D21-04a, D21-04b): DATOMS events inserted directly (the worker tasks are not
 * needed, plan section 4), across the sample projects of the dev seed and the five dev users:
 *   admin (all projects, admin.projects.manage), leadership (all projects), project_manager (P1..P4),
 *   site_user (P2, P5), viewer (no events.read).
 * A = P1 (project manager only), B = P5 (site user only), C = P2 (both), R = P3 (project manager; retired here).
 */
const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
export const A = sample(1);
export const B = sample(5);
export const C = sample(2);
export const R = sample(3);
export const NO_SUCH = '99999999-0000-4000-8000-000000000001';
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** privacy.location_reviewed_category_ids of these tests: 18 (DG Set) and 71 (Fuel Tank) are reviewed. */
export const REVIEWED = ['18', '71'];
/** privacy.location_withheld_category_ids: 67 (Car). */
export const WITHHELD = ['67'];

type Injected = Awaited<ReturnType<NestFastifyApplication['inject']>>;

export interface NewEvent {
  at: Date;
  /** When Nexus stored it (`received_at`); default the database's now(). */
  receivedAt?: Date;
  asset?: string | null;
  project?: string | null;
  category?: string | null;
  trigger?: string | null;
  message?: string | null;
  ruleName?: string | null;
  ruleParams?: unknown[];
  entityType?: string;
  /** Extra payload keys (for example `redaction`). */
  payload?: Record<string, unknown>;
  externalId?: string;
}

export interface StoredEvent {
  id: string;
  /** UTC text with microseconds, as the API returns it. */
  occurredAt: string;
  externalId: string;
}

export interface EventsFixture {
  app: NestFastifyApplication;
  admin: pg.Client;
  db: TestDatabase;
  tokens: Record<string, string>;
  get: (url: string, user?: string | null) => Promise<Injected>;
  post: (url: string, payload: unknown, user?: string | null) => Promise<Injected>;
  setSetting: (key: string, value: unknown) => Promise<void>;
  addAsset: (a: {
    project: string | null;
    name: string;
    typeId?: string | null;
    typeName?: string | null;
    createdAgo?: number;
  }) => Promise<string>;
  moveAsset: (assetId: string, from: string, to: string, at: Date) => Promise<void>;
  addEvent: (e: NewEvent) => Promise<StoredEvent>;
  userId: (user: string) => Promise<string>;
  /** The database clock when the fixture was built (whole seconds). */
  now: Date;
  close: () => Promise<void>;
}

/**
 * `perProjectAccess`: put the database back to per-project access first (helpers/per-project-access.ts), for the
 * suites that test the scope rules. Without it the roles are as seeded: everyone sees every project (ADR 0024).
 */
export interface FixtureAccess {
  perProjectAccess?: boolean;
}

export async function createEventsFixture(access: FixtureAccess = {}): Promise<EventsFixture> {
  const db = await createTestDatabase({ seed: true });
  if (access.perProjectAccess) await usePerProjectAccess(db.adminUrl);
  const admin = new pg.Client({ connectionString: db.adminUrl });
  await admin.connect();
  // Partitions: events.event five months back; events.event_read only two months back, so an event older than the
  // read-state partitions exists (mark-read must ignore it, never fail).
  await admin.query(
    `SELECT core.create_range_partitions('events.event', 'month', current_date - 150, 8)`,
  );
  await admin.query(
    `SELECT core.create_range_partitions('events.event_read', 'month', current_date - 40, 4)`,
  );
  const { app, tokens } = await createDbApp(db.adminUrl);
  const auth = (user: string | null) =>
    user === null ? {} : { authorization: `Bearer ${tokens[user]}` };
  const get = (url: string, user: string | null = 'admin') =>
    app.inject({ method: 'GET', url, headers: auth(user) });
  const post = (url: string, payload: unknown, user: string | null = 'admin') =>
    app.inject({ method: 'POST', url, headers: auth(user), payload: payload as never });

  const setSetting = async (key: string, value: unknown): Promise<void> => {
    await admin.query(
      `INSERT INTO core.setting (key, value) VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, JSON.stringify(value)],
    );
  };
  await setSetting('privacy.location_reviewed_category_ids', REVIEWED);
  await setSetting('privacy.location_withheld_category_ids', WITHHELD);

  const nowRow = await admin.query<{ t: Date }>(`SELECT date_trunc('second', now()) AS t`);
  const now = new Date((nowRow.rows[0] as { t: Date }).t);

  let counter = 0;
  const addAsset: EventsFixture['addAsset'] = async (a) => {
    const n = ++counter;
    const created = new Date(now.getTime() - (a.createdAgo ?? 60) * DAY).toISOString();
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                               created_at, first_seen_at)
       VALUES ($1, 'physical', $2, 'datoms', $3, $4, $5, $6, $6) RETURNING id`,
      [
        a.project,
        a.name,
        `ev-asset-${n}`,
        a.typeName === undefined ? 'DG Set' : a.typeName,
        a.typeId === undefined ? '18' : a.typeId,
        created,
      ],
    );
    return (rows[0] as { id: string }).id;
  };

  /** Moves an asset, then sets the move to `at` (the trigger stamps it with the clock). */
  const moveAsset: EventsFixture['moveAsset'] = async (assetId, from, to, at) => {
    await admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [assetId, to]);
    await admin.query(
      `UPDATE core.asset_project_period SET valid_to = $3 WHERE asset_id = $1 AND project_id = $2`,
      [assetId, from, at.toISOString()],
    );
    await admin.query(
      `UPDATE core.asset_project_period SET valid_from = $3 WHERE asset_id = $1 AND project_id = $2 AND valid_to IS NULL`,
      [assetId, to, at.toISOString()],
    );
  };

  let eventCounter = 0;
  const addEvent: EventsFixture['addEvent'] = async (e) => {
    const externalId = e.externalId ?? `ev-${++eventCounter}`;
    const payload = {
      entityType: e.entityType ?? (e.asset ? 'asset' : 'site'),
      entityExternalId: 'x',
      recordedAt: e.at.toISOString(),
      ruleName: e.ruleName === undefined ? 'Rule' : e.ruleName,
      ruleParams: e.ruleParams ?? [],
      ...e.payload,
    };
    const { rows } = await admin.query<{ id: string; at: string }>(
      `INSERT INTO events.event (occurred_at, received_at, source_system, external_id, asset_id, project_id, category,
                                 source_state, title, message, payload)
       VALUES ($1, COALESCE($9::timestamptz, now()), 'datoms', $2, $3, $4, $5, $6, '', $7, $8::jsonb)
       RETURNING id, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
      [
        e.at.toISOString(),
        externalId,
        e.asset ?? null,
        e.project ?? null,
        e.category === undefined ? 'fault' : e.category,
        e.trigger === undefined ? 'violation' : e.trigger,
        e.message === undefined ? 'Message' : e.message,
        JSON.stringify(payload),
        e.receivedAt?.toISOString() ?? null,
      ],
    );
    const row = rows[0] as { id: string; at: string };
    return { id: row.id, occurredAt: row.at, externalId };
  };

  const userIds = new Map<string, string>();
  const userId = async (user: string): Promise<string> => {
    const known = userIds.get(user);
    if (known) return known;
    const id = (await get('/v1/me', user)).json<{ id: string }>().id;
    userIds.set(user, id);
    return id;
  };

  return {
    app,
    admin,
    db,
    tokens,
    get,
    post,
    setSetting,
    addAsset,
    moveAsset,
    addEvent,
    userId,
    now,
    close: async () => {
      await app?.close();
      await admin?.end();
      await db?.drop();
    },
  };
}
