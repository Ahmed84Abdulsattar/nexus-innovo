import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0015_customer_events (D21-03d, ADR 0015): the events.* settings, the worker's UPDATE on events.event
 * narrowed to the two link columns, and the fill-once trigger. In Azure the worker and the API log in as Entra
 * principals that are MEMBERS of nexus_worker / nexus_api, so the tests use such members as well as the roles.
 */

/** 0015 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0015 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0015_customer_events')
  .sort();

const EVENTS_SETTINGS: Record<string, unknown> = {
  'events.enabled': true,
  'events.poll_interval_seconds': 60,
  'events.lookback_minutes': 15,
  'events.sweep_interval_minutes': 60,
  'events.sweep_hours': 24,
  'events.backfill_days': 7,
  'events.max_calls_per_tick': 3,
  'events.forbidden_retry_minutes': 60,
  'events.unread_window_days': 30,
};

/** Every column of events.event except the two links: DATOMS fields, identity, partition key, BIM links, bookkeeping. */
const FROZEN_SETS = [
  "category = 'x'",
  "source_state = 'x'",
  "message = 'x'",
  "title = 'x'",
  "payload = '{}'",
  "severity = 'x'",
  'cleared_at = now()',
  "occurred_at = occurred_at - interval '1 second'",
  "external_id = 'x'",
  "source_system = 'x'",
  'received_at = now()',
  'id = gen_random_uuid()',
  'building_id = gen_random_uuid()',
  'level_id = gen_random_uuid()',
  'zone_id = gen_random_uuid()',
];

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe.skipIf(testDatabaseAdminUrl === undefined)('0015_customer_events (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const tag = `nexus_test_ev_${randomBytes(4).toString('hex')}`;
  const entraWorker = `${tag}_w`; // member of nexus_worker, like the worker's Azure login
  const entraWorkerWide = `${tag}_ww`; // the same, plus table-level UPDATE (reaches the trigger, not the grant)
  const workerAndMigrator = `${tag}_wm`; // member of nexus_worker AND nexus_migrator (an administrator)
  const entraApi = `${tag}_a`; // member of nexus_api, like the API's Azure login
  const ROLES = [entraWorker, entraWorkerWide, workerAndMigrator, entraApi];

  const as = async <T>(role: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: db.adminUrl });
    await c.connect();
    try {
      await c.query(`SET ROLE "${role}"`);
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  /** A real login (session_user is the role), as in Azure. */
  const login = async <T>(role: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const url = new URL(db.adminUrl);
    url.username = role;
    url.password = '';
    const c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  /** Stores one event as the administrator; returns its external id. */
  const seedEvent = async (links: { asset?: boolean; project?: boolean } = {}): Promise<string> => {
    const id = `ev_${randomBytes(5).toString('hex')}`;
    await admin.query(
      `INSERT INTO events.event (occurred_at, source_system, external_id, title, category, source_state, message, payload, asset_id, project_id)
       VALUES (now(), 'datoms', $1, 'Rule', 'violation', 'violation', 'm', '{"ruleParams":[]}',
               CASE WHEN $2 THEN gen_random_uuid() END, CASE WHEN $3 THEN gen_random_uuid() END)`,
      [id, links.asset === true, links.project === true],
    );
    return id;
  };
  const row = async (externalId: string): Promise<Record<string, unknown>> =>
    (await admin.query(`SELECT * FROM events.event WHERE external_id = $1`, [externalId])).rows[0];

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${entraWorker}" LOGIN IN ROLE nexus_worker`);
    await admin.query(`CREATE ROLE "${entraWorkerWide}" LOGIN IN ROLE nexus_worker`);
    await admin.query(`GRANT UPDATE ON events.event TO "${entraWorkerWide}"`);
    await admin.query(`CREATE ROLE "${workerAndMigrator}" LOGIN IN ROLE nexus_worker, nexus_migrator`);
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
  });
  afterAll(async () => {
    for (const r of ROLES) await admin?.query(`DROP OWNED BY "${r}"`).catch(() => undefined);
    await admin?.end();
    await db?.drop();
    const cleanup = new pg.Client({ connectionString: testDatabaseAdminUrl });
    await cleanup.connect();
    try {
      for (const r of ROLES) await cleanup.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => undefined);
    } finally {
      await cleanup.end();
    }
  });

  describe('settings', () => {
    it('seeds the nine events.* settings with the production values', async () => {
      // events.bell_categories comes from 0016 (db/test/events-read-api.test.ts).
      const r = await admin.query<{ key: string; value: unknown }>(
        `SELECT key, value FROM core.setting WHERE key LIKE 'events.%' AND key <> 'events.bell_categories' ORDER BY key`,
      );
      expect(Object.fromEntries(r.rows.map((x) => [x.key, x.value]))).toEqual(EVENTS_SETTINGS);
    });

    it('describes retention.event_days and keeps its value (730, the floor)', async () => {
      const r = await admin.query(`SELECT value, description FROM core.setting WHERE key = 'retention.event_days'`);
      expect(r.rows[0].value).toBe(730);
      expect(r.rows[0].description).toMatch(/ADR 0015; DATOMS keeps 365\). Floor 730/);
    });

    it.each(['nexus_api', 'entra'])('the 0011 guard refuses every events.* key to %s (insert and update)', async (who) => {
      const role = who === 'nexus_api' ? 'nexus_api' : entraApi;
      await as(role, async (c) => {
        for (const key of [...Object.keys(EVENTS_SETTINGS), 'events.bell_categories', ' EVENTS.enabled ']) {
          expect(await sqlState(c.query(`INSERT INTO core.setting (key, value) VALUES ($1, '1')`, [key])), key).toBe('42501');
        }
        for (const key of Object.keys(EVENTS_SETTINGS)) {
          expect(await sqlState(c.query(`UPDATE core.setting SET value = '600' WHERE key = $1`, [key])), key).toBe('42501');
        }
        await expect(
          c.query(`UPDATE core.setting SET value = '10' WHERE key = 'events.max_calls_per_tick'`),
        ).rejects.toThrow(/"events.max_calls_per_tick" is deploy-only/);
      });
      const r = await admin.query(`SELECT value FROM core.setting WHERE key = 'events.poll_interval_seconds'`);
      expect(r.rows[0].value).toBe(60);
    });
  });

  describe('grants on events.event', () => {
    it('leaves the worker INSERT and UPDATE of asset_id and project_id only', async () => {
      const cols = await admin.query<{ a: string }>(`
        SELECT attname AS a FROM pg_attribute WHERE attrelid = 'events.event'::regclass AND attnum > 0 AND NOT attisdropped
          AND has_column_privilege('nexus_worker', 'events.event', attname, 'UPDATE') ORDER BY 1`);
      expect(cols.rows.map((x) => x.a)).toEqual(['asset_id', 'project_id']);
      const t = await admin.query(`SELECT has_table_privilege('nexus_worker', 'events.event', 'UPDATE') AS u,
                                          has_table_privilege('nexus_worker', 'events.event', 'INSERT') AS i,
                                          has_table_privilege('nexus_worker', 'events.event', 'DELETE') AS d`);
      expect(t.rows[0]).toEqual({ u: false, i: true, d: false });
    });

    it.each(['nexus_worker', 'entra'])('refuses %s an UPDATE of any other column (grant, 42501)', async (who) => {
      const id = await seedEvent();
      const before = await row(id);
      await as(who === 'nexus_worker' ? 'nexus_worker' : entraWorker, async (c) => {
        for (const set of FROZEN_SETS) {
          expect(await sqlState(c.query(`UPDATE events.event SET ${set} WHERE external_id = $1`, [id])), set).toBe('42501');
        }
      });
      expect(await row(id)).toEqual(before);
    });

    it('refuses the worker a direct UPDATE of a partition (access goes through the parent)', async () => {
      const id = await seedEvent();
      const part = await admin.query<{ p: string }>(
        `SELECT tableoid::regclass::text AS p FROM events.event WHERE external_id = $1`,
        [id],
      );
      await as('nexus_worker', async (c) => {
        expect(
          await sqlState(c.query(`UPDATE ${part.rows[0]!.p} SET asset_id = gen_random_uuid() WHERE external_id = $1`, [id])),
        ).toBe('42501');
      });
    });

    it('leaves both app roles SELECT only on every partition of events.event (L2)', async () => {
      // A partition created after roles.sql ran gets no grants at all.
      await as('nexus_worker', async (c) => {
        await c.query(
          `SELECT core.create_range_partitions('events.event', 'month', (date_trunc('month', current_date) + interval '8 months')::date, 1)`,
        );
      });
      const r = await admin.query<{ rel: string; role: string; priv: string }>(`
        SELECT t.relid::regclass::text AS rel, r.role, p.priv
          FROM pg_partition_tree('events.event'::regclass) t
         CROSS JOIN (VALUES ('nexus_worker'), ('nexus_api')) r(role)
         CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(priv)
         WHERE t.relid <> 'events.event'::regclass AND has_table_privilege(r.role, t.relid, p.priv)
         ORDER BY 1, 2, 3`);
      const parts = await admin.query(
        `SELECT count(*)::int AS n FROM pg_partition_tree('events.event'::regclass) WHERE relid <> 'events.event'::regclass`,
      );
      expect(parts.rows[0].n).toBeGreaterThanOrEqual(4);
      expect(r.rows.filter((x) => x.priv !== 'SELECT')).toEqual([]);
      // The partitions that existed when roles.sql ran keep SELECT (schema-wide grant); the new one has nothing.
      expect(new Set(r.rows.map((x) => x.priv))).toEqual(new Set(['SELECT']));
      // Direct column privileges on the partitions: none for writing either.
      const cols = await admin.query(`
        SELECT count(*)::int AS n FROM pg_partition_tree('events.event'::regclass) t
          JOIN pg_attribute a ON a.attrelid = t.relid AND a.attnum > 0 AND NOT a.attisdropped
         CROSS JOIN (VALUES ('nexus_worker'), ('nexus_api')) r(role)
         CROSS JOIN (VALUES ('INSERT'), ('UPDATE')) p(priv)
         WHERE t.relid <> 'events.event'::regclass AND has_column_privilege(r.role, t.relid, a.attname, p.priv)`);
      expect(cols.rows[0].n).toBe(0);
    });

    it.each(['nexus_api', 'entra'])('refuses %s every write on events.event', async (who) => {
      const id = await seedEvent();
      await as(who === 'nexus_api' ? 'nexus_api' : entraApi, async (c) => {
        expect(
          await sqlState(
            c.query(`INSERT INTO events.event (occurred_at, source_system, external_id, title) VALUES (now(), 'datoms', 'api', 't')`),
          ),
        ).toBe('42501');
        expect(await sqlState(c.query(`UPDATE events.event SET asset_id = gen_random_uuid() WHERE external_id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`UPDATE events.event SET message = 'x' WHERE external_id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`DELETE FROM events.event WHERE external_id = $1`, [id]))).toBe('42501');
        // Reads stay (the API scopes them, D21-04a).
        expect((await c.query(`SELECT count(*)::int AS n FROM events.event WHERE external_id = $1`, [id])).rows[0].n).toBe(1);
      });
    });
  });

  describe('fill-once trigger', () => {
    it.each(['nexus_worker', 'entra'])('lets %s insert an event and fill its one empty link once', async (who) => {
      const role = who === 'nexus_worker' ? 'nexus_worker' : entraWorker;
      const assetEvent = `ev_${randomBytes(5).toString('hex')}`;
      const siteEvent = `ev_${randomBytes(5).toString('hex')}`;
      await as(role, async (c) => {
        for (const id of [assetEvent, siteEvent]) {
          await c.query(
            `INSERT INTO events.event (occurred_at, source_system, external_id, title, message) VALUES (now(), 'datoms', $1, '', '')`,
            [id],
          );
        }
        const a = await c.query(`UPDATE events.event SET asset_id = gen_random_uuid() WHERE external_id = $1 AND asset_id IS NULL`, [assetEvent]);
        expect(a.rowCount).toBe(1);
        const p = await c.query(`UPDATE events.event SET project_id = gen_random_uuid() WHERE external_id = $1 AND project_id IS NULL`, [siteEvent]);
        expect(p.rowCount).toBe(1);
        // Setting a link to the value it already has changes nothing and is allowed (an idempotent re-run).
        await c.query(`UPDATE events.event SET asset_id = asset_id, project_id = project_id WHERE external_id IN ($1, $2)`, [assetEvent, siteEvent]);
      });
      expect(await row(assetEvent)).toMatchObject({ asset_id: expect.any(String), project_id: null });
      expect(await row(siteEvent)).toMatchObject({ asset_id: null, project_id: expect.any(String) });
    });

    it.each(['nexus_worker', 'entra'])('refuses %s a change of a set link, to another value or to NULL (42501)', async (who) => {
      const role = who === 'nexus_worker' ? 'nexus_worker' : entraWorker;
      const assetEvent = await seedEvent({ asset: true });
      const siteEvent = await seedEvent({ project: true });
      const before = [await row(assetEvent), await row(siteEvent)];
      await as(role, async (c) => {
        for (const set of ['asset_id = gen_random_uuid()', 'asset_id = NULL']) {
          expect(await sqlState(c.query(`UPDATE events.event SET ${set} WHERE external_id = $1`, [assetEvent])), set).toBe('42501');
        }
        for (const set of ['project_id = gen_random_uuid()', 'project_id = NULL']) {
          expect(await sqlState(c.query(`UPDATE events.event SET ${set} WHERE external_id = $1`, [siteEvent])), set).toBe('42501');
        }
        await expect(
          c.query(`UPDATE events.event SET asset_id = gen_random_uuid() WHERE external_id = $1`, [assetEvent]),
        ).rejects.toThrow(/may fill an empty link, never change a set one/);
      });
      expect([await row(assetEvent), await row(siteEvent)]).toEqual(before);
    });

    it.each(['nexus_worker', 'entra'])('refuses %s a second link: an event links an asset or a site project, never both (L1)', async (who) => {
      const role = who === 'nexus_worker' ? 'nexus_worker' : entraWorker;
      const assetEvent = await seedEvent({ asset: true });
      const siteEvent = await seedEvent({ project: true });
      const empty = await seedEvent();
      await as(role, async (c) => {
        // The trigger refuses an UPDATE (42501) before the CHECK is reached.
        expect(await sqlState(c.query(`UPDATE events.event SET project_id = gen_random_uuid() WHERE external_id = $1`, [assetEvent]))).toBe('42501');
        expect(await sqlState(c.query(`UPDATE events.event SET asset_id = gen_random_uuid() WHERE external_id = $1`, [siteEvent]))).toBe('42501');
        expect(
          await sqlState(c.query(`UPDATE events.event SET asset_id = gen_random_uuid(), project_id = gen_random_uuid() WHERE external_id = $1`, [empty])),
        ).toBe('42501');
        await expect(
          c.query(`UPDATE events.event SET project_id = gen_random_uuid() WHERE external_id = $1`, [assetEvent]),
        ).rejects.toThrow(/never both/);
        // An INSERT with both links meets the CHECK (23514).
        expect(
          await sqlState(
            c.query(
              `INSERT INTO events.event (occurred_at, source_system, external_id, title, asset_id, project_id)
               VALUES (now(), 'datoms', 'both', '', gen_random_uuid(), gen_random_uuid())`,
            ),
          ),
        ).toBe('23514');
      });
      expect((await row(empty))['asset_id']).toBeNull();
    });

    it('holds the one-link CHECK for everybody, the administrator included (L1)', async () => {
      expect(
        await sqlState(
          admin.query(
            `INSERT INTO events.event (occurred_at, source_system, external_id, title, asset_id, project_id)
             VALUES (now(), 'datoms', 'both-admin', '', gen_random_uuid(), gen_random_uuid())`,
          ),
        ),
      ).toBe('23514');
      const id = await seedEvent({ asset: true });
      expect(await sqlState(admin.query(`UPDATE events.event SET project_id = gen_random_uuid() WHERE external_id = $1`, [id]))).toBe('23514');
      const def = await admin.query(
        `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'events.event'::regclass AND conname = 'event_one_link_check'`,
      );
      expect(def.rows[0]?.d).toBe('CHECK (((asset_id IS NULL) OR (project_id IS NULL)))');
    });

    it('also refuses a DATOMS column change to a worker member that holds a wider grant (trigger, not grant)', async () => {
      const id = await seedEvent();
      const before = await row(id);
      await login(entraWorkerWide, async (c) => {
        for (const set of FROZEN_SETS) {
          expect(await sqlState(c.query(`UPDATE events.event SET ${set} WHERE external_id = $1`, [id])), set).toBe('42501');
        }
        await expect(
          c.query(`UPDATE events.event SET category = 'fault' WHERE external_id = $1`, [id]),
        ).rejects.toThrow(/events never change/);
        // The links can still be filled.
        await c.query(`UPDATE events.event SET asset_id = gen_random_uuid() WHERE external_id = $1`, [id]);
      });
      const after = await row(id);
      expect({ ...after, asset_id: null }).toEqual(before);
    });

    it('checks session_user too: a SECURITY DEFINER wrapper owned by nexus_migrator does not get around it', async () => {
      const fn = `public.test_relink_${randomBytes(3).toString('hex')}`;
      await as('nexus_migrator', async (c) => {
        await c.query(
          `CREATE FUNCTION ${fn}(e text) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
             AS $f$ UPDATE events.event SET asset_id = gen_random_uuid(), category = 'fault' WHERE external_id = e $f$`,
        );
      });
      await admin.query(`GRANT EXECUTE ON FUNCTION ${fn}(text) TO "${entraWorker}"`);
      const id = await seedEvent({ asset: true });
      try {
        await login(entraWorker, async (c) => {
          expect(await sqlState(c.query(`SELECT ${fn}($1)`, [id]))).toBe('42501');
        });
      } finally {
        await admin.query(`DROP FUNCTION ${fn}(text)`);
      }
      expect((await row(id))['category']).toBe('violation');
    });

    it('lets an administrator through: nexus_migrator, a member of both roles, and the superuser', async () => {
      const id = await seedEvent({ asset: true });
      await as('nexus_migrator', async (c) => {
        await c.query(`UPDATE events.event SET asset_id = gen_random_uuid(), category = 'm1' WHERE external_id = $1`, [id]);
      });
      await login(workerAndMigrator, async (c) => {
        await c.query(`UPDATE events.event SET asset_id = NULL, project_id = gen_random_uuid(), category = 'm2' WHERE external_id = $1`, [id]);
      });
      await admin.query(`UPDATE events.event SET project_id = NULL, category = 'm3' WHERE external_id = $1`, [id]);
      expect((await row(id))['category']).toBe('m3');
    });

    it('is a BEFORE UPDATE row trigger on events.event, cloned to every partition, also one created later', async () => {
      const r = await admin.query(
        `SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'events.event'::regclass AND NOT tgisinternal`,
      );
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0].def).toMatch(
        /CREATE TRIGGER event_guard_worker_update BEFORE UPDATE ON events.event FOR EACH ROW EXECUTE FUNCTION events.guard_event_worker_update\(\)/,
      );
      await as('nexus_worker', async (c) => {
        await c.query(
          `SELECT core.create_range_partitions('events.event', 'month', (date_trunc('month', current_date) + interval '6 months')::date, 1)`,
        );
      });
      const missing = await admin.query(`
        SELECT t.relid::regclass::text AS p FROM pg_partition_tree('events.event'::regclass) t
         WHERE t.isleaf AND NOT EXISTS (
           SELECT 1 FROM pg_trigger g WHERE g.tgrelid = t.relid AND g.tgname = 'event_guard_worker_update')`);
      expect(missing.rows).toEqual([]);
      // The future partition is guarded too.
      const id = `ev_${randomBytes(5).toString('hex')}`;
      await admin.query(
        `INSERT INTO events.event (occurred_at, source_system, external_id, title, asset_id)
         VALUES (date_trunc('month', current_date) + interval '6 months 1 day', 'datoms', $1, 't', gen_random_uuid())`,
        [id],
      );
      await as('nexus_worker', async (c) => {
        expect(await sqlState(c.query(`UPDATE events.event SET asset_id = gen_random_uuid() WHERE external_id = $1`, [id]))).toBe('42501');
      });
    });

    it('is not executable by PUBLIC, the API or the worker (a trigger function needs no grant)', async () => {
      const r = await admin.query(`
        SELECT has_function_privilege('public', 'events.guard_event_worker_update()', 'EXECUTE') AS p,
               has_function_privilege('nexus_api', 'events.guard_event_worker_update()', 'EXECUTE') AS a,
               has_function_privilege('nexus_worker', 'events.guard_event_worker_update()', 'EXECUTE') AS w`);
      expect(r.rows[0]).toEqual({ p: false, a: false, w: false });
    });
  });

  it('down removes the settings, the trigger and the narrowing; up puts them back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    const state = async (): Promise<Record<string, unknown>> =>
      (
        await c.query(`
          SELECT (SELECT count(*)::int FROM core.setting WHERE key LIKE 'events.%' AND key <> 'events.bell_categories') AS settings,
                 (SELECT description FROM core.setting WHERE key = 'retention.event_days') AS retention,
                 (SELECT count(*)::int FROM pg_trigger WHERE tgname = 'event_guard_worker_update' AND tgrelid = 'events.event'::regclass) AS triggers,
                 to_regprocedure('events.guard_event_worker_update()') IS NOT NULL AS fn,
                 has_column_privilege('nexus_worker', 'events.event', 'category', 'UPDATE') AS category_update,
                 has_column_privilege('nexus_worker', 'events.event', 'asset_id', 'UPDATE') AS asset_update,
                 (SELECT count(*)::int FROM pg_constraint WHERE conname = 'event_one_link_check'
                     AND conrelid = 'events.event'::regclass) AS one_link`)
      ).rows[0];
    try {
      await c.connect();
      expect(await state()).toEqual({
        settings: 9,
        retention: expect.stringMatching(/ADR 0015/),
        triggers: 1,
        fn: true,
        category_update: false,
        asset_update: true,
        one_link: 1,
      });
      const down = await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0015.length, confirmDatabase: fresh.name });
      expect([...down.applied].sort()).toEqual(FROM_0015);
      expect(await state()).toEqual({
        settings: 0,
        retention: 'Events kept (days)',
        triggers: 0,
        fn: false,
        category_update: true,
        asset_update: true,
        one_link: 0,
      });
      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0015);
      expect(await state()).toMatchObject({
        settings: 9,
        triggers: 1,
        fn: true,
        category_update: false,
        asset_update: true,
        one_link: 1,
      });
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
