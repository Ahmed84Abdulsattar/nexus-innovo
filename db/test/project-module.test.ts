import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0026_project_module (P2-02; docs/proposals/phase2/05-architecture.md sections 8.4 and 8.11): the table, its
 * checks, the two feature flags, the grants of both service roles and the backfill from phase 1 data.
 * In Azure the API logs in as a MEMBER of nexus_api, so both are tried.
 */

/** 0026 and every migration after it: the backfill test reverts them all, so a later migration does not break it. */
const FROM_0026 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0026_project_module')
  .sort();

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

const T_OLD = '2026-11-01T08:00:00.000Z';
const T_MID = '2026-12-01T08:00:00.000Z';
const T_NEW = '2026-12-10T08:00:00.000Z';

describe.skipIf(testDatabaseAdminUrl === undefined)('0026_project_module (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const entraApi = `nexus_test_pm_${randomBytes(4).toString('hex')}`;

  const connectTo = async <T>(adminUrl: string, who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const url = new URL(adminUrl);
    if (who === 'entra') {
      url.username = entraApi;
      url.password = '';
    }
    const c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    try {
      if (who !== 'entra') await c.query(`SET ROLE "${who}"`);
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  const connect = <T>(who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => connectTo(db.adminUrl, who, fn);

  const project = async (c: pg.Client = admin): Promise<string> =>
    (await c.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${randomBytes(4).toString('hex')}`]))
      .rows[0]!.id;
  const insert = (c: pg.Client, projectId: string, moduleKey: string, feedKind: string, extra = '', extraValue = '') =>
    c.query(
      `INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind${extra})
       VALUES ($1, $2, 'datoms', $3${extraValue})`,
      [projectId, moduleKey, feedKind],
    );
  const row = async (projectId: string, moduleKey: string) =>
    (
      await admin.query<{ last_data_at: Date | null; retired_at: Date | null; feed_kind: string; connected_at: Date; updated_at: Date }>(
        `SELECT last_data_at, retired_at, feed_kind, connected_at, updated_at FROM core.project_module
          WHERE project_id = $1 AND module_key = $2 AND source_system = 'datoms'`,
        [projectId, moduleKey],
      )
    ).rows[0];

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
  }, 120_000);
  afterAll(async () => {
    await admin?.query(`DROP ROLE IF EXISTS "${entraApi}"`);
    await admin?.end();
    await db?.drop();
  });

  it('has the columns, the key and the storage setting of the design, and starts empty', async () => {
    const cols = await admin.query<{ c: string; t: string; n: boolean; d: string | null }>(
      `SELECT a.attname::text AS c, format_type(a.atttypid, a.atttypmod) AS t, a.attnotnull AS n,
              pg_get_expr(d.adbin, d.adrelid) AS d
         FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = 'core.project_module'::regclass AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
    );
    expect(cols.rows).toEqual([
      { c: 'project_id', t: 'uuid', n: true, d: null },
      { c: 'module_key', t: 'text', n: true, d: null },
      { c: 'source_system', t: 'text', n: true, d: null },
      { c: 'feed_kind', t: 'text', n: true, d: null },
      { c: 'poll_interval_seconds', t: 'integer', n: false, d: null },
      { c: 'connected_at', t: 'timestamp with time zone', n: true, d: 'now()' },
      { c: 'last_data_at', t: 'timestamp with time zone', n: false, d: null },
      { c: 'last_checked_at', t: 'timestamp with time zone', n: false, d: null },
      { c: 'retired_at', t: 'timestamp with time zone', n: false, d: null },
      { c: 'updated_at', t: 'timestamp with time zone', n: true, d: 'now()' },
    ]);
    const meta = await admin.query<{ pk: string; options: string[]; indexes: number; rls: boolean; fks: string[] }>(
      `SELECT (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = c.oid AND contype = 'p') AS pk,
              c.reloptions AS options, c.relrowsecurity AS rls,
              (SELECT count(*)::int FROM pg_index WHERE indrelid = c.oid) AS indexes,
              (SELECT array_agg(confrelid::regclass::text ORDER BY 1) FROM pg_constraint
                WHERE conrelid = c.oid AND contype = 'f') AS fks
         FROM pg_class c WHERE c.oid = 'core.project_module'::regclass`,
    );
    expect(meta.rows[0]).toEqual({
      pk: 'PRIMARY KEY (project_id, module_key, source_system)',
      options: ['fillfactor=70'],
      indexes: 1,
      rls: false,
      fks: ['core.project', 'core.source_system'],
    });
    // A new database has no project, so the backfill wrote nothing.
    expect((await admin.query(`SELECT 1 FROM core.project_module`)).rowCount).toBe(0);
  });

  it('adds the flags project.trips and project.cctv, off, and renames what project.bim and project.gallery turn on', async () => {
    const { rows } = await admin.query(
      `SELECT key, enabled, description FROM core.feature_flag
        WHERE key IN ('project.trips', 'project.cctv', 'project.bim', 'project.gallery') ORDER BY key`,
    );
    expect(rows).toEqual([
      { key: 'project.bim', enabled: false, description: 'Site layout: model, floor plans, zones (phase 2)' },
      { key: 'project.cctv', enabled: false, description: 'CCTV: camera list and live view (phase 2)' },
      { key: 'project.gallery', enabled: false, description: 'Gallery, drone library (phase 2)' },
      { key: 'project.trips', enabled: false, description: 'Trips: vehicle movement (phase 2)' },
    ]);
  });

  it('refuses an unknown module, an unknown feed kind and a poll interval that makes no sense (23514)', async () => {
    const p = await project();
    expect(await sqlState(insert(admin, p, 'weather', 'live'))).toBe('23514');
    expect(await sqlState(insert(admin, p, 'equipment', 'push'))).toBe('23514');
    expect(await sqlState(insert(admin, p, 'equipment', 'live', ', poll_interval_seconds', ', 0'))).toBe('23514');
    expect(await sqlState(insert(admin, p, 'materials', 'static', ', poll_interval_seconds', ', 60'))).toBe('23514');
    // An unknown project or source system is refused by the foreign keys.
    expect(await sqlState(insert(admin, randomUuid(), 'equipment', 'live'))).toBe('23503');
    expect(
      await sqlState(
        admin.query(
          `INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind) VALUES ($1, 'equipment', 'nobody', 'live')`,
          [p],
        ),
      ),
    ).toBe('23503');
    await insert(admin, p, 'equipment', 'live', ', poll_interval_seconds', ', 60');
    await insert(admin, p, 'cctv', 'catalogue', ', poll_interval_seconds', ', 3600');
    // One row per project, module and source.
    expect(await sqlState(insert(admin, p, 'equipment', 'live'))).toBe('23505');
  });

  it('grants the API a few columns and the worker the table; nobody may delete', async () => {
    const { rows } = await admin.query(
      `SELECT r AS role,
              has_table_privilege(r, 'core.project_module', 'SELECT') AS sel,
              has_table_privilege(r, 'core.project_module', 'INSERT') AS table_insert,
              has_table_privilege(r, 'core.project_module', 'UPDATE') AS table_update,
              has_table_privilege(r, 'core.project_module', 'DELETE') AS del,
              has_table_privilege(r, 'core.project_module', 'TRUNCATE') AS trunc,
              (SELECT array_agg(attname::text ORDER BY attname) FROM pg_attribute
                WHERE attrelid = 'core.project_module'::regclass AND attnum > 0 AND NOT attisdropped
                  AND has_column_privilege(r, attrelid, attname, 'INSERT')) AS insert_cols,
              (SELECT array_agg(attname::text ORDER BY attname) FROM pg_attribute
                WHERE attrelid = 'core.project_module'::regclass AND attnum > 0 AND NOT attisdropped
                  AND has_column_privilege(r, attrelid, attname, 'UPDATE')) AS update_cols
         FROM unnest(ARRAY['nexus_api', 'nexus_worker']) AS r ORDER BY r`,
    );
    const all = [
      'connected_at',
      'feed_kind',
      'last_checked_at',
      'last_data_at',
      'module_key',
      'poll_interval_seconds',
      'project_id',
      'retired_at',
      'source_system',
      'updated_at',
    ];
    expect(rows).toEqual([
      {
        role: 'nexus_api',
        sel: true,
        table_insert: false,
        table_update: false,
        del: false,
        trunc: false,
        insert_cols: ['feed_kind', 'last_data_at', 'module_key', 'project_id', 'source_system'],
        update_cols: ['last_data_at', 'retired_at'],
      },
      { role: 'nexus_worker', sel: true, table_insert: true, table_update: true, del: false, trunc: false, insert_cols: all, update_cols: all },
    ]);
  });

  it.each(['nexus_api', 'entra'])('%s reads every row and writes its own two modules, as static feeds', async (who) => {
    const p = await project();
    await insert(admin, p, 'equipment', 'live');
    await connect(who, async (c) => {
      expect((await c.query(`SELECT module_key FROM core.project_module WHERE project_id = $1`, [p])).rows).toEqual([
        { module_key: 'equipment' },
      ]);
      await insert(c, p, 'materials', 'static');
      await insert(c, p, 'site_layout', 'static', ', last_data_at', `, '${T_OLD}'`);
      // The upsert the API will use: the time only moves forward.
      const upsert = (at: string) =>
        c.query(
          `INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind, last_data_at)
           VALUES ($1, 'materials', 'datoms', 'static', $2)
           ON CONFLICT (project_id, module_key, source_system) DO UPDATE
             SET last_data_at = GREATEST(core.project_module.last_data_at, EXCLUDED.last_data_at), retired_at = NULL`,
          [p, at],
        );
      await upsert(T_MID);
      await upsert(T_OLD);
      await c.query(`UPDATE core.project_module SET retired_at = now() WHERE project_id = $1 AND module_key = 'site_layout'`, [p]);
    });
    const materials = await row(p, 'materials');
    expect(materials!.last_data_at!.toISOString()).toBe(T_MID);
    expect(materials!.updated_at.getTime()).toBeGreaterThanOrEqual(materials!.connected_at.getTime());
    expect((await row(p, 'site_layout'))!.retired_at).not.toBeNull();
  });

  it.each(['nexus_api', 'entra'])('%s cannot write a row of another module, or any row as a live feed (42501)', async (who) => {
    const p = await project();
    for (const key of ['equipment', 'energy']) await insert(admin, p, key, 'live', ', last_data_at', `, '${T_OLD}'`);
    await insert(admin, p, 'materials', 'static', ', last_data_at', `, '${T_MID}'`);
    const q = await project();
    await connect(who, async (c) => {
      for (const [key, kind] of [
        ['equipment', 'live'],
        ['energy', 'live'],
        ['manpower', 'live'],
        ['trips', 'live'],
        ['cctv', 'catalogue'],
        ['equipment', 'static'],
        ['materials', 'live'],
        ['site_layout', 'catalogue'],
      ] as const) {
        expect(await sqlState(insert(c, q, key, kind)), `${key} as ${kind}`).toBe('42501');
      }
      const update = (set: string, key: string) =>
        sqlState(c.query(`UPDATE core.project_module SET ${set} WHERE project_id = $1 AND module_key = $2`, [p, key]));
      for (const key of ['equipment', 'energy']) {
        expect(await update(`last_data_at = '${T_NEW}'`, key), key).toBe('42501');
        expect(await update('retired_at = now()', key), key).toBe('42501');
      }
      // Its own rows: the time is never cleared or moved back, and the other columns are not its to change.
      expect(await update('last_data_at = NULL', 'materials')).toBe('42501');
      expect(await update(`last_data_at = '${T_OLD}'`, 'materials')).toBe('42501');
      for (const set of [
        `feed_kind = 'live'`,
        `module_key = 'equipment'`,
        `connected_at = '${T_OLD}'`,
        'poll_interval_seconds = 60',
        'last_checked_at = now()',
        `source_system = 'datoms'`,
        'project_id = project_id',
        'updated_at = now()',
      ]) {
        expect(await update(set, 'materials'), set).toBe('42501');
      }
      // No backdated connection on insert either, and never a delete.
      expect(await sqlState(insert(c, q, 'materials', 'static', ', connected_at', `, '${T_OLD}'`))).toBe('42501');
      expect(await sqlState(c.query(`DELETE FROM core.project_module WHERE project_id = $1`, [p]))).toBe('42501');
      expect(await sqlState(c.query(`TRUNCATE core.project_module`))).toBe('42501');
    });
    expect((await admin.query(`SELECT 1 FROM core.project_module WHERE project_id = $1`, [q])).rowCount).toBe(0);
    expect((await row(p, 'equipment'))!.last_data_at!.toISOString()).toBe(T_OLD);
    expect((await row(p, 'equipment'))!.retired_at).toBeNull();
    expect((await row(p, 'materials'))!.last_data_at!.toISOString()).toBe(T_MID);
    expect((await row(p, 'materials'))!.feed_kind).toBe('static');
  });

  it.each(['nexus_api', 'entra'])('%s cannot set a last_data_at more than 5 minutes in the future (42501)', async (who) => {
    const p = await project();
    const q = await project();
    await insert(admin, p, 'materials', 'static');
    await connect(who, async (c) => {
      const update = (at: string) =>
        sqlState(c.query(`UPDATE core.project_module SET last_data_at = ${at} WHERE project_id = $1 AND module_key = 'materials'`, [p]));
      expect(await update(`now() + interval '6 minutes'`)).toBe('42501');
      expect(await update(`'2099-01-01T00:00:00Z'`)).toBe('42501');
      expect(await sqlState(insert(c, q, 'site_layout', 'static', ', last_data_at', `, now() + interval '1 day'`))).toBe('42501');
      // A small clock difference passes, and so does now.
      expect(await update(`now() + interval '4 minutes'`)).toBeUndefined();
      await insert(c, q, 'materials', 'static', ', last_data_at', ', now()');
    });
    expect((await admin.query(`SELECT 1 FROM core.project_module WHERE project_id = $1 AND module_key = 'site_layout'`, [q])).rowCount).toBe(0);
    expect((await row(p, 'materials'))!.last_data_at!.getTime()).toBeLessThan(Date.now() + 5 * 60_000);
    // A future time a worker or an administrator wrote does not lock the API out of the row's other column.
    await admin.query(`UPDATE core.project_module SET last_data_at = '2099-01-01T00:00:00Z' WHERE project_id = $1`, [p]);
    await connect(who, (c) => c.query(`UPDATE core.project_module SET retired_at = now() WHERE project_id = $1 AND module_key = 'materials'`, [p]));
    expect((await row(p, 'materials'))!.retired_at).not.toBeNull();
  });

  it('refuses an API session behind a SECURITY DEFINER function owned by nexus_migrator (session_user is checked)', async () => {
    const p = await project();
    const fn = `core.test_pm_definer_${randomBytes(4).toString('hex')}`;
    await admin.query(
      `CREATE FUNCTION ${fn}(p uuid, m text, k text) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
       AS $$ INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind) VALUES (p, m, 'datoms', k) $$`,
    );
    try {
      await admin.query(`ALTER FUNCTION ${fn}(uuid, text, text) OWNER TO nexus_migrator`);
      await admin.query(`GRANT EXECUTE ON FUNCTION ${fn}(uuid, text, text) TO nexus_api, nexus_worker`);
      // Inside the function current_user is nexus_migrator, who may write any row. The login is still the API's.
      await connect('entra', async (c) => {
        expect(await sqlState(c.query(`SELECT ${fn}($1, 'equipment', 'live')`, [p]))).toBe('42501');
        expect(await sqlState(c.query(`SELECT ${fn}($1, 'materials', 'live')`, [p]))).toBe('42501');
        await c.query(`SELECT ${fn}($1, 'materials', 'static')`, [p]);
      });
      expect((await admin.query(`SELECT module_key FROM core.project_module WHERE project_id = $1`, [p])).rows).toEqual([
        { module_key: 'materials' },
      ]);
    } finally {
      await admin.query(`DROP FUNCTION ${fn}(uuid, text, text)`);
    }
  });

  it('lets the worker read and write every module, in one set-based upsert; it cannot delete', async () => {
    const a = await project();
    const b = await project();
    await connect('nexus_worker', async (c) => {
      const upsert = (at: string) =>
        c.query(
          `INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind, poll_interval_seconds, last_data_at, last_checked_at)
           SELECT p, m, 'datoms', 'live', 60, $3::timestamptz, now()
             FROM unnest($1::uuid[]) AS p CROSS JOIN unnest($2::text[]) AS m
           ON CONFLICT (project_id, module_key, source_system) DO UPDATE
             SET last_data_at = GREATEST(core.project_module.last_data_at, EXCLUDED.last_data_at),
                 poll_interval_seconds = EXCLUDED.poll_interval_seconds, last_checked_at = EXCLUDED.last_checked_at`,
          [[a, b], ['equipment', 'energy', 'manpower', 'trips'], at],
        );
      await upsert(T_MID);
      await upsert(T_OLD);
      for (const [key, kind] of [
        ['cctv', 'catalogue'],
        ['materials', 'static'],
        ['site_layout', 'static'],
      ] as const) {
        await insert(c, a, key, kind);
      }
      await c.query(`UPDATE core.project_module SET retired_at = now(), connected_at = $2 WHERE project_id = $1 AND module_key = 'trips'`, [b, T_OLD]);
      expect((await c.query(`SELECT 1 FROM core.project_module WHERE project_id = ANY($1)`, [[a, b]])).rowCount).toBe(11);
      expect(await sqlState(c.query(`DELETE FROM core.project_module WHERE project_id = $1`, [a]))).toBe('42501');
      expect(await sqlState(c.query(`TRUNCATE core.project_module`))).toBe('42501');
    });
    expect((await row(a, 'equipment'))!.last_data_at!.toISOString()).toBe(T_MID);
    expect((await row(b, 'trips'))!.retired_at).not.toBeNull();
  });

  it('backfills a module row only where a project has assets of that kind, from phase 1 data; down takes it all away', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const state = async () =>
      (
        await c.query(
          `SELECT to_regclass('core.project_module') IS NOT NULL AS tbl,
                  to_regproc('core.project_module_api_guard') IS NOT NULL AS fn,
                  (SELECT array_agg(key ORDER BY key) FROM core.feature_flag WHERE key IN ('project.trips', 'project.cctv')) AS flags,
                  (SELECT description FROM core.feature_flag WHERE key = 'project.bim') AS bim,
                  (SELECT description FROM core.feature_flag WHERE key = 'project.gallery') AS gallery`,
        )
      ).rows[0] as unknown;
    try {
      // The down puts an old description back only where the text is still the one the migration wrote: a text an
      // admin changed is kept (project.bim here), the untouched one is restored (project.gallery).
      await c.query(`UPDATE core.feature_flag SET description = 'Site model' WHERE key = 'project.bim'`);
      await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0026.length, confirmDatabase: fresh.name });
      expect(await state()).toEqual({
        tbl: false,
        fn: false,
        flags: null,
        bim: 'Site model',
        gallery: 'Gallery, drone library, CCTV overlay (phase 2)',
      });
      // Back to the seeded text, as in a database that was never changed, so the up below renames it.
      await c.query(`UPDATE core.feature_flag SET description = 'BIM digital twin (phase 3)' WHERE key = 'project.bim'`);

      // ---- Phase 1 data, as the catalogue sync, the poll and an admin leave it ----
      await c.query(
        `INSERT INTO core.source_system (code, name, enabled) VALUES ('sample', 'Sample', false), ('other', 'Another source', true)`,
      );
      const types = await c.query<{ id: string; category: string }>(
        `INSERT INTO core.asset_type (code, display_name, category)
         VALUES ('t_crane_${fresh.name}', 'Crane', 'equipment'), ('t_dg_${fresh.name}', 'DG', 'energy') RETURNING id, category`,
      );
      const typeId = (category: string) => types.rows.find((t) => t.category === category)!.id;
      const link = (projectId: string, o: { source?: string; unlinked?: boolean; retired?: boolean } = {}) =>
        c.query(
          `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, unlinked_at, retired_at)
           VALUES ($1, $2, $3, 'auto_name', CASE WHEN $4 THEN now() END, CASE WHEN $5 THEN now() END)`,
          [projectId, o.source ?? 'datoms', `site-${randomBytes(4).toString('hex')}`, o.unlinked === true, o.retired === true],
        );
      const asset = async (
        projectId: string,
        o: { energy?: boolean; noType?: boolean; kind?: string; retired?: boolean; packetAt?: string; source?: string } = {},
      ): Promise<string> => {
        const id = (
          await c.query<{ id: string }>(
            `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, retired_at)
             VALUES ($1, $2, $3, 'A', $4, $5, CASE WHEN $6 THEN now() END) RETURNING id`,
            [
              projectId,
              o.noType ? null : typeId(o.energy ? 'energy' : 'equipment'),
              o.kind ?? 'physical',
              o.source ?? 'datoms',
              `a-${randomBytes(5).toString('hex')}`,
              o.retired === true,
            ],
          )
        ).rows[0]!.id;
        if (o.packetAt) {
          await c.query(`INSERT INTO telemetry.latest_packet (asset_id, ts, values, values_ts) VALUES ($1, $2, '{"hz": 50}', $2)`, [id, o.packetAt]);
        }
        return id;
      };

      // 1: a linked project with equipment and energy assets. The newest reading of each group wins; a retired asset
      //    and a site-level record (ADR 0009) are not equipment, whatever their time.
      const p1 = await project(c);
      await link(p1);
      await asset(p1, { packetAt: T_MID });
      await asset(p1, { packetAt: T_OLD });
      await asset(p1, { energy: true, packetAt: T_OLD });
      await asset(p1, { retired: true, packetAt: T_NEW });
      await asset(p1, { kind: 'site_metric', energy: true, packetAt: T_NEW });
      // 2: an energy asset moved in from project 1. It is an asset of project 2 now, so both rows exist, but it
      //    brings no time with it: its last reading was taken in project 1 ("history stays with its project").
      const p2 = await project(c);
      await link(p2);
      await asset(p2, { packetAt: T_OLD });
      const moved = await asset(p1, { energy: true, packetAt: T_MID });
      await c.query(`UPDATE core.asset SET project_id = $2 WHERE id = $1`, [moved, p2]);
      // 3: equipment only, so no energy row: a module with nothing behind it gets no tab (Q375).
      const p3 = await project(c);
      await link(p3);
      await asset(p3, { packetAt: T_NEW });
      // 4: no link; an admin placed an energy asset in it by hand, and the asset has not reported. An energy asset is
      //    a physical asset, so it is equipment too. Connected, no data yet.
      const p4 = await project(c);
      await asset(p4, { energy: true });
      // 5: an asset that moved in from project 1 and has reported since: that reading is project 5's own.
      const p5 = await project(c);
      await link(p5);
      const movedIn = await asset(p1);
      await c.query(`UPDATE core.asset SET project_id = $2 WHERE id = $1`, [movedIn, p5]);
      const sinceMove = (
        await c.query<{ ts: Date }>(
          `INSERT INTO telemetry.latest_packet (asset_id, ts, values, values_ts)
           VALUES ($1, clock_timestamp(), '{"hz": 50}', clock_timestamp()) RETURNING ts`,
          [movedIn],
        )
      ).rows[0]!.ts.toISOString();
      // 6: assets of two enabled source systems: one equipment row per source, each with its own time.
      const p6 = await project(c);
      await asset(p6, { packetAt: T_OLD });
      await asset(p6, { source: 'other', packetAt: T_MID });
      // 7: an asset whose type is not known yet (asset_type_id NULL) is equipment, never energy.
      const p7 = await project(c);
      await asset(p7, { noType: true, packetAt: T_MID });
      // No row at all: a link but no asset, a retired project, an unlinked site and a retired link (no asset either), a
      // source that is not enabled, no source at all, a project whose only asset is retired, and one that has only a
      // site-level record.
      const linkOnly = await project(c);
      await link(linkOnly);
      const retired = await project(c);
      await link(retired);
      await asset(retired, { energy: true, packetAt: T_NEW });
      await c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [retired]);
      const unlinked = await project(c);
      await link(unlinked, { unlinked: true });
      const linkRetired = await project(c);
      await link(linkRetired, { retired: true });
      const sample = await project(c);
      await link(sample, { source: 'sample' });
      await asset(sample, { source: 'sample', energy: true, packetAt: T_NEW });
      const noSource = await project(c);
      const assetRetired = await project(c);
      await asset(assetRetired, { retired: true, energy: true, packetAt: T_NEW });
      const siteMetricOnly = await project(c);
      await link(siteMetricOnly);
      await asset(siteMetricOnly, { kind: 'site_metric', energy: true, packetAt: T_NEW });

      // Counted on its own, before the migration: the projects with assets of each kind.
      const expected = await c.query<{ id: string; energy: boolean }>(
        `SELECT p.id || ' ' || a.source_system AS id, bool_or(coalesce(t.category = 'energy', false)) AS energy
           FROM core.project p
           JOIN core.asset a ON a.project_id = p.id AND a.retired_at IS NULL AND a.kind = 'physical'
           JOIN core.source_system s ON s.code = a.source_system AND s.enabled
           LEFT JOIN core.asset_type t ON t.id = a.asset_type_id
          WHERE p.retired_at IS NULL
          GROUP BY p.id, a.source_system`,
      );
      const withEquipment = expected.rows.map((r) => r.id).sort();
      const withEnergy = expected.rows.filter((r) => r.energy).map((r) => r.id).sort();
      const datoms = (...ids: string[]) => ids.map((id) => `${id} datoms`);
      expect(withEquipment).toEqual([...datoms(p1, p2, p3, p4, p5, p6, p7), `${p6} other`].sort());
      expect(withEnergy).toEqual(datoms(p1, p2, p4).sort());

      // A description an admin changed is kept (the update is conditional on the seeded text).
      await c.query(`UPDATE core.feature_flag SET description = 'Photos of the site' WHERE key = 'project.gallery'`);

      const before = Date.now();
      await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(await state()).toEqual({
        tbl: true,
        fn: true,
        flags: ['project.cctv', 'project.trips'],
        bim: 'Site layout: model, floor plans, zones (phase 2)',
        gallery: 'Photos of the site',
      });

      const rows = await c.query<{
        project_id: string;
        module_key: string;
        source_system: string;
        feed_kind: string;
        poll_interval_seconds: number | null;
        last_data_at: Date | null;
        last_checked_at: Date | null;
        retired_at: Date | null;
        connected_at: Date;
      }>(`SELECT * FROM core.project_module`);
      const got = Object.fromEntries(
        rows.rows.map((r) => [`${r.project_id} ${r.module_key} ${r.source_system}`, r.last_data_at?.toISOString() ?? null]),
      );
      expect(got).toEqual({
        [`${p1} equipment datoms`]: T_MID,
        [`${p1} energy datoms`]: T_OLD,
        [`${p2} equipment datoms`]: T_OLD,
        [`${p2} energy datoms`]: null,
        [`${p3} equipment datoms`]: T_NEW,
        [`${p4} equipment datoms`]: null,
        [`${p4} energy datoms`]: null,
        [`${p5} equipment datoms`]: sinceMove,
        [`${p6} equipment datoms`]: T_OLD,
        [`${p6} equipment other`]: T_MID,
        [`${p7} equipment datoms`]: T_MID,
      });
      // The counts match the projects with assets: one equipment row per project with a physical asset, one energy
      // row per project with an energy asset, and nothing else.
      const projectsOf = (key: string) =>
        rows.rows
          .filter((r) => r.module_key === key)
          .map((r) => `${r.project_id} ${r.source_system}`)
          .sort();
      expect(projectsOf('equipment')).toEqual(withEquipment);
      expect(projectsOf('energy')).toEqual(withEnergy);
      expect(rows.rowCount).toBe(withEquipment.length + withEnergy.length);
      for (const r of rows.rows) {
        expect(r.feed_kind).toBe('live');
        expect(r.poll_interval_seconds).toBeNull();
        expect(r.last_checked_at).toBeNull();
        expect(r.retired_at).toBeNull();
        expect(r.connected_at.getTime()).toBeGreaterThan(before - 60_000);
      }
      for (const id of [linkOnly, retired, unlinked, linkRetired, sample, noSource, assetRetired, siteMetricOnly]) {
        expect(rows.rows.some((r) => r.project_id === id)).toBe(false);
      }

      // The grants are back with the table (db/roles.sql runs after every up): the API cannot touch a backfilled row,
      // the worker moves it forward.
      await connectTo(fresh.adminUrl, 'nexus_api', async (api) => {
        expect(
          await sqlState(api.query(`UPDATE core.project_module SET last_data_at = now() WHERE project_id = $1 AND module_key = 'equipment'`, [p1])),
        ).toBe('42501');
        expect(await sqlState(insert(api, noSource, 'equipment', 'live'))).toBe('42501');
        await insert(api, noSource, 'materials', 'static');
      });
      await connectTo(fresh.adminUrl, 'nexus_worker', async (worker) => {
        await worker.query(
          `UPDATE core.project_module SET last_data_at = GREATEST(last_data_at, $2), poll_interval_seconds = 60
            WHERE project_id = $1 AND module_key = 'equipment'`,
          [p1, T_NEW],
        );
        await insert(worker, noSource, 'equipment', 'live');
      });
      const after = await c.query<{ last_data_at: Date }>(
        `SELECT last_data_at FROM core.project_module WHERE project_id = $1 AND module_key = 'equipment'`,
        [p1],
      );
      expect(after.rows[0]!.last_data_at.toISOString()).toBe(T_NEW);
    } finally {
      await c.end();
      await fresh.drop();
    }
  }, 180_000);
});

function randomUuid(): string {
  const h = randomBytes(16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20)}`;
}
